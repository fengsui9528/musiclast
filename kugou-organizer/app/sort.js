// 排序规则（沿用站长口径：野歌在上、本命在下，英文垫底，短的在前）
const T = require('../core/text');

// 自适应判断这个歌单是不是「歌手歌单」
// 旧版只按名字猜，结果「A」「DJ」「经典」这种歌单把一堆歌手当成本命 → 排序全乱。
// 现在只有当歌单名确实出现在 ≥30% 歌曲的歌手名里，才启用本命分层。
function detectOwn(tracks, listName) {
  const expRaw = T.artistFromPlaylistName(listName);
  const exp = T.normalize(expRaw);
  const off = { enabled: false, exp: '', ratio: 0, expRaw, hits: 0, leadHits: 0 };

  // 歌单名太短或纯数字，不可能是歌手名
  if (exp.length < 2) return off;
  if (/^\d+$/.test(exp)) return off;

  let hits = 0;      // 歌手里出现这个名字的歌
  let leadHits = 0;  // 而且这个名字是"主唱"（歌手栏第一个）的歌

  for (const t of tracks) {
    const raw = String(t.singer || '');
    if (!raw) continue;
    const ns = T.normalize(raw);
    if (!ns) continue;
    if (!(ns.includes(exp) || (ns.length >= 2 && exp.includes(ns)))) continue;
    hits++;
    // 主唱判定：歌手栏按顿号逗号斜杠切开，第一个名字就是主唱
    const lead = raw.split(/[、,，&/]+/)[0].trim();
    const nl = T.normalize(lead);
    if (nl && (nl.includes(exp) || (nl.length >= 2 && exp.includes(nl)))) leadHits++;
  }

  const ratio = hits / Math.max(1, tracks.length);

  // 判定口径（2026-11-21 第二次修）：
  // 不看占比，也不看"命中几个歌手"（合唱会让歌手串变得五花八门，容祖儿歌单就被这条误杀过）。
  // 只看：命中至少 2 首，且其中一半以上是这个人主唱的。
  const enabled = hits >= 1 && leadHits >= 1 && leadHits >= hits * 0.5;

  return { enabled, exp: enabled ? exp : '', ratio, expRaw, hits, leadHits };
}

function isOwn(singer, exp) {
  if (!exp) return false;
  const s = T.normalize(singer);
  if (!s) return false;
  return s.includes(exp) || (s.length >= 2 && exp.includes(s));
}

function decorate(tracks, listName) {
  const det = detectOwn(tracks, listName);
  const arr = tracks.map((t, i) => {
    const stripped = T.stripParen(t.songName || t.name || '');
    return {
      ...t,
      _stripped: stripped,
      _type: T.classifySong(stripped),
      _len: T.songLength({ _stripped: stripped }),
      _own: det.enabled ? isOwn(t.singer, det.exp) : false,
      _i: i,
    };
  });
  return { arr, det };
}

function compare(a, b) {
  // 本命在后：野歌(0) - 本命(1) = -1，负数排前面 ⇒ 野歌在前
  const k1 = (a._own ? 1 : 0) - (b._own ? 1 : 0);
  if (k1) return k1;
  const k2 = (a._type === 'en' ? 1 : 0) - (b._type === 'en' ? 1 : 0);
  if (k2) return k2;
  if (a._len !== b._len) return a._len - b._len;
  const c = a._stripped.localeCompare(b._stripped, 'zh-CN');
  if (c) return c;
  return a._i - b._i;
}

// 返回排好序的歌曲数组（带 _own/_len 等标记，方便页面预览）
function sortSongs(tracks, listName) {
  const { arr, det } = decorate(tracks, listName);
  arr.sort(compare);
  arr.ownInfo = det;
  return arr;
}

// 预览：返回排序前后的对照信息
function preview(tracks, listName) {
  const sorted = sortSongs(tracks, listName);
  return {
    det: sorted.ownInfo,
    total: sorted.length,
    ownCount: sorted.filter((t) => t._own).length,
    tracks: sorted.map((t) => ({
      fileid: t.fileid, hash: t.hash, name: t.name, songName: t.songName,
      singer: t.singer, duration: t.duration, own: !!t._own, len: t._len,
      type: t._type, stripped: t._stripped,
    })),
  };
}

module.exports = { sortSongs, preview, detectOwn };
