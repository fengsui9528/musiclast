'use strict';
/**
 * 内部 QQ 音乐服务客户端。
 * QQ 官方接口封装跑在同进程的 Koa 服务上（默认 127.0.0.1:8891），
 * 这里只负责 HTTP 调用、超时、重试和统一错误。
 */
const http = require('http');

const BASE = process.env.QQ_API_BASE || 'http://127.0.0.1:8891';
const GAP = Number(process.env.QQ_GAP || 260);

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

let _last = 0;
async function throttle() {
  const now = Date.now();
  const wait = Math.max(0, _last + GAP - now);
  _last = now + wait;
  if (wait) await sleep(wait);
}

class QqError extends Error {
  constructor(msg, body, code) {
    super(msg);
    this.name = 'QqError';
    this.body = body;
    this.code = code || 0;
  }
}

function raw(path, { method = 'GET', token, body, timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(BASE + path);
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = { accept: 'application/json' };
    if (data) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = data.length;
    }
    if (token) headers['x-qq-session'] = token;
    const req = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname + u.search,
      method, headers, timeout,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch (e) { json = null; }
        resolve({ status: res.statusCode, body: json, text });
      });
    });
    req.on('timeout', () => { req.destroy(new Error('请求超时')); });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

/** 调一次内部接口；HTTP 非 2xx 或 code 非 200 时抛 QqError */
async function call(path, opts = {}) {
  await throttle();
  let r;
  try {
    r = await raw(path, opts);
  } catch (e) {
    throw new QqError('QQ 接口连接失败：' + e.message, null, 0);
  }
  const b = r.body;
  if (r.status >= 400 && r.status !== 401) {
    const msg = (b && (b.message || b.errorKey)) || ('HTTP ' + r.status);
    throw new QqError('QQ 接口报错：' + msg, b, b && b.code);
  }
  if (b && typeof b.code === 'number' && b.code !== 200 && b.code !== 803 && b.code !== 801 && b.code !== 802) {
    throw new QqError('QQ 接口报错：' + (b.message || b.errorKey || ('code ' + b.code)), b, b.code);
  }
  return b;
}

function needLogin() {
  const e = new QqError('需要登录', null, 401);
  e.needLogin = true;
  return e;
}

// ---------- 登录 ----------
async function qrKey(channel = 'qqmusic') {
  const b = await call('/login/qr/key?channel=' + encodeURIComponent(channel));
  const unikey = b && b.data && b.data.unikey;
  if (!unikey) throw new QqError('拿不到二维码 key', b);
  return unikey;
}

async function qrImage(key) {
  const b = await call('/login/qr/create?key=' + encodeURIComponent(key));
  const img = b && b.data && b.data.qrimg;
  if (!img) throw new QqError('二维码图片生成失败', b);
  return img;
}

async function qrCheck(key) {
  const b = await call('/login/qr/check?key=' + encodeURIComponent(key));
  const code = Number(b && b.code) || 0;
  const out = { code, message: (b && b.message) || '' };
  if (code === 803 && b && b.cookie) {
    const m = /qqmusic_session=([^;]+)/.exec(String(b.cookie));
    if (m) out.token = m[1];
  }
  return out;
}

// ---------- 个人数据 ----------
function mapPlaylist(it) {
  const tid = Number(it.tid || it.dissid || it.dirId || 0);
  const dirId = Number(it.dirId || 0);
  return {
    name: String(it.dirName || it.name || it.dissname || it.title || '').trim(),
    listid: tid || dirId,
    tid: tid || dirId,
    dirId,
    dirType: Number(it.dirType || 0),
    count: Number(it.songNum ?? it.songnum ?? it.song_count ?? it.songCnt ?? 0) || 0,
  };
}

async function playlists(token) {
  const out = [];
  let offset;
  for (let i = 0; i < 20; i++) {
    const q = offset ? '?favoriteOffset=' + offset : '';
    const b = await call('/user/playlist' + q, { token });
    const arr = (b && b.playlist) || [];
    for (const it of arr) {
      const p = mapPlaylist(it);
      if (p.name) out.push(p);
    }
    if (!b || !b.more || !b.nextFavoriteOffset) break;
    offset = b.nextFavoriteOffset;
  }
  return out;
}

function mapTrack(s) {
  const singers = Array.isArray(s.singer) ? s.singer.map((x) => x && x.name).filter(Boolean) : [];
  const album = s.album || {};
  const name = String(s.songname || s.name || s.title || '').trim();
  return {
    name,
    singer: singers.join('、') || String(s.singername || ''),
    duration: Number(s.interval || s.duration || 0) || 0,
    mid: String(s.songmid || s.mid || s.strMediaMid || ''),
    hash: String(s.songmid || s.mid || s.strMediaMid || ''),
    songId: Number(s.songid || s.id || 0) || 0,
    albumId: Number(album.id || s.albumid || 0) || 0,
    albumName: String(album.name || s.albumname || ''),
    publishDate: String(album.time_public || s.time_public || ''),
    pay: !!s.pay,
  };
}

