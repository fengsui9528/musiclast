'use strict';
/**
 * QQ 音乐版歌单体检核心逻辑（与酷狗版 checkup.js 同构，输出结构一致）
 */
const qq = require('./qq');
const artist = require('./classify');

const sleep = qq.sleep;

/**
 * @param {object} o
 * @param {string} o.token      QQ session token
 * @param {object} o.playlist   {tid, dirId, name}
 * @param {function} o.onProgress
 */
async function checkOne({ token, playlist, onProgress }) {
  const step = onProgress || (() => {});

  step('read', { msg: '读取歌单现有歌曲…' });
  const mine = await qq.playlistTracks(token, playlist, (acc, total) => {
    step('read', { msg: `读取歌单 ${acc}${total ? '/' + total : ''} 首`, acc, total });
  });

  // 歌手名：歌单名能精确搜到歌手就用它；否则用歌单里出现最多的歌手
  const freq = new Map();
  for (const t of mine) {
    for (const s of String(t.singer || '').split(/[、,，/&]/)) {
      const k = s.trim();
      if (k) freq.set(k, (freq.get(k) || 0) + 1);
    }
  }
  const topSingers = [...freq.entries()].sort((a, b) => b[1] - a[1]);
  let singer = null;
  const name = String(playlist.name || '').trim();
  if (name) {
    step('search', { msg: `搜索歌手「${name}」…` });
    const byName = await qq.singerByName(token, name).catch(() => null);
    if (byName && byName.exact) singer = byName;
  }
  if (!singer && topSingers.length) {
    step('search', { msg: `搜索歌手「${topSingers[0][0]}」…` });
    singer = await qq.singerByName(token, topSingers[0][0]).catch(() => null);
  }
  if (!singer) return { ok: false, reason: '搜不到这个歌手', playlist };

  step('audios', { msg: `拉取 ${singer.name} 的全部单曲…`, acc: 0, total: singer.songNum || 0 });
  const songs = await qq.artistSongs(token, singer.mid, (acc, total) => {
    step('audios', { msg: `拉取单曲 ${acc}${total ? '/' + total : ''} 首`, acc, total });
  });

  step('albums', { msg: '拉取专辑列表…' });
  const albums = await qq.artistAlbums(token, singer.mid).catch(() => []);
  const albumTracks = [];
  // 并发 4 路读专辑，避免几百张专辑串行太慢
  let done = 0;
  const queue = albums.filter((al) => al.mid);
  async function worker() {
    while (queue.length) {
      const al = queue.shift();
      try {
        const list = await qq.albumTracks(token, al.mid);
        for (const t of list) albumTracks.push(Object.assign({}, t, { albumName: t.albumName || al.name }));
      } catch (e) { /* 单张专辑失败不影响整体 */ }
      done += 1;
      step('albums', { msg: `读取专辑 ${done}/${albums.length}：${al.name}`, cur: done, total: albums.length });
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);

  step('diff', { msg: '对比中…' });
  await sleep(0);

  // 合并单曲 + 专辑曲目，按歌名 key 去重
  const allWorks = songs.tracks.concat(albumTracks).map((t) => Object.assign({}, t, {
    kind: artist.classify(t.name, t.duration, t.albumName),
  }));

  const mineKeySet = new Set();
  const mineList = [];
  for (const t of mine) {
    const nm = t.name;
    const k = artist.keyOf(nm);
    if (k && !mineKeySet.has(k)) mineList.push(k);
    if (k) mineKeySet.add(k);
    mineKeySet.add(artist.normName(nm));
  }
  const has = (n) => {
    const k = artist.keyOf(n);
    if (mineKeySet.has(k)) return true;
    if (mineList.some((m) => artist.isSameTitle(m, k))) return true;
    return mineList.some((m) => artist.isSameByPinyin(m, k));
  };

  const seen = new Map();
  const pyIndex = new Map();
  for (const t of allWorks) {
    let k = artist.keyOf(t.name);
    if (!k) continue;
    if (!seen.has(k)) {
      const py = artist.pyKey(k);
      if (py && pyIndex.has(py)) k = pyIndex.get(py);
      else if (py) pyIndex.set(py, k);
    }
    const cur = seen.get(k);
    if (!cur) seen.set(k, { best: t, kinds: new Set([t.kind]) });
    else {
      cur.kinds.add(t.kind);
      if (t.kind === 'studio' && cur.best.kind !== 'studio') cur.best = t;
    }
  }

  const missingStudio = [];
  const missingLive = [];
  const liveOwn = [];
  const liveCover = [];

  const studioKeys = [...seen.entries()].filter(([, v]) => v.kinds.has('studio')).map(([k]) => k);
  const isOwnSong = (k) => studioKeys.includes(k) || studioKeys.some((s) => artist.isSameTitle(s, k));

  const albumDate = new Map();
  for (const al of albums) {
    if (al.publishDate && al.id) albumDate.set(al.id, String(al.publishDate).slice(0, 10));
  }
  const dateOf = (t) => {
    const own = t.publishDate ? String(t.publishDate).slice(0, 10) : '';
    return own || albumDate.get(t.albumId) || '';
  };

  const show = (t) => ({
    name: artist.cleanTitle(t.name) || t.name,
    rawName: t.rawName || t.name,
    singer: t.singer,
    duration: t.duration,
    hash: t.hash,
    mid: t.mid || t.hash,
    songId: t.songId || 0,
    albumId: t.albumId || 0,
    album: t.albumName || '',
    pubDate: dateOf(t),
  });

  for (const [k, v] of seen) {
    if (has(k)) continue;
    if (v.kinds.has('studio')) missingStudio.push(show(v.best));
    else if (v.kinds.has('live') && !v.kinds.has('junk')) {
      const t = show(v.best);
      if (isOwnSong(k)) { liveOwn.push(t); missingLive.push(t); }
      else { liveCover.push(t); missingLive.push(t); }
    }
  }

  const artistKeyArr = [...seen.keys()];
  const extra = mine.filter((t) => {
    const k = artist.keyOf(t.name);
    if (!k) return false;
    if (seen.has(k)) return false;
    if (artistKeyArr.some((a) => artist.isSameTitle(a, k))) return false;
    return !artistKeyArr.some((a) => artist.isSameByPinyin(a, k));
  });

  const byName = (a, b) => a.name.localeCompare(b.name, 'zh');
  missingStudio.sort(byName);
  missingLive.sort(byName);
  liveOwn.sort(byName);
  liveCover.sort(byName);

  return {
    ok: true,
    playlist: { listid: playlist.listid, tid: playlist.tid || playlist.listid, dirId: playlist.dirId || 0, name: playlist.name, count: mine.length },
    artist: { name: singer.name, mid: singer.mid, songCount: singer.songNum, albumCount: singer.albumNum },
    api: { audioTotal: songs.total, albumTotal: albums.length },
    unique: {
      all: seen.size,
      studio: [...seen.values()].filter((v) => v.kinds.has('studio')).length,
      live: [...seen.values()].filter((v) => !v.kinds.has('studio') && v.kinds.has('live')).length,
      junkSources: allWorks.filter((t) => t.kind === 'junk').length,
    },
    missing: { studio: missingStudio, live: missingLive, liveOwn, liveCover },
    extra: extra.map((t) => ({
      name: t.name, singer: t.singer, duration: t.duration,
      mid: t.mid, songId: t.songId,
    })),
  };
}

module.exports = { checkOne };
