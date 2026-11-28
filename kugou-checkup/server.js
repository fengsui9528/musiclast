/**
 * 歌单体检 Web 服务（对外 /musiclast）
 * 端口 8890，只监听 127.0.0.1，由 nginx 反代
 *
 * 一人一号模型：
 *   - 前端在 localStorage 里存一个设备 id，每个请求带 x-mk-device 头
 *   - 每台设备必须登录自己的酷狗账号（扫码 / 手机验证码），登录态存 data/sessions.json
 *   - 服务器不保留任何公共账号：data/fingerprint.json 里只有设备指纹（mid/guid/dfid…），没有 token
 *   - 任务、歌单缓存、导出结果全部按设备隔离，多人可以同时体检
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const kg = require('./core/index.js');
const artist = require('./core/artist.js');
const { checkOne } = require('./core/checkup.js');

const PORT = Number(process.env.PORT) || 8890;
const BASE = __dirname;
const DATA = path.join(BASE, 'data');
const SESS_FILE = path.join(DATA, 'sessions.json');
const FP_FILE = path.join(DATA, 'fingerprint.json');
const LEGACY_FILE = path.join(DATA, 'cookie.json'); // 仅用于一次性迁移指纹，登录凭证不再读取
const SESSION_TTL = 45 * 24 * 3600 * 1000;

// 设备指纹字段：接口签名/风控需要，登录时继承，不含任何账号信息
const DEVICE_FIELDS = ['KUGOU_API_GUID', 'KUGOU_API_MID', 'KUGOU_API_DEV', 'KUGOU_API_MAC', 'KUGOU_API_WEBGL', 'dfid'];

function readJson(file, def) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return def; }
}

// ---------------- 设备指纹（无账号信息） ----------------
let fpCache = { at: 0, data: {} };
function fingerprint() {
  try {
    const st = fs.statSync(FP_FILE);
    if (!fpCache.data || fpCache.at !== st.mtimeMs) {
      const d = readJson(FP_FILE, {}) || {};
      const t = {};
      for (const k of DEVICE_FIELDS) if (d[k]) t[k] = d[k];
      fpCache = { at: st.mtimeMs, data: t };
    }
  } catch (e) {
    // 一次性迁移：老部署只有 cookie.json，只取指纹字段，token 一律丢弃
    try {
      const lg = readJson(LEGACY_FILE, {}) || {};
      const t = {};
      for (const k of DEVICE_FIELDS) if (lg[k]) t[k] = lg[k];
      if (Object.keys(t).length) {
        fs.mkdirSync(DATA, { recursive: true });
        fs.writeFileSync(FP_FILE, JSON.stringify(t, null, 2), { mode: 0o600 });
        fpCache = { at: 0, data: t };
      }
    } catch (e2) { console.error('[fingerprint] 迁移失败', e2.message); }
  }
  return { ...fpCache.data };
}

// 首次启动：没有指纹文件就现场生成一套设备指纹（只有设备标识，不含任何账号）。
// 扫码/密码登录靠它跟酷狗换 key，所以必须存在；删掉它会换一套设备身份。
function ensureFingerprint() {
  if (Object.keys(fingerprint()).length) return;
  try {
    const { getGuid, calculateMid, randomString, randomNumber } = require('./core/util/util.js');
    const guid = String(getGuid()).replace(/-/g, '');
    const fp = {
      KUGOU_API_GUID: guid,
      KUGOU_API_MID: String(calculateMid(guid + randomString(16))),
      KUGOU_API_DEV: randomString(10),
      KUGOU_API_MAC: '02:00:00:00:00:00',
      KUGOU_API_WEBGL: String(randomNumber(19)),
      dfid: randomString(24),
    };
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(FP_FILE, JSON.stringify(fp, null, 2), { mode: 0o600 });
    fpCache = { at: 0, data: fp };
    console.log('[指纹] 已生成新的设备指纹（不含账号信息）：' + FP_FILE);
  } catch (e) {
    console.error('[指纹] 生成失败', e.message);
  }
}
// ---------------- 每台设备的登录态 ----------------
let sessions = readJson(SESS_FILE, {}) || {};
if (!sessions || typeof sessions !== 'object') sessions = {};
(function prune() {
  let dirty = false;
  for (const [k, v] of Object.entries(sessions)) {
    if (!v || !v.at || Date.now() - v.at > SESSION_TTL) { delete sessions[k]; dirty = true; }
  }
  if (dirty) saveSessions();
})();
function saveSessions() {
  try {
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(SESS_FILE, JSON.stringify(sessions), { mode: 0o600 });
  } catch (e) { console.error('[sessions] 写盘失败', e.message); }
}
function sessionOf(dev) {
  const s = sessions[dev];
  if (!s || !s.cookie || !s.cookie.token) return null;
  return s;
}
function cookieFor(dev) {
  const s = sessionOf(dev);
  if (!s) return null;
  return { ...fingerprint(), ...s.cookie };
}
function noLogin() {
  const e = new Error('请先登录你自己的酷狗账号');
  e.needLogin = true;
  return e;
}

// ---------------- 歌单缓存（按设备） ----------------
const plCaches = new Map();
// 选版本：按歌名搜到的候选，缓存 10 分钟
const verCaches = new Map();
const VER_TTL = 10 * 60 * 1000;
async function getPlaylists(dev, cookie, force) {
  const c = plCaches.get(dev);
  if (!force && c && Date.now() - c.at < 60 * 1000) return c;
  const lists = await kg.listPlaylists(cookie);
  const rec = { at: Date.now(), data: lists };
  plCaches.set(dev, rec);
  return rec;
}

// ---------------- 任务（按设备） ----------------
const jobs = new Map();
const JOB_KEEP = 12 * 3600 * 1000;
function pruneJobs() {
  const now = Date.now();
  for (const [k, j] of jobs) {
    if (!j.running && j.finishedAt && now - j.finishedAt > JOB_KEEP) jobs.delete(k);
  }
}

// ---------------- 登录中间状态 ----------------
const qrStates = new Map(); // dev -> { key, at }

function mergeSetCookies(cookie, arr) {
  for (const raw of arr || []) {
    if (!raw || typeof raw !== 'string') continue;
    const first = raw.split(';')[0];
    const i = first.indexOf('=');
    if (i <= 0) continue;
    const k = first.slice(0, i).trim();
    const v = first.slice(i + 1).trim();
    if (k) cookie[k] = v;
  }
  return cookie;
}

function sameOrigin(req) {
  // 简易 CSRF 防护：带 Origin 时必须同站
  const o = req.headers.origin;
  if (!o) return true;
  try {
    const h = String(req.headers.host || '');
    return new URL(o).host === h;
  } catch (e) { return false; }
}

// ---------------- HTTP ----------------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  const json = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
  };
  const readBody = async () => {
    let body = '';
    for await (const ch of req) {
      body += ch;
      if (body.length > 2 * 1024 * 1024) throw new Error('请求体太大');
    }
    try { return JSON.parse(body || '{}'); } catch (e) { return {}; }
  };

  const dev = (() => {
    const h = String(req.headers['x-mk-device'] || url.searchParams.get('dev') || '').trim();
    return /^[A-Za-z0-9_-]{6,80}$/.test(h) ? h : 'anon';
  })();

  try {
    if (p === '/' || p === '/index.html') {
      const html = fs.readFileSync(path.join(BASE, 'public/index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html);
    }

    if (req.method === 'POST' && !sameOrigin(req)) return json(403, { ok: false, error: '非法来源' });

    // 当前设备登录的是谁
    if (p === '/api/me') {
      const s = sessionOf(dev);
      return json(200, {
        ok: true,
        logged: !!s,
        needLogin: !s,
        userid: s ? String(s.userid || s.cookie.userid || '') : '',
        loginAt: s ? s.at : 0,
        via: s ? String(s.via || '') : '',
        fpOk: Object.keys(fingerprint()).length > 0,
      });
    }

    if (p === '/api/playlists') {
      const ck = cookieFor(dev);
      if (!ck) throw noLogin();
      const force = url.searchParams.get('force') === '1';
      const rec = await getPlaylists(dev, ck, force);
      const lists = rec.data;
      return json(200, {
        ok: true,
        total: lists.length,
        at: rec.at,
        lists: lists.map((l) => ({ listid: l.listid, name: l.name, count: l.count, is_def: l.is_def, type: l.type })),
      });
    }

    // 服务健康（不涉及任何账号）
    if (p === '/api/health') {
      let fpAt = 0;
      try { fpAt = fs.statSync(FP_FILE).mtimeMs; } catch (e) {}
      const fpOk = Object.keys(fingerprint()).length > 0;
      return json(200, { ok: true, alive: fpOk, fpOk, fpAt, sessions: Object.keys(sessions).length });
    }

    // ---------- 登录：扫码 ----------
    if (p === '/api/login/qr' && req.method === 'POST') {
      const ck = fingerprint();
      const key = await kg.qrKey(ck);
      if (!key) return json(502, { ok: false, error: '拿不到二维码，稍后再试' });
      const img = await kg.qrImage(key);
      qrStates.set(dev, { key, at: Date.now() });
      return json(200, { ok: true, key, img, ttl: 180 });
    }

    if (p === '/api/login/qr/status') {
      const key = String(url.searchParams.get('key') || '').trim();
      if (!key) return json(400, { ok: false, error: '缺少 key' });
      const ck = fingerprint();
      const st = await kg.qrCheck(key, ck);
      const status = Number((st.body && st.body.data && st.body.data.status) || 0);
      if (status === 4) {
        mergeSetCookies(ck, st.cookie);
        if (!ck.token) return json(502, { ok: false, error: '扫码成功但没拿到登录凭证，请重试' });
        // 顺手刷一次 token（补 t1），再用最小请求自检，避免「扫码后瞬间掉登录态」
        await kg.refreshToken({ cookie: ck }).catch(() => false);
        const probe = await kg.probeLogin(ck);
        if (!probe.ok) {
          return json(502, {
            ok: false,
            error: '扫码拿到了凭证，但酷狗拒绝读取歌单（' + (probe.code || '未知') + '）。请用酷狗音乐 App 重新扫码；若一直这样，把这条错误告诉开发者。',
          });
        }
        sessions[dev] = { cookie: ck, userid: String(ck.userid || ''), at: Date.now(), loginAt: Date.now(), via: 'qr' };
        saveSessions();
        plCaches.delete(dev);
        jobs.delete(dev);
        return json(200, { ok: true, status, userid: String(ck.userid || '') });
      }
      return json(200, { ok: true, status });
    }

    // ---------- 登录：手机验证码 ----------
    if (p === '/api/login/sms' && req.method === 'POST') {
      const { mobile } = await readBody();
      if (!/^1\d{10}$/.test(String(mobile || ''))) return json(400, { ok: false, error: '手机号格式不对' });
      const ck = fingerprint();
      let r;
      try {
        r = await kg.sendCode(mobile, ck);
      } catch (e) {
        const code = Number((e && e.body && e.body.error_code) || 0);
        const hint = code === 20028 ? '（酷狗要求滑块验证，短信通道暂时用不了，请改用扫码登录）' : '';
        return json(502, { ok: false, error: '酷狗没接收这条验证码请求' + (code ? '（' + code + '）' : '') + hint });
      }
      const body = (r && r.body) || {};
      if (Number(body.status) === 1) return json(200, { ok: true, count: (body.data && body.data.count) || 0 });
      return json(502, { ok: false, error: body.errmsg || body.error_msg || ('发送失败 code=' + (body.error_code || '?')) });
    }

    if (p === '/api/login/sms/verify' && req.method === 'POST') {
      const { mobile, code } = await readBody();
      if (!/^1\d{10}$/.test(String(mobile || ''))) return json(400, { ok: false, error: '手机号格式不对' });
      if (!/^\d{4,8}$/.test(String(code || ''))) return json(400, { ok: false, error: '验证码格式不对' });
      const ck = fingerprint();
      const r = await kg.phoneLogin(mobile, code, ck);
      const body = (r && r.body) || {};
      if (Number(body.status) !== 1) {
        return json(502, { ok: false, error: body.errmsg || body.error_msg || ('登录失败 code=' + (body.error_code || '?')) });
      }
      mergeSetCookies(ck, r.cookie);
      if (!ck.token) return json(502, { ok: false, error: '登录成功但没拿到凭证，请重试' });
      await kg.refreshToken({ cookie: ck }).catch(() => false);
      const probe = await kg.probeLogin(ck);
      if (!probe.ok) {
        return json(502, {
          ok: false,
          error: '验证码登录成功，但酷狗拒绝读取歌单（' + (probe.code || '未知') + '）。可换扫码登录再试；若一直这样，把这条错误告诉开发者。',
        });
      }
      sessions[dev] = { cookie: ck, userid: String(ck.userid || ''), at: Date.now(), loginAt: Date.now(), via: 'sms' };
      saveSessions();
      plCaches.delete(dev);
      jobs.delete(dev);
      return json(200, { ok: true, userid: String(ck.userid || '') });
    }

    if (p === '/api/logout' && req.method === 'POST') {
      delete sessions[dev];
      saveSessions();
      plCaches.delete(dev);
      jobs.delete(dev);
      return json(200, { ok: true });
    }

    // ---------- 体检 ----------
    if (p === '/api/checkup' && req.method === 'POST') {
      const ck = cookieFor(dev);
      if (!ck) throw noLogin();
      const { name, listid, type } = await readBody();
      if (!name && !listid) return json(400, { ok: false, error: '缺少歌单名' });
      const prev = jobs.get(dev);
      if (prev && prev.running) return json(409, { ok: false, error: '你的上一次体检还在跑，等它跑完再点' });

      const rec = await getPlaylists(dev, ck);
      const lists = rec.data;
      const target = listid
        ? lists.find((l) => String(l.listid) === String(listid))
        : lists.find((l) => l.name === name);
      if (!target) return json(404, { ok: false, error: '找不到这个歌单，点右上角刷新歌单列表试试' });

      const job = {
        id: Date.now(), name: target.name, listid: target.listid, type: Number(type || target.type || 0),
        running: true, stage: 'start', msg: '准备中…', page: 0, acc: 0, total: 0,
        startedAt: Date.now(), finishedAt: 0, result: null, error: null,
      };
      jobs.set(dev, job);
      const cur = job;

      checkOne({
        cookie: ck,
        playlist: { ...target, type: Number(type || target.type || 0) },
        onProgress: (stage, d) => {
          cur.stage = stage;
          if (d) {
            cur.msg = d.msg || cur.msg;
            if (d.page !== undefined) cur.page = d.page;
            if (d.acc !== undefined) cur.acc = d.acc;
            if (d.total !== undefined) cur.total = d.total;
          }
        },
      }).then((r) => {
        cur.result = r;
        cur.running = false;
        cur.finishedAt = Date.now();
        cur.stage = 'done';
        cur.msg = r.ok ? `完成：缺 ${r.missing.studio.length} 首正式作品` : r.reason;
      }).catch((e) => {
        cur.running = false;
        cur.finishedAt = Date.now();
        cur.stage = 'error';
        cur.error = e.message || String(e);
        cur.msg = '出错：' + cur.error;
      });

      return json(200, { ok: true, jobId: cur.id, name: cur.name });
    }

    if (p === '/api/job') {
      pruneJobs();
      const job = jobs.get(dev);
      if (!job) return json(200, { ok: true, job: null });
      return json(200, { ok: true, job });
    }

    // ---------- 勾选缺歌，加回歌单 ----------
    if (p === '/api/add-tracks' && req.method === 'POST') {
      const ck = cookieFor(dev);
      if (!ck) throw noLogin();
      const { listid, type, items } = await readBody();
      if (!listid) return json(400, { ok: false, error: '缺少歌单 id' });
      if (!Array.isArray(items) || !items.length) return json(400, { ok: false, error: '没有勾选歌曲' });
      if (items.length > 300) return json(400, { ok: false, error: '一次最多加 300 首' });
      const clean = items.map((x) => ({
        name: String((x && x.name) || '').slice(0, 120),
        hash: String((x && x.hash) || '').toUpperCase(),
        album_id: Number((x && x.album_id) || 0) || 0,
        mixsongid: Number((x && x.mixsongid) || 0) || 0,
      })).filter((x) => x.hash);
      if (!clean.length) return json(400, { ok: false, error: '勾选的歌曲缺少 hash，无法添加' });
      try {
        const r = await kg.addTracks(ck, Number(listid), Number(type) || 0, clean);
        plCaches.delete(dev);
        return json(200, { ok: true, count: clean.length, added: clean.length, raw: (r && r.status) || 0 });
      } catch (e) {
        return json(500, { ok: false, error: e.message || String(e) });
      }
    }

    // ---------- 选版本：按歌名搜酷狗，列出同名不同版本 ----------
    if (p === '/api/versions' && req.method === 'POST') {
      const ck = cookieFor(dev);
      if (!ck) throw noLogin();
      const { name, singer, all } = await readBody();
      const title = String(name || '').trim().slice(0, 80);
      if (!title) return json(400, { ok: false, error: '缺少歌名' });
      const ckKey = `${dev}|${title}|${all ? 'all' : 'own'}`;
      const hit = verCaches.get(ckKey);
      if (hit && Date.now() - hit.at < VER_TTL) return json(200, { ok: true, list: hit.list, cached: true });

      const kwKey = artist.keyOf(title);
      const out = [];
      const seen = new Set();
      const singerNorm = String(singer || '').trim();
      const take = (arr) => {
        for (const x of arr) {
          if (!x || !x.hash || seen.has(x.hash)) continue;
          const k = artist.keyOf(x.songName || x.name);
          const isOwn = !!(singerNorm && String(x.singer || '').includes(singerNorm));
          // 歌名必须真的对得上：精确 / 同音异字；模糊包含只在本歌手的结果里放行
          const same = k === kwKey || artist.isSameByPinyin(k, kwKey) || (isOwn && artist.isSameTitle(k, kwKey));
          if (!same) continue;
          seen.add(x.hash);
          out.push({
            name: x.songName || x.name,
            singer: x.singer || '',
            album: x.album || '',
            duration: Number(x.duration) || 0,
            hash: x.hash,
            album_id: Number(x.album_id) || 0,
            mixsongid: Number(x.mixsongid) || 0,
            own: isOwn,
          });
        }
      };
      const q1 = await kg.search(ck, `${title} ${singerNorm}`.trim(), 1, 30).catch(() => []);
      take(q1);
      if (all) {
        const q2 = await kg.search(ck, title, 1, 30).catch(() => []);
        take(q2);
      }
      out.sort((a, b) => (b.own ? 1 : 0) - (a.own ? 1 : 0));
      const list = out.slice(0, 40);
      verCaches.set(ckKey, { at: Date.now(), list });
      return json(200, { ok: true, list });
    }

    if (p === '/api/export' && req.method === 'POST') {
      const job = jobs.get(dev);
      if (!job || !job.result || !job.result.ok) return json(400, { ok: false, error: '还没有结果' });
      const { kind: kd } = await readBody();
      const kind = String(kd || 'studio');
      const r = job.result;
      const rows = kind === 'live' ? r.missing.live
        : kind === 'liveOwn' ? (r.missing.liveOwn || [])
        : kind === 'liveCover' ? (r.missing.liveCover || [])
        : kind === 'extra' ? r.extra : r.missing.studio;
      const lines = [kind === 'extra' ? '歌名,实际歌手,时长(秒)' : '歌名,发行时间,时长(秒),专辑'];
      for (const t of rows) {
        const cells = kind === 'extra'
          ? [t.name, t.singer || '', t.duration || 0]
          : [t.name, t.pubDate || '', t.duration || 0, t.albumName || ''];
        lines.push(cells.map((x) => `"${String(x).replace(/"/g, '""')}"`).join(','));
      }
      // 设备 id 只在请求头里，不进 URL（避免被 nginx 日志记下来）
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end('\ufeff' + lines.join('\n'));
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  } catch (e) {
    if (e && e.needLogin) return json(401, { ok: false, needLogin: true, error: e.message });
    console.error('[musiclast]', e && e.stack || e);
    json(500, { ok: false, error: e.message || String(e) });
  }
});

ensureFingerprint();

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[musiclast] http://127.0.0.1:${PORT}`);
});
