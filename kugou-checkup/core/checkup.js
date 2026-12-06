/**
 * 歌单体检核心逻辑（CLI 和网页共用）
 */
const kg = require('./index');
const artist = require('./artist');

/**
 * @param {object} o
 * @param {object} o.cookie      登录凭证
 * @param {object} o.playlist    歌单 {listid, name, type, count}
 * @param {function} o.onProgress (stage, data) 进度回调
 */
async function checkOne({ cookie, playlist, onProgress }) {
  const step = onProgress || (() => {});

  step('read', { msg: '读取歌单现有歌曲…' });
  const got = await kg.listTracks(cookie, playlist.listid, playlist.type);
  const mine = got.tracks;

  step('search', { msg: `搜索歌手「${playlist.name}」…` });
  const cands = await artist.searchArtist(cookie, playlist.name);
  if (!cands.length) {
    return { ok: false, reason: '搜不到这个歌手', playlist, candidates: [] };
  }
  const pick = cands.find((c) => !/音浪团|Studio|小泷包|粉丝|后援|官方|工作室/i.test(c.name)) || cands[0];

  step('audios', { msg: `拉取 ${pick.name} 的全部单曲…`, page: 0, acc: 0, total: 0 });
  const audios = await artist.artistAudios(cookie, pick.id, {
    onPage: (p, acc, total) => step('audios', { msg: `拉取单曲 第${p}页`, page: p, acc, total }),
  });

  step('albums', { msg: '拉取专辑列表…' });
  const albums = await artist.artistAlbums(cookie, pick.id);

  step('diff', { msg: '对比中…' });

  // 歌单侧：精确 key 用 Set，模糊匹配用数组
  const mineKeySet = new Set();
  const mineList = [];
  for (const t of mine) {
    const nm = t.songName || t.name;
    const k = artist.keyOf(nm);
    if (k && !mineKeySet.has(k)) mineList.push(k);
    if (k) mineKeySet.add(k);
    mineKeySet.add(artist.normName(nm));
  }
  // 先精确，再「包含 + 长度约束」兜底
  const has = (n) => {
    const k = artist.keyOf(n);
    if (mineKeySet.has(k)) return true;
    if (mineList.some((m) => artist.isSameTitle(m, k))) return true;
    return mineList.some((m) => artist.isSameByPinyin(m, k)); // 同音异字兜底
  };

  const seen = new Map();
  const pyIndex = new Map();   // 拼音 → 已收录的 key，用来合并同音异字
  for (const t of audios.tracks) {
    let k = artist.keyOf(t.name);
    if (!k) continue;
    if (!seen.has(k)) {
      const py = artist.pyKey(k);
      if (py && pyIndex.has(py)) k = pyIndex.get(py);   // 追杀邱比特 → 归到追杀丘比特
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
  const liveOwn = [];    // 现场版，但他自己有录音室版 → 原唱现场
  const liveCover = [];  // 现场版，他自己没有录音室版 → 翻唱现场

  // 正式作品集合：用来判断一首现场版是不是「原唱现场」
  const studioKeys = [...seen.entries()].filter(([, v]) => v.kinds.has('studio')).map(([k]) => k);
  const isOwnSong = (k) => studioKeys.includes(k) || studioKeys.some((s) => artist.isSameTitle(s, k));

  // 发行时间：歌曲自带的优先，没有就用所属专辑的日期
  const albumDate = new Map();
  for (const al of albums.albums) {
    if (al.publishDate && al.albumId) albumDate.set(al.albumId, String(al.publishDate).slice(0, 10));
  }
  const dateOf = (t) => {
    const own = t.publishDate ? String(t.publishDate).slice(0, 10) : '';
    return own || albumDate.get(t.albumId) || '';
  };

  // 展示名统一用清洗后的标准名，避免列表里出现「我身骑白马抒情版完整版」这种
  const show = (t) => ({ ...t, name: artist.cleanTitle(t.name) || t.name, pubDate: dateOf(t) });
  for (const [k, v] of seen) {
    if (has(k)) continue;
    if (v.kinds.has('studio')) {
      missingStudio.push(show(v.best));
    } else if (v.kinds.has('live') && !v.kinds.has('junk')) {
      const t = show(v.best);
      if (isOwnSong(k)) { liveOwn.push(t); missingLive.push(t); }
      else { liveCover.push(t); missingLive.push(t); }
    }
  }

  const artistKeyArr = [...seen.keys()];
  const artistKeys = seen;
  const extra = mine.filter((t) => {
    const k = artist.keyOf(t.songName || t.name);
    if (!k) return false;
    if (artistKeys.has(k)) return false;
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
    playlist: { listid: playlist.listid, name: playlist.name, count: mine.length },
    artist: pick,
    candidates: cands,
    api: { audioTotal: audios.total, albumTotal: albums.total },
    unique: {
      all: seen.size,
      studio: [...seen.values()].filter((v) => v.kinds.has('studio')).length,
      live: [...seen.values()].filter((v) => !v.kinds.has('studio') && v.kinds.has('live')).length,
      junkSources: audios.tracks.filter((t) => t.kind === 'junk').length,
    },
    missing: { studio: missingStudio, live: missingLive, liveOwn, liveCover },
    extra: extra.map((t) => ({
      name: t.songName || t.name, singer: t.singer, duration: t.duration,
    })),
  };
}

module.exports = { checkOne };
