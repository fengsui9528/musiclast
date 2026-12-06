# -*- coding: utf-8 -*-
"""QQ 音乐歌单整理器 —— 本机服务（Python + qqmusic-api-python）"""
import asyncio
import base64
import contextvars
import json
import os
import re
import sys
import threading
import time
import traceback
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse, parse_qs, unquote

from qqmusic_api import Client, Credential
from qqmusic_api.models.login import QRLoginType, QRCodeLoginEvents
from qqmusic_api.modules.login_utils import QRCodeLoginSession

ROOT = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(ROOT, "data")
WEB = os.path.join(ROOT, "web")
os.makedirs(DATA, exist_ok=True)

PORT = int(os.environ.get("PORT") or 3458)
GAP = float(os.environ.get("QQ_GAP") or 0.6)      # 两次请求之间至少间隔（秒）
LOGIN_TIMEOUT = 300
DEV_VAR = contextvars.ContextVar("dev", default="local")
DEV_RE = re.compile(r"^[A-Za-z0-9_-]{6,80}$")

# ============================================================
# 事件循环（所有异步接口都在这个线程里跑）
# ============================================================
LOOP = asyncio.new_event_loop()


def _loop_worker():
    asyncio.set_event_loop(LOOP)
    LOOP.run_forever()


threading.Thread(target=_loop_worker, daemon=True).start()


def AC(coro, timeout=180):
    """把协程丢进事件循环线程执行并等结果（把当前设备带过去）"""
    dev = dev_id()

    async def _run():
        DEV_VAR.set(dev)
        return await coro

    return asyncio.run_coroutine_threadsafe(_run(), LOOP).result(timeout)


# ============================================================
# 状态（每台设备一份：各登各的号，任务互不干扰）
# ============================================================
STATES = {}


def dev_id():
    return DEV_VAR.get()


def dev_dir(d=None):
    """本机直连（没有设备头）用 data/，线上每台设备用 data/dev/<设备id>/"""
    d = d or dev_id()
    p = DATA if d == "local" else os.path.join(DATA, "dev", d)
    os.makedirs(p, exist_ok=True)
    return p


def load_cred(st=None):
    st = st or state()
    try:
        with open(st.cred_path, "r", encoding="utf-8") as f:
            d = json.load(f)
        return Credential(**d)
    except Exception:
        return None


class State:
    def __init__(self, dev="local"):
        self.dev = dev
        self.dir = dev_dir(dev)
        self.client = None
        self.cred = None
        self.qr = None
        self.qr_type = "mobile"
        self.qr_at = 0
        self.session = None
        self.qr_status = 1          # 1待扫 2已扫 3拒绝 4成功 5过期
        self.qr_cred = None
        self.qr_result_at = 0
        self.nickname = ""
        self._client_ready = False
        self.cred = load_cred(self)

    @property
    def cred_path(self):
        return os.path.join(self.dir, "credential.json")

    @property
    def qr_path(self):
        return os.path.join(self.dir, "qrcode.png")


def state(dev=None):
    d = dev or dev_id()
    st = STATES.get(d)
    if st is None:
        st = STATES[d] = State(d)
    return st


class _STProxy:
    """让原来的 ST.xxx 写法自动落到「当前设备」的状态上"""

    def __getattr__(self, k):
        return getattr(state(), k)

    def __setattr__(self, k, v):
        setattr(state(), k, v)


ST = _STProxy()


