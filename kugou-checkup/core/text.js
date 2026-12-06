// 歌名/歌手文本处理：排序、分组、本命判定都靠这里

const EXT_RE = /\.(mp3|flac|wav|ogg|m4a|aac|ape|wma|kgm|kgg|vpr)$/i;

function getSingerStr(f) {
  if (Array.isArray(f.singerinfo)) {
    return f.singerinfo.map((s) => (s && (s.name || s.singer_name)) || '').filter(Boolean).join('、');
  }
  return f.singer || f.author_name || f.singername || '';
}

// 从「歌手 - 歌名.mp3」里剥出歌名
function parseSongName(displayName, singerStr) {
  const original = String(displayName || '').trim();
  const hadExt = EXT_RE.test(original);   // 带扩展名 = 来自上传的文件名，歌手前缀可信
  let name = original.replace(EXT_RE, '');

  if (singerStr) {
    const p1 = singerStr + ' - ';
    if (name.startsWith(p1)) name = name.slice(p1.length).trim();
    else {
      const p2 = singerStr + '-';
      if (name.startsWith(p2)) name = name.slice(p2.length).trim();
    }
  }

  // 歌手字段为空时，文件名里照样有「某某 - 歌名」，不剥掉就跟别的版本对不上
  // （2026-11-21：s.h.e - 酸甜 (短信声) 的歌手字段是空的，导致同名匹配不到）
  if (!singerStr && hadExt) {
    const m = name.match(/^(.{1,40}?)\s+-\s+(.+)$/);
    if (m && m[2].trim()) name = m[2].trim();
  }

  return name;
}

// 反复去掉成对括号内容（版本后缀、feat. 等）
function stripParen(name) {
  let s = String(name || '');
  let prev = null;
  while (prev !== s) {
    prev = s;
    s = s.replace(/（[^（）]*）/g, '').replace(/\([^()]*\)/g, '').replace(/【[^【】]*】/g, '');
  }
  s = s.replace(/(?:feat\.|ft\.|featuring).*$/i, '')
       .replace(/\s+(?:feat|ft)(?![A-Za-z]).*$/i, '');
  return s.trim();
}

function classifySong(stripped) {
  const hasCJK = /[\u4e00-\u9fff]/.test(stripped);
  const hasLatin = /[A-Za-z\u0400-\u04FF]/.test(stripped);
  if (hasCJK && !hasLatin) return 'cn';
  if (hasCJK && hasLatin) return 'mixed';
  return 'en';
}

function countCJKLen(stripped) {
  return Array.from(stripped.replace(/\s+/g, '')).length;
}

function countMixedLen(stripped) {
  const cjk = (stripped.match(/[\u4e00-\u9fff]/g) || []).length;
  const words = (stripped.match(/[A-Za-z]+/g) || []).length;
  const nums = (stripped.match(/\d+/g) || []).length;
  return cjk + words + nums;
}

function songLength(t) {
  const s = t._stripped;
  const type = classifySong(s);
  if (type === 'cn') return countCJKLen(s);
  if (type === 'mixed') return countMixedLen(s);
  return 999;
}

// 归一化：全角转半角、去符号空格、小写
function normalize(s) {
  return String(s || '')
    .replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[\s\-—–—·.。,，!！?？~～:：;；'"“”‘’()（）\[\]【】#\/、&和+_|]/g, '')
    .toLowerCase();
}

// 分组用的 key：去掉版本括号、feat、空格、符号
function groupKey(songName) {
  const stripped = stripParen(songName);
  const k = normalize(stripped);
  return k || normalize(songName);
}

// 歌单名 -> 期望的歌手名（去掉「歌单」「的歌单」等尾巴）
function artistFromPlaylistName(name) {
  return String(name || '')
    .trim()
    .replace(/[（(【\[]\s*歌单\s*[）)】\]]$/g, '')
    .replace(/的?歌单$/g, '')
    .replace(/的?歌曲$/g, '')
    .trim();
}

module.exports = {
  EXT_RE, getSingerStr, parseSongName, stripParen, classifySong,
  countCJKLen, countMixedLen, songLength, normalize, groupKey, artistFromPlaylistName,
};
