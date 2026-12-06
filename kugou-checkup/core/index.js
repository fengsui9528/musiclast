// 酷狗接口封装：统一节流 + 限流重试，上层不用关心这些
const path = require('path');
const { createRequest } = require('./util');
const { getSingerStr, parseSongName } = require('./text');

const MODULE_DIR = path.join(__dirname, 'module');
function mod(name) {
  return require(path.join(MODULE_DIR, name + '.js'));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ===== 全局节流：任意两次请求之间至少间隔 GAP =====
let GAP = Number(process.env.KG_GAP) || 700;
let lastAt = 0;
function setGap(ms) { GAP = Math.max(200, Number(ms) || 700); }
function getGap() { return GAP; }

async function throttle(extra) {
  const wait = lastAt + GAP + (extra || 0) - Date.now();
  if (wait > 0) await sleep(wait);
  lastAt = Date.now();
}

// ===== 限流识别 =====
const RATE_CODES = new Set([20017, 20018, 20019]);
function isRateLimited(body) {
  if (!body) return false;
  if (body.status === 0 && RATE_CODES.has(Number(body.error_code))) return true;
  const msg = String(body.errmsg || body.error_msg || body.error || '');
  return /频繁|too\s*(many|frequent)|rate.?limit|系统繁忙/i.test(msg);
}

class KgError extends Error {
  constructor(msg, body) {
    super(msg);
    this.name = 'KgError';
    this.body = body;
    this.rateLimited = isRateLimited(body);
  }
}

/**
 * 发一次请求，遇到限流/网络错误自动退避重试
 * @param {Function} fn  (params, createRequest) => Promise<{body, cookie}>
 */
async function call(label, fn, params, opts = {}) {
  const retries = opts.retries == null ? 3 : opts.retries;
  const delays = [4000, 12000, 30000];
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    await throttle(attempt * 600);
    let res;
    try {
      res = await fn(params, createRequest);
    } catch (e) {
      lastErr = e;
      const code = e && e.body && Number(e.body.error_code);
      const detail = (e && e.message) || (code ? 'error_code=' + code : '') || '接口无响应';
      if (attempt < retries && code !== 20017 && code !== 20018) {
        if (opts.onRetry) opts.onRetry(label, '网络错误 ' + detail, attempt + 1);
        await sleep(delays[Math.min(attempt, delays.length - 1)]);
        continue;
      }
      if (code === 20017 || code === 20018) {
        throw new KgError(label + ' 失败：登录身份失效（' + code + '），请点左下角「退出登录」后重新扫码', e.body);
      }
      throw new KgError(label + ' 失败：' + detail);
    }
    const body = res && res.body;
    if (body && isRateLimited(body)) {
      const code = Number(body.error_code);
      if (!opts._triedRefresh && (code === 20017 || code === 20018) && params && params.cookie) {
        opts._triedRefresh = true;
        if (await refreshToken(params)) continue;
      }
      if (attempt < retries) {
        if (opts.onRetry) opts.onRetry(label, '被限流，等待重试', attempt + 1);
        await sleep(delays[Math.min(attempt, delays.length - 1)]);
        continue;
      }
      if (code === 20017 || code === 20018) {
        throw new KgError(label + ' 失败：登录身份失效（' + code + '），请点左下角「退出登录」后重新扫码', body);
      }
      throw new KgError(label + '：接口限流（error_code=' + body.error_code + '），请降低速度或稍后再试', body);
    }
    return res;
  }
  throw lastErr || new KgError(label + ' 失败');
}