async function playlistTracks(token, p, onPage) {
  const out = [];
  let offset = 0;
  for (let i = 0; i < 60; i++) {
    const qs = new URLSearchParams({ limit: '100', offset: String(offset) });
    if (p.tid) qs.set('tid', String(p.tid));
    if (p.dirId) qs.set('dirid', String(p.dirId));
    const b = await call('/user/playlist-detail?' + qs.toString(), { token });
    const arr = (b && b.songs) || [];
    for (const s of arr) {
      const t = mapTrack(s);
      if (t.name) out.push(t);
    }
    if (onPage) onPage(out.length, Number(b && b.total) || 0);
    if (!b || !b.more || arr.length === 0) break;
    offset += arr.length;
  }
  return out;
}

async function singerByName(token, name) {
  const q = new URLSearchParams({ keyword: name, type: 'singer', limit: '10' });
  const b = await call('/search?' + q.toString(), { token });
  const items = (b && b.items) || [];
  const norm = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();
  const wanted = norm(name);
  let pick = items.find((x) => norm(x.singerName) === wanted);
  let exact = !!pick;
  if (!pick) pick = items.find((x) => norm(x.singerName).includes(wanted) || wanted.includes(norm(x.singerName)));
  if (!pick) pick = items[0];
  if (!pick || !pick.singerMID) return null;
  return {
    mid: pick.singerMID,
    id: Number(pick.singerID) || 0,
    name: pick.singerName || name,
    songNum: Number(pick.songNum) || 0,
    albumNum: Number(pick.albumNum) || 0,
    exact,
  };
}

function mapWork(s) {
  const t = mapTrack(s);
  return {
    name: t.name,
    rawName: String(s.name || s.title || s.songname || t.name),
    singer: t.singer,
    duration: t.duration,
    hash: t.mid,
    mid: t.mid,
    songId: t.songId,
    albumId: t.albumId,
    albumName: t.albumName,
    publishDate: t.publishDate,
  };
}

async function artistSongs(token, singerMID, onPage) {
  const out = [];
  let total = 0;
  const size = 100;
  for (let page = 1; page <= 60; page++) {
    const q = new URLSearchParams({ singermid: singerMID, limit: String(size), page: String(page) });
    const b = await call('/getSingerHotsong?' + q.toString(), { token });
    const d = (b && b.response && b.response.singer && b.response.singer.data) || {};
    const arr = d.songlist || [];
    total = Number(d.total_song) || total;
    for (const s of arr) {
      const w = mapWork(s);
      if (w.name) out.push(w);
    }
    if (onPage) onPage(out.length, total);
    if (arr.length < size) break;
    if (total && out.length >= total) break;
  }
  return { total, tracks: out };
}

async function artistAlbums(token, singerMID) {
  const out = [];
  const seen = new Set();
  const size = 50;
  // 注意：这个接口的 page 参数其实是「起始偏移(begin)」，不是页码
  for (let begin = 0; begin < 2000; begin += size) {
    const q = new URLSearchParams({ singermid: singerMID, limit: String(size), page: String(begin) });
    const b = await call('/getSingerAlbum?' + q.toString(), { token });
    const d = (b && b.response && b.response.singer && b.response.singer.data) || {};
    const arr = (d.albumList || []).filter(Boolean);
    for (const a of arr) {
      const mid = String(a.albumMid || '');
      if (!mid || seen.has(mid)) continue;
      seen.add(mid);
      out.push({
        mid,
        id: Number(a.albumID) || 0,
        name: a.albumName || '',
        publishDate: a.publishDate || '',
        songCount: Number(a.totalNum) || 0,
      });
    }
    if (arr.length < size) break;
  }
  return out;
}

async function albumTracks(token, albumMid) {
  const b = await call('/getAlbumInfo?albummid=' + encodeURIComponent(albumMid), { token });
  const d = (b && b.response && b.response.data) || {};
  const list = d.list || [];
  return list.map((s) => {
    const t = mapTrack(s);
    return {
      name: t.name,
      rawName: String(s.name || s.title || s.songname || t.name),
      singer: t.singer,
      duration: t.duration,
      hash: t.mid,
      mid: t.mid,
      songId: t.songId,
      albumId: t.albumId || Number(d.id) || 0,
      albumName: t.albumName || d.name || '',
      publishDate: t.publishDate || d.aDate || '',
    };
  }).filter((x) => x.name);
}

async function songVersions(token, mid) {
  const b = await call('/song/versions?mid=' + encodeURIComponent(mid), { token });
  const songs = (b && b.songs) || [];
  return songs.map((s) => {
    const t = mapTrack(s);
    return {
      name: t.name,
      singer: t.singer,
      album: t.albumName,
      duration: t.duration,
      hash: t.mid,
      album_id: t.albumId,
      mixsongid: t.songId,
      albumId: t.albumId,
    };
  }).filter((x) => x.name && x.hash);
}

async function addTracks(token, tid, songs) {
  // songs: [{id: 数字歌曲id, type: 0}]
  const b = await call('/user/playlist/tracks', {
    method: 'POST', token, body: { tid: Number(tid), op: 'add', songs },
  });
  return b;
}

async function likeTracks(token, songs) {
  // songs: [{id: 数字歌曲id, mid: 歌曲mid, type: 0}]
  const b = await call('/user/song/like/batch', {
    method: 'POST', token, body: { songs, liked: true },
  });
  return b;
}

async function me(token) {
  const b = await call('/user/playlist', { token });
  return b;
}

module.exports = {
  QqError, needLogin, sleep,
  qrKey, qrImage, qrCheck,
  playlists, playlistTracks,
  singerByName, artistSongs, artistAlbums, albumTracks,
  songVersions, addTracks, likeTracks, me,
};