def save_cred(c):
    try:
        data = c.model_dump(mode="json") if hasattr(c, "model_dump") else dict(c)
        path = os.path.join(dev_dir(), "credential.json")
        with open(path, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        try:
            os.chmod(path, 0o600)
        except Exception:
            pass
        print("[登录] 凭证已保存，musicid=" + str(data.get("musicid")))
    except Exception as e:
        import traceback
        print("[凭证保存失败]", e)
        traceback.print_exc()


def clear_cred():
    try:
        os.unlink(os.path.join(dev_dir(), "credential.json"))
    except Exception:
        pass


async def get_client():
    if ST.client is None:
        ST.client = Client(credential=ST.cred)
        await ST.client.__aenter__()
    return ST.client


async def rebuild_client(cred):
    if ST.client is not None:
        try:
            await ST.client.__aexit__(None, None, None)
        except Exception:
            pass
        ST.client = None
    ST.cred = cred
    return await get_client()


def need_login():
    if not ST.cred or not getattr(ST.cred, "musicid", None):
        raise ApiError("还没登录，先扫码登录", 401)
    return ST.cred


class ApiError(Exception):
    def __init__(self, msg, status=500):
        super().__init__(msg)
        self.status = status




async def _watch_qr(session, dev="local"):
    """后台消费扫码事件，避免前端轮询被长连接卡住"""
    DEV_VAR.set(dev)
    try:
        async for r in session.iter_events():
            name = getattr(getattr(r, "event", None), "name", str(getattr(r, "event", None)))
            if name == "SCAN":
                # QQ/手机扫码接口在建码瞬间会吐一个假的 SCAN，3 秒内忽略
                if time.time() - ST.qr_at > 3:
                    ST.qr_status = 2
            elif name == "CONF":
                ST.qr_status = 2
            elif name == "DONE":
                ST.qr_cred = getattr(r, "credential", None)
                ST.qr_status = 4
                return
            elif name == "REFUSE":
                ST.qr_status = 3
                return
            elif name == "TIMEOUT":
                ST.qr_status = 5
                return
    except Exception as e:
        print("[扫码监听异常]", e)
        ST.qr_status = 5

# ============================================================
# 文本与排序规则（与酷狗版完全一致）
# ============================================================
EXT_RE = re.compile(r"\.(mp3|flac|wav|ogg|m4a|aac|ape|wma|mgg|mflac)$", re.I)


def singer_str(song):
    try:
        names = [s.name for s in (getattr(song, "singer", None) or []) if getattr(s, "name", None)]
        return "、".join(names)
    except Exception:
        return ""


def parse_song_name(name, singer):
    s = EXT_RE.sub("", str(name or "").strip())
    if singer:
        p1 = singer + " - "
        p2 = singer + "-"
        if s.startswith(p1):
            s = s[len(p1):].strip()
        elif s.startswith(p2):
            s = s[len(p2):].strip()
    return s


def strip_paren(name):
    s = str(name or "")
    prev = None
    while prev != s:
        prev = s
        s = re.sub(r"（[^（）]*）", "", s)
        s = re.sub(r"\([^()]*\)", "", s)
        s = re.sub(r"【[^【】]*】", "", s)
    s = re.sub(r"(?:feat\.|ft\.|featuring).*$", "", s, flags=re.I)
    s = re.sub(r"\s+(?:feat|ft)(?![A-Za-z]).*$", "", s, flags=re.I)
    return s.strip()


def classify(stripped):
    has_cjk = re.search(r"[\u4e00-\u9fff]", stripped) is not None
    has_latin = re.search(r"[A-Za-z\u0400-\u04FF]", stripped) is not None
    if has_cjk and not has_latin:
        return "cn"
    if has_cjk and has_latin:
        return "mixed"
    return "en"


def song_len(stripped):
    t = classify(stripped)
    if t == "cn":
        return len(re.sub(r"\s+", "", stripped))
    if t == "mixed":
        cjk = len(re.findall(r"[\u4e00-\u9fff]", stripped))
        words = len(re.findall(r"[A-Za-z]+", stripped))
        nums = len(re.findall(r"\d+", stripped))
        return cjk + words + nums
    return 999


PUNC = re.compile(r"[\uFF01-\uFF5E\-—–·.。,，!！?？~～:：;；'\"“”‘’()（）\[\]【】#/、&和+_|]")

VERSION_TAIL = re.compile(r"(live|现场|伴奏|纯音乐|dj版|remix|cover|翻唱|版)$", re.I)


def normalize(s):
    s = str(s or "")
    s = re.sub(r"[\uFF01-\uFF5E]", lambda m: chr(ord(m.group(0)) - 0xFEE0), s)
    s = PUNC.sub("", s)
    return s.lower()



# ============================================================
# 同名歌单合并（与酷狗整理器同一套「同名」规则）
# ============================================================
_SUFFIX_NUM = re.compile(r"[\(（\[【]\d+[\)）\]】]$")
_SUFFIX_COPY = re.compile(r"[-—_·]*(?:副本|拷贝|copy)\d*$", re.I)
_GENERIC_TAIL = re.compile(r"(?:的)?歌单(?:集|列表)?\d*$", re.I)
_BARE_BLACKLIST = {"我", "我的", "新建", "默认", "收藏", "喜欢", "新", "全部", "所有"}


def norm_name(raw):
    """名字归一化：去空白、去结尾 (2)（3）[2]、去「- 副本」、去结尾多余的「歌单」这类泛称。"""
    n = re.sub(r"\s+", "", str(raw or ""))
    for _ in range(5):
        before = n
        n = _SUFFIX_NUM.sub("", n)
        n = _SUFFIX_COPY.sub("", n)
        if n == before:
            break
    bare = _GENERIC_TAIL.sub("", n)
    if bare and bare != n and len(bare) >= 2 and bare not in _BARE_BLACKLIST:
        n = bare
    return n.lower()


def name_has_generic_tail(raw):
    n = re.sub(r"\s+", "", str(raw or ""))
    return bool(_GENERIC_TAIL.search(n) and _GENERIC_TAIL.sub("", n))


def _strip_tail_num(k):
    return re.sub(r"[-—_·]*\d+$", "", k)


def group_playlists_by_name(pls):
    """按「同名」把歌单分组；结尾只差数字的（徐佳莹 / 徐佳莹1）也归一组。"""
    strict = {}
    for p in pls:
        k = norm_name(p["name"])
        if k:
            strict[k] = strict.get(k, 0) + 1

    def key_of(p):
        n = norm_name(p["name"])
        b = _strip_tail_num(n)
        if b == n or not b:
            return n
        if b in strict:
            return b
        for k in strict:
            if k != n and _strip_tail_num(k) == b:
                return b
        return n

    out = {}
    for p in pls:
        k = key_of(p)
        if not k:
            continue
        out.setdefault(k, []).append(p)
    return out


def merge_plan_path():
    return os.path.join(dev_dir(), "merge-plan.json")


def load_merge_plan():
    try:
        with open(merge_plan_path(), encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


def save_merge_plan(plan):
    p = merge_plan_path()
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "w", encoding="utf-8") as f:
        json.dump(plan, f, ensure_ascii=False)
    try:
        os.chmod(p, 0o600)
    except Exception:
        pass

def group_key(song_name):
    k = normalize(strip_paren(song_name))
    if not k:
        # 括号被剥光的情况（比如整名都在括号里）退回原名
        k = normalize(VERSION_TAIL.sub("", normalize(song_name)))
    return k or normalize(song_name)


def artist_from_playlist(name):
    s = str(name or "").strip()
    s = re.sub(r"[（(【\[]\s*歌单\s*[）)】\]]$", "", s)
    s = re.sub(r"的?歌单$", "", s)
    s = re.sub(r"的?歌曲$", "", s)
    return s.strip()


def detect_own(tracks, list_name):
    exp_raw = artist_from_playlist(list_name)
    exp = normalize(exp_raw)
    if len(exp) < 2 or exp.isdigit():
        return {"enabled": False, "exp": "", "ratio": 0, "expRaw": exp_raw}
    hits = 0
    for t in tracks:
        s = normalize(t["singer"])
        if not s:
            continue
        if exp in s or (len(s) >= 2 and s in exp):
            hits += 1
    ratio = hits / max(1, len(tracks))
    return {"enabled": ratio >= 0.3, "exp": exp if ratio >= 0.3 else "", "ratio": ratio, "expRaw": exp_raw}


def is_own(singer, exp):
    if not exp:
        return False
    s = normalize(singer)
    if not s:
        return False
    return exp in s or (len(s) >= 2 and s in exp)


def sort_songs(tracks, list_name):
    det = detect_own(tracks, list_name)
    arr = []
    for i, t in enumerate(tracks):
        stripped = strip_paren(t.get("songName") or t.get("name") or "")
        own = is_own(t.get("singer", ""), det["exp"]) if det["enabled"] else False
        arr.append(dict(t, _stripped=stripped, _type=classify(stripped), _len=song_len(stripped), _own=own, _i=i))

    def cmp(a, b):
        k1 = (1 if a["_own"] else 0) - (1 if b["_own"] else 0)
        if k1:
            return k1
        k2 = (1 if a["_type"] == "en" else 0) - (1 if b["_type"] == "en" else 0)
        if k2:
            return k2
        if a["_len"] != b["_len"]:
            return a["_len"] - b["_len"]
        if a["_stripped"] != b["_stripped"]:
            return -1 if a["_stripped"] < b["_stripped"] else 1
        return a["_i"] - b["_i"]

    arr.sort(key=_cmp_key(cmp))
    return arr, det


class _cmp_key:
    """用 functools.cmp_to_key 的极简替代"""

    def __init__(self, cmp):
        self.cmp = cmp

    def __call__(self, obj):
        return _CmpObj(obj, self.cmp)


class _CmpObj:
    def __init__(self, obj, cmp):
        self.obj = obj
        self.cmp = cmp

    def __lt__(self, other):
        return self.cmp(self.obj, other.obj) < 0


# ============================================================
# 数据访问
# ============================================================
def _g(o, *names, default=None):
    for n in names:
        if isinstance(o, dict) and n in o:
            return o[n]
        if hasattr(o, n):
            v = getattr(o, n)
            if v is not None:
                return v
    return default


async def api_list_playlists():
    cred = need_login()
    c = await get_client()
    resp = await c.user.get_created_songlist(int(cred.musicid), credential=cred)
    rows = _g(resp, "playlists", default=[]) or []
    out = []
    for p in rows:
        dissid = _g(p, "dissid", "id", default=0)
        dirid = _g(p, "dirid", "dirId", default=0)
        is_fav = int(dirid or 0) == 201      # 我喜欢：只读
        out.append({
            "listid": int(dissid or 0),
            "dirid": int(dirid or 0),
            "tid": 0,
            "name": str(_g(p, "title", "name", default="") or ""),
            "count": int(_g(p, "songnum", "song_num", "count", default=0) or 0),
            "type": 1 if is_fav else 0,
            "is_def": 1 if is_fav else 0,
        })
    # 我喜欢排最前
    out.sort(key=lambda x: (0 if x["is_def"] else 1, x["dirid"]))
    return out


def norm_song(s):
    sid = int(_g(s, "id", default=0) or 0)
    mid = str(_g(s, "mid", default="") or "")
    name = str(_g(s, "name", "title", default="") or "")
    singer = singer_str(s)
    dur = int(_g(s, "interval", default=0) or 0)
    stype = int(_g(s, "type", default=1) or 1)
    return {
        "fileid": str(sid),
        "songid": sid,
        "songtype": stype,
        "hash": mid,          # 用 mid 当唯一指纹
        "name": name,
        "songName": parse_song_name(name, singer),
        "singer": singer,
        "duration": dur,
        "album_id": int(_g(_g(s, "album", default={}), "id", default=0) or 0),
        "mixsongid": sid,
    }


async def api_list_tracks(dissid, dirid=0):
    cred = need_login()
    c = await get_client()
    tracks = []
    if int(dissid) < 0 or int(dirid) == 201:
        page = 1
        while page <= 50:
            await asyncio.sleep(GAP)
            fav = await c.user.get_fav_song(str(cred.musicid), page=page, num=100, credential=cred)
            items = _g(fav, "songs", "items", default=[]) or []
            tracks.extend([norm_song(s) for s in items])
            if not items or not _g(fav, "hasmore", default=0):
                break
            page += 1
        return tracks

    page = 1
    while page <= 60:
        await asyncio.sleep(GAP)
        req = c.songlist.get_detail(int(dissid), num=200, page=page, onlysong=True)
        r = await req
        items = _g(r, "songs", default=[]) or []
        tracks.extend([norm_song(s) for s in items])
        if len(items) < 200:
            break
        page += 1
    return tracks


async def api_other_playlists(uin):
    c = await get_client()
    resp = await c.user.get_created_songlist(int(uin), credential=ST.cred)
    rows = _g(resp, "playlists", default=[]) or []
    out = []
    for p in rows:
        out.append({
            "gid": str(_g(p, "dissid", "id", default="")),
            "name": str(_g(p, "title", "name", default="") or ""),
            "count": int(_g(p, "songnum", "song_num", default=0) or 0),
            "listid": int(_g(p, "dissid", "id", default=0) or 0),
        })
    return out


# ============================================================
# 任务框架
# ============================================================
JOBS = {}
JOB_LOCK = threading.Lock()


def pub_job(j):
    return {
        "id": j["id"], "kind": j["kind"], "title": j["title"], "stage": j["stage"],
        "running": j["running"], "paused": j["paused"], "stopped": j["stopped"],
        "total": j["total"], "done": j["done"], "fail": j["fail"], "skip": j["skip"],
        "current": j["current"], "error": j["error"], "result": j["result"],
        "startedAt": j["startedAt"], "finishedAt": j["finishedAt"],
        "log": j["log"][-40:],
    }


def running_job():
    d = dev_id()
    for j in list(JOBS.values()):
        if j["running"] and j.get("dev") == d:
            return j
    return None


def create_job(kind, title):
    j = {
        "id": f"{kind}-{int(time.time()*1000):x}", "kind": kind, "title": title,
        "stage": "准备中", "running": True, "paused": False, "stopped": False,
        "total": 0, "done": 0, "fail": 0, "skip": 0,
        "current": "", "error": "", "result": None,
        "startedAt": int(time.time() * 1000), "finishedAt": 0, "log": [],
        "dev": dev_id(),
    }
    with JOB_LOCK:
        JOBS[j["id"]] = j
    return j


def jlog(j, msg):
    j["log"].append(time.strftime("%H:%M:%S") + " " + msg)
    if len(j["log"]) > 200:
        del j["log"][0:len(j["log"]) - 200]


class Stopped(Exception):
    pass


async def checkpoint(j):
    while j["paused"] and not j["stopped"]:
        await asyncio.sleep(0.3)
    if j["stopped"]:
        raise Stopped()


def run_job(j, coro_fn):
    async def wrapper():
        DEV_VAR.set(j.get("dev") or "local")
        try:
            r = await coro_fn(j)
            if r is not None:
                j["result"] = r
            j["stage"] = "已停止" if j["stopped"] else "完成"
        except Stopped:
            j["stage"] = "已停止"
            jlog(j, "任务已停止")
        except Exception as e:
            j["stage"] = "出错"
            j["error"] = str(e)
            jlog(j, "出错：" + str(e))
            traceback.print_exc()
        finally:
            j["running"] = False
            j["paused"] = False
            j["finishedAt"] = int(time.time() * 1000)

    asyncio.run_coroutine_threadsafe(wrapper(), LOOP)


# ============================================================
# 任务：整理
# ============================================================
async def do_sort_one(j, pl):
    cred = need_login()
    c = await get_client()
    tracks = await api_list_tracks(pl["listid"], pl.get("dirid", 0))
    await checkpoint(j)
    if len(tracks) < 2:
        return {"ok": True, "skipped": True}
    sorted_tracks, det = sort_songs(tracks, pl["name"])
    await checkpoint(j)
    infos = [(t["songid"], t["songtype"]) for t in sorted_tracks]
    await asyncio.sleep(GAP)
    ok = await c.songlist.reorder_songs(int(pl["dirid"]), infos, tid=int(pl.get("tid", 0) or 0), credential=cred)
    if not ok:
        raise ApiError("写入顺序失败，可能是接口拒绝或歌单被改动")
    return {"ok": True, "count": len(infos), "own": det}


# ============================================================
# 版本统一
# ============================================================
SCAN_VERSION = 2
SAME_TAKE = 2.0  # 秒


async def do_scan(j):
    playlists = await api_list_playlists()
    targets = [p for p in playlists if p["type"] == 0 and p["count"] > 0]
    j["total"] = len(targets)
    j["stage"] = "读取每个歌单的歌曲"

    store = {}
    scanned = []
    for pl in targets:
        await checkpoint(j)
        j["current"] = pl["name"]
        try:
            tracks = await api_list_tracks(pl["listid"], pl["dirid"])
        except Exception as e:
            j["fail"] += 1
            jlog(j, f"跳过「{pl['name']}」：{e}")
            j["done"] += 1
            continue
        scanned.append({"listid": pl["listid"], "name": pl["name"], "count": len(tracks)})
        for t in tracks:
            key = group_key(t["songName"] or t["name"])
            if not key:
                continue
            g = store.setdefault(key, {"key": key, "names": set(), "hashes": {}})
            g["names"].add(t["songName"] or t["name"])
            h = g["hashes"].get(t["hash"])
            if h is None:
                h = {
                    "hash": t["hash"], "name": t["name"], "singer": t["singer"],
                    "duration": t["duration"], "songid": t["songid"], "songtype": t["songtype"],
                    "locations": [],
                }
                g["hashes"][t["hash"]] = h
            h["locations"].append({
                "listid": pl["listid"], "listName": pl["name"], "dirid": pl["dirid"],
                "tid": pl["tid"], "fileid": t["fileid"],
                "songid": t["songid"], "songtype": t["songtype"],
            })
        j["done"] += 1

    j["stage"] = "归并版本"
    groups = []
    hidden = 0
    same_songs = 0
    same_extra = 0

    for g in store.values():
        if len(g["hashes"]) < 2:
            only = list(g["hashes"].values())[0]
            extra = len(only["locations"]) - 1
            if extra > 0:
                same_songs += 1
                same_extra += extra
            continue

        entities = []
        for h in g["hashes"].values():
            ns = normalize(h["singer"])
            target = None
            for e in entities:
                if e["nSinger"] != ns:
                    continue
                if not e["duration"] or not h["duration"]:
                    target = e
                    break
                if abs(e["duration"] - h["duration"]) <= SAME_TAKE:
                    target = e
                    break
            if target is None:
                target = {"id": f"e{len(entities)}", "singer": h["singer"], "nSinger": ns,
                          "duration": h["duration"], "hashes": []}
                entities.append(target)
            target["hashes"].append(h)

        per_list = {}
        for e in entities:
            for h in e["hashes"]:
                for loc in h["locations"]:
                    per_list[loc["listid"]] = per_list.get(loc["listid"], 0) + 1
        has_inner = any(c >= 2 for c in per_list.values())

        if len(entities) >= 2:
            kind = "real"
        elif has_inner:
            kind = "same"
        else:
            hidden += 1
            continue

        for e in entities:
            e["count"] = sum(len(h["locations"]) for h in e["hashes"])
            m = {}
            for h in e["hashes"]:
                for loc in h["locations"]:
                    o = m.setdefault(loc["listid"], {"listid": loc["listid"], "listName": loc["listName"], "count": 0})
                    o["count"] += 1
            e["lists"] = sorted(m.values(), key=lambda x: -x["count"])
            e["hashes"].sort(key=lambda h: -len(h["locations"]))
            e["repHash"] = e["hashes"][0]["hash"] if e["hashes"] else ""
        entities.sort(key=lambda e: (-e["count"], e["duration"]))

        groups.append({
            "key": g["key"],
            "name": sorted(g["names"], key=len)[0] if g["names"] else g["key"],
            "names": list(g["names"]),
            "kind": kind,
            "innerDup": sum(max(0, c - 1) for c in per_list.values()),
            "totalLocations": sum(e["count"] for e in entities),
            "entities": entities,
        })

    groups.sort(key=lambda g: (0 if g["kind"] == "real" else 1, -len(g["entities"]), -g["totalLocations"]))

    scan = {
        "v": SCAN_VERSION,
        "scannedAt": int(time.time() * 1000),
        "scannedLists": scanned,
        "groups": groups,
        "summary": {
            "lists": len(scanned),
            "songs": sum(s["count"] for s in scanned),
            "dupeGroups": sum(1 for g in groups if g["kind"] == "real"),
            "sameGroups": sum(1 for g in groups if g["kind"] == "same"),
            "ignored": hidden,
            "sameFileSongs": same_songs,
            "sameFileExtra": same_extra,
            "locations": sum(g["totalLocations"] for g in groups),
        },
    }
    with open(os.path.join(dev_dir(), "scan-latest.json"), "w", encoding="utf-8") as f:
        json.dump(scan, f, ensure_ascii=False)
    return public_scan(scan)


def public_scan(scan):
    return {
        "scannedAt": scan["scannedAt"],
        "summary": scan["summary"],
        "groups": [{
            "key": g["key"], "name": g["name"], "names": g["names"], "kind": g["kind"],
            "innerDup": g["innerDup"], "totalLocations": g["totalLocations"],
            "entities": [{
                "id": e["id"], "singer": e["singer"], "duration": e["duration"],
                "repHash": e["repHash"], "sourceCount": len(e["hashes"]), "count": e["count"],
                "lists": e["lists"],
                "bitrates": [],
            } for e in g["entities"]],
        } for g in scan["groups"]],
    }


def load_scan():
    p = os.path.join(dev_dir(), "scan-latest.json")
    if not os.path.exists(p):
        return None
    try:
        with open(p, "r", encoding="utf-8") as f:
            s = json.load(f)
        return s if s.get("v") == SCAN_VERSION else None
    except Exception:
        return None


def build_plans(scan, selections):
    plans = []
    for g in scan["groups"]:
        eid = selections.get(g["key"])
        if not eid:
            continue
        target = next((e for e in g["entities"] if e["id"] == eid), None)
        if not target:
            continue
        target_hashes = {h["hash"] for h in target["hashes"]}

        by_list = {}
        for e in g["entities"]:
            for h in e["hashes"]:
                for loc in h["locations"]:
                    b = by_list.setdefault(loc["listid"], {"listid": loc["listid"], "listName": loc["listName"],
                                                           "dirid": loc["dirid"], "tid": loc["tid"], "locs": []})
                    b["locs"].append(dict(loc, hash=h["hash"]))

        for b in by_list.values():
            mine = [l for l in b["locs"] if l["hash"] in target_hashes]
            others = [l for l in b["locs"] if l["hash"] not in target_hashes]
            add = None
            if mine:
                dels = mine[1:] + others
            else:
                rep = target["hashes"][0]
                add = {"songid": rep["songid"], "songtype": rep["songtype"], "name": rep["name"]}
                dels = others
            if not add and not dels:
                continue
            plans.append({
                "groupKey": g["key"], "groupName": g["name"],
                "listid": b["listid"], "listName": b["listName"],
                "dirid": b["dirid"], "tid": b["tid"],
                "add": add,
                "del": [{"fileid": l["fileid"], "songid": l.get("songid", 0), "songtype": l.get("songtype", 1)}
                        for l in dels],
            })
    return plans


async def do_exchange(j, selections):
    cred = need_login()
    c = await get_client()
    scan = load_scan()
    if not scan:
        raise ApiError("没有扫描结果，请先扫描")
    plans = build_plans(scan, selections)
    j["total"] = len(plans)
    if not plans:
        j["stage"] = "没有需要处理的位置"
        return {"plans": 0, "added": 0, "deleted": 0, "failed": 0}
    j["stage"] = "开始替换（先加后删）"

    added = deleted = failed = 0
    lines = [f"版本统一执行 {time.strftime('%Y-%m-%d %H:%M:%S')}", f"计划处理 {len(plans)} 处", ""]
    bad = []
    for p in plans:
        await checkpoint(j)
        j["current"] = f"{p['groupName']} → {p['listName']}"
        try:
            # ---- 1) 先记下这个歌单现在的顺序，替换完要按原位放回去 ----
            before = await api_list_tracks(int(p["listid"]), int(p["dirid"]))
            order = [(t["songid"], t["songtype"]) for t in before]
            by_file = {str(t["fileid"]): t for t in before}
            # 老扫描结果里的位置可能只有 fileid、没有 songid，这里按歌单当前内容补齐
            del_infos = []
            lost = 0
            for x in p["del"]:
                sid = int(x.get("songid") or 0)
                stype = int(x.get("songtype") or 1)
                if not sid:
                    t = by_file.get(str(x.get("fileid") or ""))
                    if t:
                        sid, stype = int(t["songid"]), int(t.get("songtype") or 1)
                if sid:
                    del_infos.append((sid, stype))
                else:
                    lost += 1
            del_ids = {sid for sid, _ in del_infos}
            add = p["add"]
            want = []
            placed = False
            for sid, st in order:
                if sid in del_ids:
                    if add and not placed:
                        want.append((int(add["songid"]), int(add["songtype"])))
                        placed = True
                else:
                    want.append((sid, st))
            if add and not placed:
                want.append((int(add["songid"]), int(add["songtype"])))

            # ---- 2) 加新版本（QQ 音乐加歌会插到别处，下一步再摆回去）----
            if add:
                await asyncio.sleep(GAP)
                ok = await c.songlist.add_songs(
                    int(p["dirid"]), [(int(add["songid"]), int(add["songtype"]))],
                    tid=int(p["tid"] or 0), credential=cred)
                if not ok:
                    raise ApiError("加歌被拒绝")
                added += 1
                jlog(j, f"已加：{p['groupName']} ← {p['listName']}")

            # ---- 3) 删旧版本 ----
            if del_infos:
                await asyncio.sleep(GAP)
                ok = await c.songlist.del_songs(int(p["dirid"]), del_infos, tid=int(p["tid"] or 0), credential=cred)
                if not ok:
                    raise ApiError("删歌被拒绝")
                deleted += len(del_infos)

            # 一处只报一行，说明到底改了什么
            chg = []
            if add:
                chg.append("新增 1 首")
            if del_infos:
                chg.append("删掉旧版 %d 首" % len(del_infos))
            if chg:
                jlog(j, f"{p['groupName']} · {p['listName']}：{'，'.join(chg)}")
            if lost:
                jlog(j, f"「{p['listName']}」有 {lost} 首旧版没拿到 songid、没删掉；建议重新扫描后再整理")

            # ---- 4) 把顺序摆回原样：新版本占旧版本的位置，其余一首不动 ----
            await asyncio.sleep(GAP)
            after = await api_list_tracks(int(p["listid"]), int(p["dirid"]))
            have = {(t["songid"], t["songtype"]) for t in after}
            final = [x for x in want if x in have]
            used = set(final)
            final += [(t["songid"], t["songtype"]) for t in after
                      if (t["songid"], t["songtype"]) not in used]
            now = [(t["songid"], t["songtype"]) for t in after]
            if final and final != now:
                await asyncio.sleep(GAP)
                ok = await c.songlist.reorder_songs(int(p["dirid"]), final, tid=int(p["tid"] or 0), credential=cred)
                if not ok:
                    jlog(j, f"顺序没能摆回原位（内容已正确）：{p['listName']}")
            j["done"] += 1
            lines.append(f"OK   {p['groupName']} | {p['listName']} | 加{1 if p['add'] else 0} 删{len(del_infos)}")
        except Exception as e:
            failed += 1
            j["fail"] += 1
            j["done"] += 1
            jlog(j, f"失败：{p['groupName']} @ {p['listName']} —— {e}")
            lines.append(f"失败 {p['groupName']} | {p['listName']} | {e}")
            bad.append(f"{p['groupName']} @ {p['listName']}：{e}")

    lines.append("")
    lines.append(f"合计：新增 {added}，删除 {deleted}，失败 {failed}")
    if bad:
        lines.append("")
        lines.append("需要手工处理：")
        lines.extend("- " + x for x in bad)
    path = os.path.join(dev_dir(), time.strftime("版本统一-%Y%m%d-%H%M%S.txt"))
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))
    j["stage"] = "完成"
    return {"plans": len(plans), "added": added, "deleted": deleted, "failed": failed, "reportPath": path}


