/**
 * 歌手作品库：按歌手名找 id，拉取「单曲」全量和「专辑」全量。
 * 数据口径对齐酷狗歌手页——单曲数 / 专辑数就是页面上显示的两个数字。
 */
const path = require('path');
const kg = require('./index');

// 酷狗上有繁体歌名，歌单里是简体，不统一永远匹配不上（《懼高症》vs《惧高症》）
let _t2s = null;
function toCN(str) {
  const v = String(str || '');
  if (!/[一-龥]/.test(v)) return v;
  try {
    if (!_t2s) _t2s = require('opencc-js').Converter({ from: 'tw', to: 'cn' });
    return _t2s(v);
  } catch (e) {
    return v; // 没装 opencc 也不至于崩
  }
}
const { getSingerStr, parseSongName } = require('./text');

function mod(name) {
  return require(path.join(__dirname, 'module', name + '.js'));
}

// ---------- 非歌曲内容过滤 ----------
// 酷狗把综艺、采访、花絮音频也归进「单曲」，必须剔掉，否则会往歌单里塞废话
const JUNK_PATTERNS = [
  /专访|采访|花絮|预告|感言|聊天|畅聊|解惑|做客|谈心|对谈/,
  /电台|广播|直播|口白|彩排|彩排版/,
  /MV版|视频|短视频|宣传片/,
  /串烧|串燒|\+.*\+/,
  /^\s*第\d+期|^\s*《.*》.*[专访花絮]/,
  /获奖|颁奖|红毯|后台|花式|挑战|游戏|互动/,
  /Remix|remix|RMX|混音|女版|男版|片段|铃声|伴奏|纯音乐|DJ版/,
  /新歌推荐|qq\d{5,}|微信|下载|试听/,
  /听过《|人就变|原来.{0,6}就|没想到|一开口就|这才是|听完|上头|泪目/,
  /自曝|自称|坦言|直言|爆料|回应|透露|笑称|逗笑|爆笑|全场|怒怼|开怼|揭秘/,
  /好听|太赞|神曲|舞曲|抖音版|必听|循环|单曲循环|版本合集/,
  // 粉丝上传的翻唱：歌名形如「#翻唱 xxx」「xx 翻唱」「xx(翻唱版)」，不是本人作品
  /[#＃]\s*翻唱/,
  /^[#＃]/,
  /(?:^|[\s\-—（(【\[])翻唱(?:版)?(?:[\s)）】\]]|$)/,
  // 彩铃 / 铃声 / 粉丝 cover / 艺人 vlog 花絮：都不是正式作品
  /手机铃|铃声|铃音|彩铃|彩鈴|来电铃/,
  /(?:^|[\s\-_（(])cover(?:[\s\-_）)]|$)/i,
  /cover$/i,
  // 结尾掛「dj / DJ版」的基本是 DJ 串烧或改版，不是正式作品（但 DJ Got Us Fallin' 这种正经歌名不算）
  /(?:^|[\s\-_])dj(?:\s*版)?\s*\d*$/i,
  // 名字以 DJ 开头的（DJ Part / DJ 串烧）都不是正式作品
  /^\s*dj\b.{0,8}$/i,
  /周记|第[一二三四五六七八九十百0-9]+集/,
];
const JUNK_MAX_SEC = 3600;   // 超过 1 小时的基本是合辑/节目，不是单曲
const MIN_SEC = 40;          // 太短的是片段

// 现场版识别（不要放裸「站」字：「车站」这种正经歌名会被误判成现场）
const LIVE_PATTERN = /演唱会|巡回|巡演|音乐节|现场|Live|live|LIVE|弹唱|清唱|跨年|春晚|晚会/;

/**
 * 判断一条音源是什么
 * @returns {'studio'|'live'|'junk'} studio=正式作品 live=现场版 junk=非歌曲
 */
function classify(name, durSec, album) {
  const n = toCN(String(name || ''));
  const d = Number(durSec) || 0;
  // 颁奖典礼 / 盛典的串烧合辑
  if (album && /颁奖|典礼|盛典|红毯|颁奖礼/.test(String(album)) && d > 300) return 'junk';
  if (d > JUNK_MAX_SEC) return 'junk';
  if (d > 0 && d < MIN_SEC) return 'junk';
  // 歌名里带逗号/句号且很长，基本是短视频/综艺标题
  if (/[，。！？]/.test(n) && n.length > 12) return 'junk';
  // 连清洗后的名字也要过一遍：「dj (大城小爱久嗨)」这类括号里是描述，洗掉才露出真面目
  const cn = cleanTitle(n);
  for (const p of JUNK_PATTERNS) if (p.test(n) || (cn && p.test(cn))) return 'junk';
  if (LIVE_PATTERN.test(n)) return 'live';
  return 'studio';
}

// 歌名归一化：去括号、去 feat.、去标点空格
function normName(s) {
  return String(s || '')
    .replace(/^歌曲[：:]\s*/, '')
    .replace(/[（(【\[].*?[）)】\]]/g, '')
    .replace(/(?:\bfeat|\bft)\.?\s*.*$/i, '')
    .replace(/[\s·、,，。！!？?'"“”‘’\-—_/\\|:：;；~～]/g, '')
    .toLowerCase();
}

// 尾部版本修饰词，循环剥离（「我身骑白马抒情版完整版」→「我身骑白马」）
const TAIL_WORDS = /(抒情版|完整版|现场版|演唱会版|录音室版|伴奏版|珍藏版|典藏版|重制版|改编版|翻唱版|原唱版|新版|原版|加速版|降调版|升调版|抖音版|完整|抒情|现场|男声|女声|伴奏|纯音乐|翻唱|重制|新版|原版|男|女|版)$/;

/**
 * 歌名清洗：这是整个匹配的地基，宁可多剥一层，不能留下版本尾巴
 * 处理顺序：前缀 → 括号 → feat. → 空格后的英文段 → 尾部版本词 → 取中文主体
 */
function cleanTitle(s) {
  let t = toCN(s)
    .replace(/^歌曲[：:]\s*/, '')
    .replace(/[（(【\[].*?[）)】\]]/g, '')        // 括号内容
    .replace(/(?:feat|ft)\.?\s*.*$/i, '')
    .trim();

  // 「汪苏泷、王者荣耀 - 碎月」→「碎月」
  // 但「初恋日记 - sile」「活埋 - Demo版」「爱我别走 - 改编版」切了反而毁掉歌名，要回退
  const prefixed = t.replace(/^[^\-]{1,24}\s+-\s+/, '');
  const hadCjk = /[一-龥]/.test(t);
  const prefCjk = cjkOnly(prefixed);
  const prefIsVersion = TAIL_WORDS.test(prefixed) || /^(改编|翻唱|原唱|伴奏|纯音乐|现场|demo|live)/i.test(prefixed);
  if (!hadCjk) t = prefixed;
  else if (prefCjk.length >= 2 && !prefIsVersion) t = prefixed;

  // 含中文时，按空格切段，取第一段含中文的（干掉「一样的月光 MV真LIVE」）
  // 两条限制：①「A.I. 爱」「杜 U ♥ Me」这种英文/单字中文打头的不能切；
  //          ②后面几段是纯中文的（「点燃激情 传递梦想」）也不能切，那是完整歌名
  if (/^[^A-Za-z]*[\u4e00-\u9fa5]/.test(t)) {
    const segs = t.split(/\s+/);
    const cjkLen = (s) => (s.match(/[\u4e00-\u9fa5]/g) || []).length;
    if (segs.length > 1) {
      const head = segs[0];
      const restHasLatin = /[A-Za-z]/.test(segs.slice(1).join(' '));
      if (/[\u4e00-\u9fa5]/.test(head)) {
        if (cjkLen(head) >= 2 && restHasLatin) t = head;
      } else {
        const seg = segs.find((x) => /[\u4e00-\u9fa5]/.test(x));
        if (seg && cjkLen(seg) >= 2) t = seg;
      }
    }
  }

  // 反复剥尾部版本词
  for (let i = 0; i < 6; i++) {
    const before = t;
    t = t.replace(TAIL_WORDS, '').trim();
    if (t === before) break;
  }

  // 去尾部残留的英文/符号（「碎月 -…」「一样的月光！」）
  t = t.replace(/[\s\-—·、,，。！!？?]+$/, '').trim();

  // 日文歌名（含假名）必须保留假名，否则「愛の奇蹟」会被「只留中文主体」削成「愛」
  if (/[\u3040-\u30ff]/.test(t)) return t || String(s || '').trim();

  return t || String(s || '').trim();
}

// 拼音缓存：同名异字（追杀丘比特 / 追杀邱比特）靠拼音合并
const _pyCache = new Map();
let _py = null;
function pyKey(s) {
  const t = cleanTitle(s);
  if (!t) return '';
  if (_pyCache.has(t)) return _pyCache.get(t);
  let v = '';
  try {
    if (!_py) _py = require('pinyin-pro').pinyin;
    v = _py(t, { toneType: 'none', type: 'array' }).join('');
  } catch (e) {
    v = '';
  }
  _pyCache.set(t, v);
  return v;
}

/**
 * 同音异字判断：字数相同 + 拼音完全一致
 * 例：「追杀丘比特」/「追杀邱比特」→ 同一首
 */
function isSameByPinyin(a, b) {
  if (!a || !b) return false;
  const ca = cjkOnly(a), cb = cjkOnly(b);
  if (!ca || !cb) return false;
  if (ca.length !== cb.length || ca.length < 3) return false;
  const pa = pyKey(ca), pb = pyKey(cb);
  return !!pa && pa === pb;
}

// 取纯中文部分（兼容旧调用）
function cjkOnly(s) {
  return (String(s || '').match(/[\u4e00-\u9fa5]+/g) || []).join('');
}

/**
 * 去重 / 比对用的 key：清洗后的歌名主体
 * 「我身骑白马抒情版完整版」「我身骑白马 (Live)」「汪苏泷 - 我身骑白马」→ 都是「我身骑白马」
 */
function keyOf(s) {
  const t = cleanTitle(s);
  // 含假名的日文歌名不能剥假名：否则「愛の奇蹟」「愛にゆこう」都会塌成 key「爱」互相吞掉
  // 含拉丁字母的（「A.I. 爱」「Dream Again」）也要用完整名字，否则 cjkOnly 会把「A.I. 爱」压成「爱」
  const k = /[\u3040-\u30ff]/.test(t) || /[A-Za-z]/.test(t) ? normName(t) : (cjkOnly(t) || normName(t));
  // 兜底：纯符号/英文的脏名字（「#」「…」）别都塌成空 key，否则会互相吞掉
  return k || normName(String(s || '')) || String(s || '').trim().toLowerCase();
}

/**
 * 判断两个（已清洗的）歌名是不是同一首
 * 精确相等，或者一方完整包含另一方且长度差不大（兜住「身骑白马」这种剥不干净的残留）
 */
function isSameTitle(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const s = a.length <= b.length ? a : b;
  const l = a.length <= b.length ? b : a;
  if (s.length < 3) return false;       // 太短的（「爱」「月」）不参与包含匹配，容易误伤
  if (l.length - s.length > 6) return false;
  return l.includes(s);
}

// ---------- 接口封装 ----------
async function searchArtist(cookie, name) {
  const r = await kg.call('搜索歌手', mod('search_author'), {
    cookie, keyword: name, page: 1, pagesize: 10,
  });
  const list = (r && r.body && r.body.data && (r.body.data.lists || r.body.data.info)) || [];
  return list.map((x) => ({
    id: Number(x.AuthorId || x.author_id) || 0,
    name: x.AuthorName || x.author_name || '',
    fans: Number(x.FansCount || x.fans_count) || 0,
    songCount: Number(x.SongCount || x.song_count) || 0,
  })).filter((x) => x.id);
}

async function artistAudios(cookie, id, opts = {}) {
  const all = [];
  let total = 0;
  const size = opts.pagesize || 100;
  const maxPage = opts.maxPage || 40;
  for (let page = 1; page <= maxPage; page++) {
    const r = await kg.call('拉歌手单曲', mod('artist_audios'), {
      cookie, id, page, pagesize: size, sort: opts.sort,
    });
    const b = (r && r.body) || {};
    if (b.error_code) throw new kg.KgError('歌手单曲接口错误 error_code=' + b.error_code, b);
    const arr = b.data || [];
    total = Number(b.total) || total;
    for (const x of arr) {
      const name = x.audio_name || '';
      const dur = Math.round((Number(x.timelength) || 0) / 1000);
      all.push({
        name: parseSongName(name, x.author_name || '') || name,
        rawName: name,
        singer: x.author_name || '',
        duration: dur,
        hash: String(x.hash || '').toUpperCase(),
        audioId: Number(x.audio_id) || 0,
        albumId: Number(x.album_id) || 0,
        albumName: x.album_name || '',
        publishDate: x.publish_date || '',
        kind: classify(name, dur, x.album_name),
      });
    }
    if (opts.onPage) opts.onPage(page, all.length, total);
    if (arr.length < size) break;
    if (total && all.length >= total) break;
  }
  return { total, tracks: all };
}

async function artistAlbums(cookie, id, opts = {}) {
  const all = [];
  let total = 0;
  const size = opts.pagesize || 100;
  for (let page = 1; page <= 20; page++) {
    const r = await kg.call('拉歌手专辑', mod('artist_albums'), {
      cookie, id, page, pagesize: size, sort: opts.sort,
    });
    const b = (r && r.body) || {};
    const arr = b.data || [];
    total = Number(b.total) || total;
    for (const a of arr) {
      all.push({
        albumId: Number(a.album_id || a.albumid) || 0,
        name: a.album_name || a.albumname || '',
        songCount: Number(a.songcount || a.song_count) || 0,
        publishDate: a.publish_date || '',
      });
    }
    if (arr.length < size) break;
    if (total && all.length >= total) break;
  }
  return { total, albums: all };
}

module.exports = {
  searchArtist, artistAudios, artistAlbums,
  classify, normName, cjkOnly, keyOf, cleanTitle, isSameTitle, isSameByPinyin, pyKey,
};