// ===== 曲目归一化 =====
function normalizeTrack(f) {
  const singer = getSingerStr(f);
  const displayName = f.name || f.filename || f.FileName || f.songname || f.file_name || '';
  return {
    fileid: String(f.fileid != null ? f.fileid : f.file_id != null ? f.file_id : ''),
    name: displayName,
    songName: parseSongName(displayName, singer),
    singer,
    hash: String(f.hash || f.FileHash || '').toUpperCase(),
    duration: Math.round(Number(f.Duration || f.duration || (f.timelen ? f.timelen / 1000 : 0)) || 0),
    // 精确时长（毫秒）用来分辨「同一录音的不同音源」和「不同版本」
    timelen: Number(f.timelen || f.Duration || 0) || 0,
    bitrate: Number(f.bitrate || 0) || 0,
    size: Number(f.size || 0) || 0,
    album_id: Number(f.album_id || f.AlbumID || f.albumid || 0) || 0,
    mixsongid: Number(f.mixsongid || f.MixSongID || f.mix_song_id || 0) || 0,
  };
}

// ===== 登录 =====
async function qrKey(deviceCookie) {
  // 必须用 App 身份（appid=1001）。传 type:'web' 会拿到网页身份，云歌单接口全被拒（20017）
  const r = await call('获取二维码', mod('login_qr_key'), { cookie: deviceCookie || {} });
  return r.body && r.body.data && (r.body.data.qrcode || r.body.data.key);
}

async function qrImage(key) {
  const r = await call('生成二维码', mod('login_qr_create'), { key, qrimg: true });
  return (r.body && r.body.data && r.body.data.base64) || '';
}

async function qrCheck(key, deviceCookie) {
  return call('查询扫码状态', mod('login_qr_check'), { key, cookie: deviceCookie });
}

async function sendCode(mobile, deviceCookie) {
  return call('发送验证码', mod('captcha_sent'), { mobile, cookie: deviceCookie });
}

async function phoneLogin(mobile, code, deviceCookie) {
  return call('手机登录', mod('login_cellphone'), { mobile, code, cookie: deviceCookie });
}

// ===== 刷新登录态（补齐 t1 / token 作用域）=====
let _refreshing = false;
async function refreshToken(params) {
  if (_refreshing) return false;
  const ck = params && params.cookie;
  if (!ck || !ck.token || !ck.userid) return false;
  _refreshing = true;
  try {
    const r = await mod('login_token')({ cookie: ck, token: ck.token, userid: ck.userid }, createRequest);
    const body = r && r.body;
    if (!body || Number(body.status) !== 1) return false;
    (r.cookie || []).forEach((c) => {
      const i = c.indexOf('=');
      if (i > 0) ck[c.slice(0, i)] = c.slice(i + 1);
    });
    try {
      require('../app/store').saveCookie(ck);
    } catch (e) { /* 存盘失败不影响本次请求 */ }
    console.log('[登录] token 已刷新，补齐 t1');
    return true;
  } catch (e) {
    return false;
  } finally {
    _refreshing = false;
  }
}

// ===== 搜索 =====
async function search(cookie, keyword, page = 1, pagesize = 20) {
  const r = await call('搜索歌曲', mod('search'), { cookie, keyword, page, pagesize });
  const d = r && r.body && r.body.data;
  const list = (d && (d.lists || d.info)) || [];
  return list.map((f) => {
    const singer = f.SingerName || '';
    const fileName = f.FileName || f.OriSongName || '';
    return {
      hash: String(f.FileHash || '').toUpperCase(),
      name: fileName,
      songName: parseSongName(fileName, singer),
      singer,
      duration: Number(f.Duration) || 0,
      album_id: Number(f.AlbumID) || 0,
      album: String(f.AlbumName || ''),
      mixsongid: Number(f.MixSongID) || 0,
      bitrate: Number(f.Bitrate) || 0,
    };
  }).filter((x) => x.hash);
}