# ============================================================
# 搬歌
# ============================================================
async def do_import(j, body):
    cred = need_login()
    c = await get_client()
    sources = [s for s in (body.get("sources") or []) if s.get("gid")]
    mode = "exist" if body.get("mode") == "exist" else "new"
    fixed = int(body.get("targetListid") or 0)
    prefix = body.get("prefix") or ""

    j["total"] = sum(int(s.get("count") or 0) for s in sources) or len(sources)
    j["stage"] = "读取对方歌单"
    added = skipped = failed = 0
    lines = [f"搬歌 {time.strftime('%Y-%m-%d %H:%M:%S')}", f"对方账号：{body.get('userid')}", ""]
    bad = []

    for src in sources:
        await checkpoint(j)
        j["current"] = src.get("name", "")
        try:
            tracks = await api_list_tracks(int(src["gid"]), 0)
        except Exception as e:
            j["fail"] += 1
            bad.append(f"{src.get('name')}：{e}")
            lines.append(f"失败 {src.get('name')} | {e}")
            continue
        if not tracks:
            lines.append(f"空   {src.get('name')}")
            continue

        if mode == "new":
            await asyncio.sleep(GAP)
            resp = await c.songlist.create(prefix + (src.get("name") or "导入歌单"), credential=cred)
            dirid = int(_g(resp, "dirid", "id", default=0) or 0)
            dissid = int(_g(resp, "id", "dirid", default=0) or 0)
            tid = 0
            if not dirid:
                raise ApiError("新建歌单失败")
            jlog(j, f"新建歌单「{prefix}{src.get('name')}」(dirid={dirid})")
        else:
            dissid = fixed
            dirid = int(body.get("targetDirid") or 0) or fixed
            tid = 0

        try:
            existing = {t["hash"] for t in await api_list_tracks(dissid or dirid, dirid)}
        except Exception:
            existing = set()

        use = []
        for t in tracks:
            if not t["hash"] or t["hash"] in existing:
                skipped += 1
                continue
            existing.add(t["hash"])
            use.append(t)

        list_added = 0
        for i in range(0, len(use), 20):
            await checkpoint(j)
            batch = use[i:i + 20]
            await asyncio.sleep(GAP)
            try:
                ok = await c.songlist.add_songs(dirid, [(t["songid"], t["songtype"]) for t in batch],
                                                tid=tid, credential=cred)
                if not ok:
                    raise ApiError("接口返回失败")
                list_added += len(batch)
                added += len(batch)
            except Exception as e:
                failed += len(batch)
                j["fail"] += 1
                bad.append(f"{src.get('name')} 有一批 {len(batch)} 首失败：{e}")
                lines.append(f"加歌失败 {src.get('name')} | {len(batch)} 首 | {e}")
            j["done"] += len(batch)

        # 新建的歌单：把顺序摆回原歌单的顺序（QQ 音乐加歌不保证顺序）
        if mode == "new" and list_added:
            try:
                await asyncio.sleep(GAP)
                after = await api_list_tracks(int(dissid or dirid), int(dirid))
                have = {(t["songid"], t["songtype"]) for t in after}
                want = [(t["songid"], t["songtype"]) for t in tracks]
                final = [x for x in want if x in have]
                used = set(final)
                final += [(t["songid"], t["songtype"]) for t in after
                          if (t["songid"], t["songtype"]) not in used]
                await asyncio.sleep(GAP)
                await c.songlist.reorder_songs(int(dirid), final, tid=tid, credential=cred)
                jlog(j, f"「{src.get('name')}」顺序已对齐原歌单")
            except Exception as e:
                jlog(j, f"顺序对齐失败（歌已搬完）：{e}")

        lines.append(f"OK   {src.get('name')} | 对方 {len(tracks)} 首 | 加入 {list_added} | 跳过 {len(tracks)-list_added} | dirid={dirid}")

    lines.append("")
    lines.append(f"合计：加入 {added}，跳过 {skipped}，失败 {failed}")
    if bad:
        lines.append("")
        lines.extend("- " + x for x in bad)
    path = os.path.join(dev_dir(), time.strftime("搬歌结果-%Y%m%d-%H%M%S.txt"))
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))
    j["stage"] = "完成"
    return {"added": added, "skipped": skipped, "failedSongs": failed, "reportPath": path}



