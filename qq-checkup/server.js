'use strict';
/**
 * QQ 音乐版歌单体检服务
 * - 同进程内启动 @yakult-green-tea/qq-music-api（127.0.0.1:8891）
 * - 自己对外提供 :8892 的网页与 /api/*
 * - 一人一号：每台设备（x-mk-device）各自保存 session token
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 8892);
const QQ_PORT = Number(process.env.QQ_PORT || 8891);
const ROOT = __dirname;
const DATA = path.join(ROOT, 'data');
const PUB = path.join(ROOT, 'public');
const SESS_FILE = path.join(DATA, 'sessions.json');
const SESSION_TTL = 45 * 24 * 3600 * 1000;

process.env.PORT = String(QQ_PORT);
process.env.QQ_API_BASE = process.env.QQ_API_BASE || ('http://127.0.0.1:' + QQ_PORT);
if (!process.env.QQ_SESSION_SECRET) process.env.QQ_SESSION_SECRET = crypto.randomBytes(24).toString('hex');
if (!process.env.QQ_AUTH_SESSION_PATH) {
  fs.mkdirSync(DATA, { recursive: true });
  process.env.QQ_AUTH_SESSION_PATH = path.join(DATA, 'qq-auth-state.bin');
}

const qq = require('./lib/qq');
const checkup = require('./lib/checkup');

// ---------- 内部 QQ 服务（同进程） ----------
// 该包在 require 时就会 app.listen(process.env.PORT)，所以上面先把 PORT 设成 8891。
let qqBooted = false;
try {
  require('@yakult-green-tea/qq-music-api');
  qqBooted = true;
} catch (e) {
  console.error('[qq-boot] 启动内部 QQ 服务失败：' + (e && e.message));
}

// ---------- 基础 ----------
function log(...a) { console.log(new Date().toISOString(), ...a); }

function json(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try { resolve(JSON.parse(text)); } catch (e) { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}

// ---------- 会话 ----------
fs.mkdirSync(DATA, { recursive: true });

function loadSessions() {
  try {
    const j = JSON.parse(fs.readFileSync(SESS_FILE, 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch (e) { return {}; }
}

let sessions = loadSessions();

function saveSessions() {
  const tmp = SESS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(sessions, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, SESS_FILE);
}

function sessionOf(dev) {
  const s = sessions[dev];
  if (!s || !s.token) return null;
  if (Date.now() - (s.at || 0) > SESSION_TTL) { delete sessions[dev]; saveSessions(); return null; }
  return s;
}

function needLogin() {
  const e = new Error('请先登录你自己的 QQ 音乐账号');
  e.needLogin = true;
  return e;
}

// ---------- 任务 ----------
const jobs = new Map();

function jobOf(dev) {
  return jobs.get(dev) || { running: false, msg: '', pct: 0, result: null, error: '', name: '', startedAt: 0 };
}

async function runCheckup(dev, playlist, token) {
  const job = { running: true, msg: '准备中…', pct: 0, result: null, error: '', name: playlist.name, startedAt: Date.now() };
  jobs.set(dev, job);
  const step = (stage, data) => {
    const d = data || {};
    if (d.msg) job.msg = d.msg;
    const base = { read: 8, search: 14, audios: 45, albums: 80, diff: 96 };
    let pct = base[stage] != null ? base[stage] : job.pct;
    const ratio = d.total ? Math.min(1, (d.cur ?? d.acc ?? 0) / d.total) : 0;
    if (stage === 'read') pct = 2 + 6 * ratio;
    else if (stage === 'audios') pct = 16 + 28 * ratio;
    else if (stage === 'albums') pct = 48 + 46 * ratio;
    job.pct = Math.max(job.pct, Math.min(99, Math.round(pct)));
  };
  try {
    const r = await checkup.checkOne({ token, playlist, onProgress: step });
    if (!r.ok) throw new Error(r.reason || '体检失败');
    job.result = r;
    job.pct = 100;
    job.msg = `完成：缺 ${r.missing.studio.length} 首正式作品`;
  } catch (e) {
    if (e.needLogin) { delete sessions[dev]; saveSessions(); }
    job.error = e.message || String(e);
    job.msg = '出错了：' + job.error;
    log('[checkup] ' + dev.slice(0, 8) + ' ' + job.error);
  } finally {
    job.running = false;
    job.finishedAt = Date.now();
  }
}

// ---------- CSV ----------
function csvOf(kind, d) {
  const head = { studio: '歌名,发行时间,时长(秒),专辑', live: '歌名,发行时间,时长(秒),专辑', extra: '歌名,实际歌手,时长(秒)' };
  const rows = [];
  rows.push(head[kind] || head.studio);
  const cell = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  if (kind === 'extra') {
    for (const t of (d.extra || [])) rows.push([cell(t.name), cell(t.singer), cell(t.duration)].join(','));
  } else {
    const list = kind === 'studio' ? d.missing.studio
      : kind === 'liveOwn' ? d.missing.liveOwn
        : kind === 'liveCover' ? d.missing.liveCover
          : d.missing.live;
    for (const t of (list || [])) rows.push([cell(t.name), cell(t.pubDate), cell(t.duration), cell(t.album)].join(','));
  }
  return '\ufeff' + rows.join('\n');
}

// ---------- 静态 ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

function serveIndex(res) {
  const file = path.join(PUB, 'index.html');
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(500); res.end('index.html missing'); return; }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

// ---------- 主服务 ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const dev = (() => {
    const h = String(req.headers['x-mk-device'] || url.searchParams.get('dev') || '').trim();
    return /^[A-Za-z0-9_-]{6,80}$/.test(h) ? h : 'anon';
  })();

  try {
    if (p === '/' || p === '/index.html') return serveIndex(res);

    if (p.startsWith('/assets/')) {
      const f = path.join(PUB, p.slice(1));
      if (!f.startsWith(PUB)) { res.writeHead(403); return res.end(); }
      return fs.readFile(f, (err, buf) => {
        if (err) { res.writeHead(404); return res.end('not found'); }
        res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' });
        res.end(buf);
      });
    }

    if (p === '/api/health') {
      return json(res, 200, { ok: true, alive: true, sessions: Object.keys(sessions).length, jobs: jobs.size });
    }

    // 登录：二维码
    if (p === '/api/login/qr' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const channel = ['qqmusic', 'qq', 'wechat'].includes(body.channel) ? body.channel : 'qqmusic';
      const key = await qq.qrKey(channel);
      const img = await qq.qrImage(key);
      return json(res, 200, { ok: true, key, img, channel, ttl: 180 });
    }

    if (p === '/api/login/qr/status') {
      const key = url.searchParams.get('key') || '';
      if (!key) return json(res, 400, { ok: false, error: '缺少 key' });
      const r = await qq.qrCheck(key);
      if (r.code === 803 && r.token) {
        const token = r.token;
        try { await qq.me(token); } catch (e) {
          return json(res, 502, { ok: false, error: '扫码成功，但读取歌单被拒（' + (e.code || '未知') + '）。请重试，或换个登录通道。' });
        }
        sessions[dev] = { token, at: Date.now(), loginAt: Date.now(), via: 'qr' };
        saveSessions();
        jobs.delete(dev);
        log('[login] ' + dev.slice(0, 8) + ' ok');
        return json(res, 200, { ok: true, status: 4, logged: true });
      }
      const status = r.code === 803 ? 4 : r.code === 802 ? 2 : r.code === 800 ? 0 : 1;
      return json(res, 200, { ok: true, status, raw: r.code });
    }

    if (p === '/api/logout' && req.method === 'POST') {
      const s = sessions[dev];
      if (s) { delete sessions[dev]; saveSessions(); }
      jobs.delete(dev);
      return json(res, 200, { ok: true, logged: false });
    }

    if (p === '/api/me') {
      const s = sessionOf(dev);
      if (!s) return json(res, 401, { ok: false, logged: false, needLogin: true, error: '请先登录你自己的 QQ 音乐账号' });
      return json(res, 200, { ok: true, logged: true, needLogin: false, via: s.via, loginAt: s.loginAt });
    }

    // 需要登录的接口
    const needToken = ['/api/playlists', '/api/checkup', '/api/versions', '/api/add-tracks', '/api/export'];
    let token = null;
    if (needToken.includes(p)) {
      const s = sessionOf(dev);
      if (!s) throw needLogin();
      token = s.token;
    }

    if (p === '/api/playlists') {
      const raw = await qq.playlists(token);
      const lists = raw.map((x, i) => {
        const dirId = Number(x.dirId || x.dirid || 0) || 0;
        const tid = Number(x.tid || x.dissid || dirId || 0) || 0;
        const cnt = Number(x.count || x.songNum || x.songcnt || x.songCount || x.song_cnt || 0) || 0;
        return {
          listid: tid || dirId || i + 1,
          tid,
          dirId,
          name: String(x.dissname || x.name || x.dirName || '未命名歌单'),
          count: cnt,
          type: 0,
          own: !!dirId,
        };
      }).sort((a, b) => (b.count - a.count));
      return json(res, 200, { ok: true, total: lists.length, lists, at: Date.now() });
    }

    if (p === '/api/checkup' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      if (jobOf(dev).running) return json(res, 409, { ok: false, error: '这台设备已有一个任务在跑' });
      const playlist = {
        name: String(body.name || '').trim(),
        listid: Number(body.listid || body.tid || 0) || 0,
        tid: Number(body.tid || body.listid || 0) || 0,
        dirId: Number(body.dirId || 0) || 0,
      };
      if (!playlist.name) return json(res, 400, { ok: false, error: '缺少歌单名' });
      runCheckup(dev, playlist, token);
      return json(res, 200, { ok: true, jobId: Date.now(), name: playlist.name });
    }

    if (p === '/api/job') {
      const j = jobOf(dev);
      return json(res, 200, { ok: true, job: j });
    }

    if (p === '/api/versions' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const name = String(body.name || '').trim();
      const singer = String(body.singer || '').trim();
      const mid = String(body.mid || body.hash || '').trim();
      const all = body.all !== false;
      if (!mid && !name) return json(res, 400, { ok: false, error: '缺少歌名' });
      let list = [];
      if (mid) {
        try { list = await qq.songVersions(token, mid); } catch (e) { list = []; }
      }
      if (!list.length && name) {
        const q = new URLSearchParams({ keyword: name, type: 'song', limit: '20' });
        try {
          const b = await qq.call('/search?' + q.toString(), { token });
          list = (b.items || []).map((s) => ({
            name: s.name || s.title, singer: (s.singer || []).map((x) => x.name).join('、'),
            album: (s.album || {}).name || '', duration: Number(s.interval) || 0,
            hash: s.mid, album_id: (s.album || {}).id || 0, mixsongid: Number(s.id) || 0,
          }));
        } catch (e) { list = []; }
      }
      const own = (x) => !!singer && String(x.singer || '').includes(singer);
      const withFlag = list.map((x) => Object.assign({}, x, { own: own(x) }));
      const out = (all ? withFlag : withFlag.filter((x) => x.own)).sort((a, b) => (b.own ? 1 : 0) - (a.own ? 1 : 0));
      return json(res, 200, { ok: true, all, total: out.length, list: out.slice(0, 40) });
    }

    if (p === '/api/add-tracks' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const tid = Number(body.listid || body.tid || 0) || 0;
      const dirId = Number(body.dirId || 0) || 0;
      const items = Array.isArray(body.items) ? body.items.slice(0, 100) : [];
      const songs = items
        .map((x) => ({ id: Number(x.id || x.songId || x.mixsongid || 0) || 0, type: 0 }))
        .filter((x) => x.id > 0);
      if (!songs.length) return json(res, 400, { ok: false, error: '没有可加入的歌曲' });
      // 「我喜欢」(dirId 201) 等系统歌单只能走红心接口；自建歌单走 playlist/tracks
      if (dirId >= 200) {
        const list = items
          .map((x) => ({
            id: Number(x.id || x.songId || x.mixsongid || 0) || 0,
            mid: String(x.hash || x.mid || ''),
            type: 0,
          }))
          .filter((x) => x.id > 0 && /^[A-Za-z0-9]{1,64}$/.test(x.mid));
        if (!list.length) return json(res, 400, { ok: false, error: '这些歌没有可用的歌曲 id' });
        const r = await qq.likeTracks(token, list);
        return json(res, 200, { ok: true, count: list.length, liked: true, status: (r && r.status) || 0 });
      }
      if (!tid) return json(res, 400, { ok: false, error: '缺少歌单 id' });
      const r = await qq.addTracks(token, tid, songs);
      return json(res, 200, { ok: true, count: songs.length, status: (r && r.status) || 0 });
    }

    if (p === '/api/export' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const kind = ['studio', 'live', 'liveOwn', 'liveCover', 'extra'].includes(body.kind) ? body.kind : 'studio';
      const j = jobOf(dev);
      if (!j.result) return json(res, 400, { ok: false, error: '还没有结果' });
      const csv = csvOf(kind, j.result);
      const buf = Buffer.from(csv, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Length': buf.length,
        'Cache-Control': 'no-store',
      });
      return res.end(buf);
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404');
  } catch (e) {
    if (e && e.needLogin) {
      return json(res, 401, { ok: false, needLogin: true, error: e.message });
    }
    log('[error] ' + p + ' ' + (e && e.message));
    return json(res, 500, { ok: false, error: (e && e.message) || '内部错误' });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  log(`QQ 歌单体检已启动：http://127.0.0.1:${PORT}（内部 QQ 服务 :${QQ_PORT}）`);
});

// 兜底：未捕获异常不要让进程挂掉
process.on('unhandledRejection', (e) => log('[unhandledRejection]', e && e.message));
process.on('uncaughtException', (e) => log('[uncaughtException]', e && e.stack));