// ===== 歌单 =====
async function listPlaylists(cookie, onPage) {
  const all = [];
  for (let page = 1; page <= 10; page++) {
    const r = await call('拉歌单列表', mod('user_playlist'), { cookie, page, pagesize: 500 });
    const body = r && r.body;
    if (!body) throw new KgError('歌单列表返回为空');
    const d = body.data;
    let list = null;
    if (d && Array.isArray(d.info)) list = d.info;
    else if (Array.isArray(body.data)) list = body.data;
    else if (d && Array.isArray(d.list)) list = d.list;
    if (!list) throw new KgError('无法解析歌单列表：' + JSON.stringify(body).slice(0, 200));
    for (const p of list) {
      all.push({
        listid: Number(p.listid || 0),
        name: String(p.name || ''),
        count: Number(p.count || p.m_count || 0),
        type: Number(p.type || 0),
        is_def: Number(p.is_def || 0),
        gid: String(p.global_collection_id || ''),
        list_ver: Number(p.list_ver || 0),
        cover: String(p.pic || ''),
      });
    }
    if (onPage) onPage(page, list.length, all.length);
    if (list.length < 500) break;
  }
  return all;
}

// 自己歌单的全部歌曲
async function listTracks(cookie, listid, type, opts = {}) {
  const all = [];
  let listVer = 0;
  const maxPages = opts.onlyFirst ? 1 : 60;
  for (let page = 1; page <= maxPages; page++) {
    const r = await call('拉歌单歌曲', mod('playlist_track_all_new'), {
      cookie, listid, type: type || 0, page, pagesize: 300,
    }, opts);
    const body = r && r.body;
    if (!body) throw new KgError('歌曲列表返回为空');
    const d = body.data;
    let files = null;
    if (d && Array.isArray(d.info)) files = d.info;
    else if (d && Array.isArray(d.files)) files = d.files;
    if (d && d.list_ver !== undefined) listVer = Number(d.list_ver) || 0;
    if (!files) {
      if (d && (Number(d.count) === 0 || d.info === null)) break;
      throw new KgError('无法解析歌曲列表（listid=' + listid + '）：' + JSON.stringify(body).slice(0, 200));
    }
    for (const f of files) all.push(normalizeTrack(f));
    if (opts.onPage) opts.onPage(page, all.length);
    if (files.length < 300) break;
  }
  return { tracks: all, listVer };
}

// 别人的公开歌单列表
async function otherPlaylists(cookie, userid) {
  const all = [];
  for (let page = 1; page <= 10; page++) {
    const r = await call('拉对方歌单', mod('other_playlists'), { cookie, id: userid, page, pagesize: 100 });
    const body = r && r.body;
    if (!body || body.status === 0) {
      if (all.length) break;
      throw new KgError((body && (body.errmsg || body.error_msg)) || ('接口返回 code=' + (body && body.error_code)) || '对方歌单不可读');
    }
    const d = body.data || {};
    const rows = d.info || d.lists || d.data || d.list || [];
    for (const it of rows) {
      all.push({
        listid: Number(it.listid || it.list_id || 0),
        gid: String(it.global_collection_id || it.gid || ''),
        name: String(it.name || it.list_name || it.specialname || ''),
        count: Number(it.count || it.m_count || 0),
        type: Number(it.type || 0),
      });
    }
    if (rows.length < 100) break;
  }
  return all;
}

// 别人的歌单全部歌曲（按 gid 读）
async function otherTracks(cookie, gid, opts = {}) {
  const all = [];
  const pagesize = 100;
  for (let page = 1; page <= 100; page++) {
    const r = await call('读对方歌单歌曲', mod('playlist_track_all'), { cookie, id: gid, page, pagesize }, opts);
    const body = r && r.body;
    if (!body || body.status === 0) {
      if (all.length) break;
      const code = body && body.error_code;
      throw new KgError('对方歌单不可读' + (code ? '（code=' + code + '）' : '') + '，可能是私密歌单');
    }
    const d = body.data || {};
    const rows = d.songs || d.info || d.lists || d.list || [];
    for (const f of rows) {
      if (!f) continue;
      all.push(normalizeTrack(f));
    }
    if (opts.onPage) opts.onPage(page, all.length);
    if (rows.length < pagesize) break;
  }
  return all;
}