# ============================================================
# 同名歌单合并：预览 / 执行
# ============================================================
async def build_merge_preview(j):
    """只读：算出哪些歌单同名、能并进多少首、会删哪个。"""
    pls = await api_list_playlists()
    targets = [p for p in pls if p["type"] == 0 and not p["is_def"] and p["count"] > 0]
    groups = group_playlists_by_name(targets)
    dupes = [(k, v) for k, v in groups.items() if len(v) >= 2]
    dupes.sort(key=lambda kv: -sum(int(p["count"] or 0) for p in kv[1]))
    j["total"] = len(dupes)
    if not dupes:
        j["stage"] = "完成"
        save_merge_plan({"ts": int(time.time()), "totalAdd": 0, "totalDelete": 0, "groups": []})
        return {"groups": 0, "totalAdd": 0, "totalDelete": 0}

    out = []
    total_add = total_del = 0
    for key, arr in dupes:
        await checkpoint(j)
        j["stage"] = "挑保留哪个"
        arr = sorted(arr, key=lambda p: (
            0 if norm_name(p["name"]) == key else 1,
            1 if name_has_generic_tail(p["name"]) else 0,
            1 if re.search(r"\d$", re.sub(r"\s+", "", str(p["name"] or ""))) else 0,
            -int(p["count"] or 0),
            int(p["dirid"] or 0),
        ))
        keeper = arr[0]
        j["current"] = keeper["name"]
        j["stage"] = "读「%s」的歌" % keeper["name"]
        try:
            ktracks = await api_list_tracks(keeper["listid"], keeper["dirid"])
        except Exception as e:
            j["fail"] += 1
            j["done"] += 1
            jlog(j, "跳过「%s」：%s" % (keeper["name"], e))
            continue
        seen = {t["hash"] for t in ktracks if t.get("hash")}

        others = []
        for o in arr[1:]:
            j["stage"] = "算「%s」能并进多少" % o["name"]
            try:
                ot = await api_list_tracks(o["listid"], o["dirid"])
            except Exception as e:
                others.append({"dirid": o["dirid"], "listid": o["listid"], "name": o["name"],
                               "count": o["count"], "addCount": 0, "error": str(e)})
                continue
            add = 0
            for t in ot:
                h = t.get("hash")
                if not h or h in seen:
                    continue
                seen.add(h)
                add += 1
            others.append({"dirid": o["dirid"], "listid": o["listid"], "name": o["name"],
                           "count": o["count"], "addCount": add})

        add_sum = sum(int(x["addCount"] or 0) for x in others)
        total_add += add_sum
        total_del += len(others)
        out.append({
            "key": key,
            "name": keeper["name"],
            "keeper": {"dirid": keeper["dirid"], "listid": keeper["listid"],
                       "name": keeper["name"], "count": keeper["count"]},
            "others": others,
            "addCount": add_sum,
            "deleteCount": len(others),
            "finalCount": int(keeper["count"] or 0) + add_sum,
        })
        jlog(j, "%s：保留「%s」(%d 首)，并入 %d 首，删 %d 个歌单"
             % (key, keeper["name"], int(keeper["count"] or 0), add_sum, len(others)))
        j["done"] += 1

    save_merge_plan({"ts": int(time.time()), "totalAdd": total_add,
                     "totalDelete": total_del, "groups": out})
    j["stage"] = "完成"
    return {"groups": len(out), "totalAdd": total_add, "totalDelete": total_del}


async def do_merge(j, keys):
    """执行：把同名歌单的歌全并进保留者，然后删掉多余的歌单。"""
    cred = need_login()
    c = await get_client()
    plan = load_merge_plan()
    if not plan:
        raise ApiError("没有预览结果，请先查一次同名歌单")
    groups = [g for g in (plan.get("groups") or []) if (not keys or g["key"] in keys)]
    j["total"] = len(groups)
    if not groups:
        j["stage"] = "没有要合并的组"
        return {"groups": 0, "added": 0, "deleted": 0, "failed": 0}

    added = deleted = failed = 0
    lines = ["同名歌单合并 %s" % time.strftime("%Y-%m-%d %H:%M:%S"), "计划 %d 组" % len(groups), ""]
    bad = []

    for g in groups:
        await checkpoint(j)
        keeper = g["keeper"]
        j["current"] = keeper["name"]
        try:
            ktracks = await api_list_tracks(keeper["listid"], keeper["dirid"])
            seen = {t["hash"] for t in ktracks if t.get("hash")}
            add_infos = []
            doomed = []
            for o in g["others"]:
                j["stage"] = "从「%s」挑歌" % o["name"]
                ot = await api_list_tracks(o["listid"], o["dirid"])
                for t in ot:
                    h = t.get("hash")
                    if not h or h in seen:
                        continue
                    seen.add(h)
                    add_infos.append((int(t["songid"]), int(t.get("songtype") or 1)))
                doomed.append(o)

            want_key = (int(keeper["dirid"]), int(keeper["listid"]))
            added_here = 0
            for i in range(0, len(add_infos), 20):
                await checkpoint(j)
                batch = add_infos[i:i + 20]
                await asyncio.sleep(GAP)
                ok = await c.songlist.add_songs(want_key[0], batch, tid=0, credential=cred)
                if not ok:
                    raise ApiError("加歌被拒绝")
                added_here += len(batch)
            added += added_here

            for o in doomed:
                await asyncio.sleep(GAP)
                j["stage"] = "删歌单「%s」" % o["name"]
                await c.songlist.delete(int(o["dirid"]), credential=cred)
                deleted += 1

            jlog(j, "%s：“%s”并入 %d 首，删掉 %d 个同名歌单"
                 % (g["key"], keeper["name"], added_here, len(doomed)))
            lines.append("OK   %s | 保留 %s(%d) | 并入 %d | 删 %d"
                         % (g["key"], keeper["name"], int(keeper["count"] or 0), added_here, len(doomed)))
            j["done"] += 1
        except Exception as e:
            failed += 1
            j["fail"] += 1
            j["done"] += 1
            jlog(j, "失败：%s —— %s" % (g["key"], e))
            lines.append("失败 %s | %s" % (g["key"], e))
            bad.append("%s：%s" % (g["key"], e))

    lines.append("")
    lines.append("合计：并入 %d 首，删掉 %d 个歌单，失败 %d 组" % (added, deleted, failed))
    if bad:
        lines.append("")
        lines.append("需要手工处理：")
        lines.extend("- " + x for x in bad)
    path = os.path.join(dev_dir(), time.strftime("同名合并-%Y%m%d-%H%M%S.txt"))
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))
    j["stage"] = "完成"
    return {"groups": len(groups), "added": added, "deleted": deleted, "failed": failed,
            "reportPath": path}