async function createPlaylist(cookie, name) {
  const r = await call('新建歌单', mod('playlist_add'), { cookie, name });
  const body = r && r.body;
  const d = (body && (body.data || body)) || {};
  const info = d.info || d;   // 实际返回把 listid 藏在 data.info 里
  const gid = String(info.global_collection_id || d.global_collection_id || '');
  const id =
    Number(info.listid || info.list_id || info.list_create_listid || 0) ||
    Number(gid.split('_').pop()) ||
    0;
  if (!id) throw new KgError('新建歌单失败：' + JSON.stringify(body || {}).slice(0, 200));
  return id;
}

// ===== 写操作 =====
async function sortTracks(cookie, listid, type, listVer, ordered) {
  const data = ordered.map((t, i) => t.fileid + '|' + i).join(',');
  const r = await call('写入排序', mod('playlist_tracks_sort'), {
    cookie, listid, list_ver: listVer || 0, type: type || 0, data,
  });
  return r.body;
}

async function deleteTracks(cookie, listid, type, listVer, fileids) {
  const ids = (Array.isArray(fileids) ? fileids : [fileids]).filter(Boolean);
  if (!ids.length) return { ok: true, skipped: true };
  const r = await call('删除歌曲', mod('playlist_tracks_del'), {
    cookie, listid, list_ver: listVer || 0, type: type || 0, fileids: ids.join(','),
  });
  const body = r.body || {};
  if (body.status === 0) {
    throw new KgError('删除失败：' + (body.errmsg || body.error_msg || ('code=' + body.error_code)));
  }
  return body;
}

// items: [{name, hash, album_id, mixsongid}]
async function addTracks(cookie, listid, type, items) {
  if (!items.length) return { ok: true, skipped: true };
  const data = items
    .map((t) => [t.name || t.songName || '', t.hash, t.album_id || 0, t.mixsongid || 0].join('|'))
    .join(',');
  const r = await call('添加歌曲', mod('playlist_tracks_add'), { cookie, listid, type: type || 0, data });
  const body = r.body || {};
  if (body.status === 0) {
    throw new KgError('添加失败：' + (body.errmsg || body.error_msg || ('code=' + body.error_code)));
  }
  return body;
}

async function deletePlaylist(cookie, listid, type = 0) {
  const r = await call('删除歌单', mod('playlist_del'), { cookie, listid, type });
  const body = r.body || {};
  if (body.status === 0) {
    throw new KgError('删除歌单失败：' + (body.errmsg || body.error_msg || ('code=' + body.error_code)));
  }
  return body;
}

// 从各种返回结构里捞出最新的 list_ver（写操作会改它）
function pickListVer(body) {
  if (!body || typeof body !== 'object') return 0;
  const stack = [body];
  let seen = 0;
  while (stack.length && seen < 50) {
    const cur = stack.pop();
    seen++;
    if (!cur || typeof cur !== 'object') continue;
    for (const [k, v] of Object.entries(cur)) {
      const key = k.toLowerCase();
      if ((key === 'list_ver' || key === 'listver') && Number(v) > 0) return Number(v);
      if (v && typeof v === 'object') stack.push(v);
    }
  }
  return 0;
}

// ===== 登录态自检：用最小请求确认这个 token 真能读云歌单 =====
// 扫码/验证码刚拿到 token 时，如果平台 appid 和云歌单接口不一致，token 调 cloudlist 会 20017。
// 登录当口就探一次，失败直接告诉用户，而不是等他点歌单时才「瞬间掉登录态」。
async function probeLogin(cookie) {
  try {
    const r = await call('验证登录态', mod('user_playlist'), { cookie, page: 1, pagesize: 1 }, { retries: 0 });
    const body = (r && r.body) || {};
    return { ok: true, body };
  } catch (e) {
    const code = Number((e && e.body && e.body.error_code) || 0);
    return { ok: false, code, msg: (e && e.message) || '验证失败' };
  }
}

module.exports = {
  KgError, sleep, setGap, getGap, pickListVer, search, refreshToken, call, probeLogin,
  qrKey, qrImage, qrCheck, sendCode, phoneLogin,
  listPlaylists, listTracks, otherPlaylists, otherTracks, createPlaylist,
  sortTracks, deleteTracks, addTracks, deletePlaylist,
};