# ============================================================
# HTTP
# ============================================================
class Handler(BaseHTTPRequestHandler):
    server_version = "QQOrganizer/1.0"

    def log_message(self, fmt, *args):
        if "/api/" in (args[0] if args else ""):
            return
        sys.stdout.write("%s %s\n" % (self.command, self.path))

    def _send(self, code, body, ctype="application/json; charset=utf-8"):
        if isinstance(body, (dict, list)):
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        elif isinstance(body, str):
            data = body.encode("utf-8")
        else:
            data = body
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(data)
        except Exception:
            pass

    def _json_body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if not n:
            return {}
        try:
            return json.loads(self.rfile.read(n).decode("utf-8"))
        except Exception:
            return {}

    def do_GET(self):
        self._route("GET")

    def do_POST(self):
        self._route("POST")

    def _route(self, method):
        raw = (self.headers.get("x-mk-device") or "").strip()
        DEV_VAR.set(raw if DEV_RE.match(raw) else "local")
        u = urlparse(self.path)
        path = unquote(u.path)
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        try:
            if not path.startswith("/api/"):
                return self._static(path)
            body = self._json_body() if method == "POST" else {}
            return self._api(path[5:], method, q, body)
        except ApiError as e:
            self._send(e.status, {"error": str(e)})
        except Exception as e:
            traceback.print_exc()
            self._send(500, {"error": str(e)})

    def _static(self, path):
        if path in ("/", ""):
            path = "/index.html"
        fp = os.path.normpath(os.path.join(WEB, path.lstrip("/")))
        if not fp.startswith(WEB) or not os.path.exists(fp):
            return self._send(404, "not found", "text/plain; charset=utf-8")
        ctype = "text/html; charset=utf-8"
        if fp.endswith(".js"):
            ctype = "text/javascript; charset=utf-8"
        elif fp.endswith(".css"):
            ctype = "text/css; charset=utf-8"
        elif fp.endswith(".png"):
            ctype = "image/png"
        with open(fp, "rb") as f:
            self._send(200, f.read(), ctype)

    def _api(self, route, method, q, body):
        # ---------- 登录 ----------
        if route == "status":
            ok = bool(ST.cred and getattr(ST.cred, "musicid", None))
            return self._send(200, {
                "loggedIn": ok,
                "userid": str(getattr(ST.cred, "musicid", "") or "") if ok else "",
                "nickname": ST.nickname,
            })

        if route == "logout":
            clear_cred()
            ST.cred = None
            ST.nickname = ""
            AC(rebuild_client(None))
            return self._send(200, {"ok": True})

        if route == "login/qr":
            t = "mobile"
            # 只用 QQ 音乐 App 扫码：微信/QQ 授权扫码这条路走不通
            etype = QRLoginType.MOBILE
            c = AC(get_client())
            session = QRCodeLoginSession(c.login, etype, interval=1.5, timeout_seconds=240)
            qr = AC(session.get_qrcode())
            ST.qr = qr
            ST.session = session
            ST.qr_type = t
            ST.qr_at = time.time()
            ST.qr_status = 1
            ST.qr_cred = None
            asyncio.run_coroutine_threadsafe(_watch_qr(session, dev_id()), LOOP)
            b64 = base64.b64encode(qr.data).decode()
            return self._send(200, {"qr": "data:image/png;base64," + b64, "type": t})

        if route == "login/check":
            if ST.qr_status == 4 and ST.qr_cred is not None and not (ST.cred and ST.cred.musicid):
                cred = ST.qr_cred
                print("[登录] 扫码成功 musicid=" + str(getattr(cred, "musicid", "")))
                save_cred(cred)
                AC(rebuild_client(cred))
                try:
                    info = AC(get_client().user.get_homepage(str(cred.musicid), credential=cred), timeout=30)
                    ST.nickname = str(_g(info, "nickname", "nick", default="") or "")
                except Exception:
                    ST.nickname = ""
            if ST.qr_status == 4:
                return self._send(200, {"status": 4, "userid": str(getattr(ST.cred, "musicid", "")), "nickname": ST.nickname})
            return self._send(200, {"status": ST.qr_status})

        # ---------- 歌单 ----------
        if route == "playlists":
            return self._send(200, {"list": AC(api_list_playlists())})

        if route.startswith("tracks/"):
            dissid = int(route.split("/", 1)[1])
            dirid = int(q.get("dirid") or 0)
            name = q.get("name") or ""
            tracks = AC(api_list_tracks(dissid, dirid))
            if q.get("sorted") != "1":
                return self._send(200, {"listid": dissid, "total": len(tracks), "tracks": tracks})
            sorted_tracks, det = sort_songs(tracks, name)
            return self._send(200, {
                "listid": dissid, "total": len(sorted_tracks), "det": det,
                "ownCount": sum(1 for t in sorted_tracks if t["_own"]),
                "tracks": [{
                    "fileid": t["fileid"], "hash": t["hash"], "name": t["name"], "songName": t["_stripped"],
                    "singer": t["singer"], "duration": t["duration"], "own": t["_own"],
                    "len": t["_len"], "type": t["_type"], "songtype": t["songtype"],
                } for t in sorted_tracks],
            })

        if route == "delete":
            cred = need_login()
            dirid = int(body.get("dirid") or 0)
            tid = int(body.get("tid") or 0)
            infos = [(int(x["songid"]), int(x.get("songtype") or 1)) for x in (body.get("songs") or [])]
            if not infos:
                raise ApiError("没选歌")
            c = AC(get_client())
            ok = AC(c.songlist.del_songs(dirid, infos, tid=tid, credential=cred))
            return self._send(200, {"ok": bool(ok)})

        # ---------- 搬歌 ----------
        if route.startswith("other/playlists/"):
            uin = route.split("/", 2)[2]
            return self._send(200, {"userid": uin, "list": AC(api_other_playlists(uin))})

        # ---------- 任务 ----------
        if route.startswith("job/"):
            parts = route.split("/")
            if len(parts) == 2 and parts[1] in ("sort-one", "sort-all", "scan", "exchange", "import", "merge-preview", "merge-all"):
                kind = parts[1]
                busy = running_job()
                if busy:
                    raise ApiError(f"已有任务在跑：{busy['title']}（{busy['done']}/{busy['total']}），等它结束或先停止", 409)
                need_login()

                if kind == "sort-one":
                    pl = body.get("pl") or {}
                    j = create_job("sort-one", "整理「%s」" % pl.get("name", ""))
                    j["total"] = 1

                    async def fn(jj, pl=pl):
                        r = await do_sort_one(jj, pl)
                        jj["done"] = 1
                        jj["current"] = pl.get("name", "")
                        jj["stage"] = "跳过" if r.get("skipped") else "已写入"
                        jlog(jj, "歌曲太少，跳过" if r.get("skipped") else f"已重排 {r.get('count')} 首")
                        return r

                    run_job(j, fn)
                    return self._send(200, {"jobId": j["id"]})

                if kind == "sort-all":
                    j = create_job("sort-all", "一键整理全部歌单")

                    async def fn(jj):
                        jj["stage"] = "拉取歌单列表"
                        allp = await api_list_playlists()
                        targets = [p for p in allp if p["type"] == 0 and p["count"] > 0]
                        jj["total"] = len(targets)
                        jj["stage"] = "逐个整理"
                        ok = skip = 0
                        for p in targets:
                            await checkpoint(jj)
                            jj["current"] = p["name"]
                            try:
                                r = await do_sort_one(jj, p)
                                if r.get("skipped"):
                                    skip += 1
                                    jlog(jj, p["name"] + "：跳过")
                                else:
                                    ok += 1
                                    jlog(jj, f"{p['name']}：已重排 {r.get('count')} 首")
                            except Exception as e:
                                jj["fail"] += 1
                                jlog(jj, f"{p['name']}：失败 {e}")
                            jj["done"] += 1
                        jj["stage"] = "完成"
                        return {"ok": ok, "skip": skip, "fail": jj["fail"], "total": len(targets)}

                    run_job(j, fn)
                    return self._send(200, {"jobId": j["id"]})

                if kind == "scan":
                    j = create_job("scan", "扫描重复版本")

                    async def fn(jj):
                        r = await do_scan(jj)
                        s = r["summary"]
                        jlog(jj, f"扫完：{s['lists']} 个歌单、{s['songs']} 首、同名不同版本 {s['dupeGroups']} 组")
                        return r

                    run_job(j, fn)
                    return self._send(200, {"jobId": j["id"]})

                if kind == "exchange":
                    sel = body.get("selections") or {}
                    if not sel:
                        raise ApiError("还没选要保留哪个版本")
                    j = create_job("exchange", "执行版本统一")
                    run_job(j, lambda jj: do_exchange(jj, sel))
                    return self._send(200, {"jobId": j["id"]})

                if kind == "import":
                    srcs = [s for s in (body.get("sources") or []) if s.get("gid")]
                    if not srcs:
                        raise ApiError("没选要搬的歌单")
                    j = create_job("import", "搬歌 %d 个歌单" % len(srcs))
                    run_job(j, lambda jj: do_import(jj, body))
                    return self._send(200, {"jobId": j["id"]})

                if kind == "merge-preview":
                    j = create_job("merge-preview", "查找同名歌单")
                    run_job(j, build_merge_preview)
                    return self._send(200, {"jobId": j["id"]})

                if kind == "merge-all":
                    keys = [str(k) for k in (body.get("keys") or []) if str(k).strip()]
                    if not keys:
                        raise ApiError("没选要合并的组")
                    j = create_job("merge-all", "合并同名歌单 %d 组" % len(keys))
                    run_job(j, lambda jj: do_merge(jj, keys))
                    return self._send(200, {"jobId": j["id"]})

            if len(parts) >= 2:
                j = JOBS.get(parts[1])
                # 任务只对本设备可见：别的设备的任务一律当不存在
                if j is None or j.get("dev") != dev_id():
                    raise ApiError("任务不存在", 404)
                if len(parts) == 2:
                    return self._send(200, pub_job(j))
                act = parts[2]
                if act == "stop":
                    j["stopped"] = True
                    j["stage"] = "正在停止…"
                elif act == "pause":
                    j["paused"] = True
                    j["stage"] = "已暂停"
                elif act == "resume":
                    j["paused"] = False
                return self._send(200, pub_job(j))

        if route == "scan":
            s = load_scan()
            if not s:
                return self._send(200, {"empty": True})
            return self._send(200, dict(public_scan(s), empty=False))

        if route == "scan/plan":
            s = load_scan()
            if not s:
                raise ApiError("没有扫描结果，请先重新扫描")
            plans = build_plans(s, body.get("selections") or {})
            return self._send(200, {
                "plans": len(plans),
                "addCount": sum(1 for p in plans if p["add"]),
                "delCount": sum(len(p["del"]) for p in plans),
                "groups": len(body.get("selections") or {}),
            })

        if route == "merge/plan":
            plan = load_merge_plan()
            if not plan:
                return self._send(200, {"empty": True})
            return self._send(200, dict(plan, empty=False))

        if route == "jobs":
            lst = sorted([x for x in JOBS.values() if x.get("dev") == dev_id()], key=lambda j: -j["startedAt"])[:10]
            return self._send(200, {"list": [pub_job(j) for j in lst]})

        raise ApiError("接口不存在：" + route, 404)


def main():
    ST.cred = load_cred()
    if ST.cred:
        try:
            AC(get_client(), timeout=60)
            print("[登录态] 已载入账号", ST.cred.musicid)
        except Exception as e:
            print("[登录态] 载入失败，需要重新登录：", e)
            ST.cred = None

    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    url = f"http://127.0.0.1:{PORT}"
    print("")
    print("  QQ 音乐歌单整理器已启动")
    print("  " + url)
    print("  关掉这个黑窗口即退出")
    print("")
    if not os.environ.get("QQ_NO_BROWSER"):
        try:
            os.startfile(url)
        except Exception:
            pass
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
