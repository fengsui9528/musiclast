'use strict';
/**
 * 歌名/版本分类规则（与酷狗版 core/artist.js 同一套规则，去掉平台依赖）
 * studio = 正式作品 / live = 现场版 / junk = 非歌曲内容（综艺、采访、串烧…）
 */

let _t2s = null;
function toCN(str) {
  const v = String(str || '');
  if (!/[\u4e00-\u9fa5]/.test(v)) return v;
  try {
    if (!_t2s) _t2s = require('opencc-js').Converter({ from: 'tw', to: 'cn' });
    return _t2s(v);
  } catch (e) {
    return v;
  }
}

// ---------- 非歌曲内容过滤 ----------
const JUNK_PATTERNS = [
  /专访|采访|花絮|预告|感言|聊天|畅聊|解惑|做客|谈心|对话/,
  /电台|广播|直播|口白|彩排|彩排版/,
  /MV版|视频|短视频|宣传版/,
  /串烧|串聯|\+.*\+/,
  /^\s*第\d+集|^\s*《.*》\s*[专访花絮]/,
  /获奖|颁奖|红毯|后台|花式|挑战|游戏|互动/,
  /Remix|remix|RMX|混音|女版|男版|片段|铃声|伴奏|纯音乐|DJ版/,
  /新歌推荐|qq\d{5,}|微信|下载|试听/,
  /曝料|自曝|回应|官宣|最新|上线/,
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
const JUNK_MAX_SEC = 3600; // 超过 1 小时的基本是合辑/节目
const MIN_SEC = 40;        // 太短的是片段

// 现场版识别（不要放裸「站」字：「车站」这类正经歌名会被误判成现场）
const LIVE_PATTERN = /演唱会|巡回|巡演|音乐节|现场|Live|live|LIVE|弹唱|清唱|跨年|春晚|晚会/;

/**
 * @returns {'studio'|'live'|'junk'}
 */
function classify(name, durSec, album) {
  const n = toCN(String(name || ''));
  const d = Number(durSec) || 0;
  if (album && /颁奖|典礼|盛典|红毯|颁奖礼/.test(String(album)) && d > 300) return 'junk';
  if (d > JUNK_MAX_SEC) return 'junk';
  if (d > 0 && d < MIN_SEC) return 'junk';
  if (/[，。！？]/.test(n) && n.length > 12) return 'junk';
  // 连清洗后的名字也要过一遍：dj (大城小爱久嗨) 这类括号里是描述，洗掉才露出真面目
  const cn = cleanTitle(n);
  for (const p of JUNK_PATTERNS) if (p.test(n) || (cn && p.test(cn))) return 'junk';
  if (LIVE_PATTERN.test(n)) return 'live';
  return 'studio';
}

function normName(s) {
  return String(s || '')
    .replace(/^歌曲[：:]\s*/, '')
    .replace(/[（(【\[].*?[）)】\]]/g, '')
    .replace(/(?:\bfeat|\bft)\.?\s*.*$/i, '')
    .replace(/[\s·、，。！!？?'"“”‘’\-—_/\\|:：；;～~]/g, '')
    .toLowerCase();
}

const TAIL_WORDS = /(抒情版|完整版|现场版|演唱会版|录音室版|伴奏版|珍藏版|典藏版|重制版|改编版|翻唱版|原唱版|新版|原版|加速版|降调版|升调版|抖音版|完整|抒情|现场|男声|女声|伴奏|纯音乐|翻唱|重制|新版|原版|男|女|版)$/;

function cjkOnly(s) {
  return (String(s || '').match(/[\u4e00-\u9fa5]+/g) || []).join('');
}

function cleanTitle(s) {
  let t = toCN(s)
    .replace(/^歌曲[：:]\s*/, '')
    .replace(/[（(【\[].*?[）)】\]]/g, '')
    .replace(/(?:feat|ft)\.?\s*.*$/i, '')
    .trim();

  const prefixed = t.replace(/^[^\-]{1,24}\s+-\s*/, '');
  const hadCjk = /[\u4e00-\u9fa5]/.test(t);
  const prefCjk = cjkOnly(prefixed);
  const prefIsVersion = TAIL_WORDS.test(prefixed) || /^(改编|翻唱|原唱|伴奏|纯音乐|现场|demo|live)/i.test(prefixed);
  if (!hadCjk) t = prefixed;
  else if (prefCjk.length >= 2 && !prefIsVersion) t = prefixed;

  // 英文在前的（「A.I. 爱」）切了只剩「爱」，不能切
  // 但「A.I. 爱」「杜 U ♥ Me」这种英文/单字中文打头的，切完只剩「爱」「杜」，不能切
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

  for (let i = 0; i < 6; i++) {
    const before = t;
    t = t.replace(TAIL_WORDS, '').trim();
    if (t === before) break;
  }

  t = t.replace(/[\s\-—·、,，。！!？?]+$/, '').trim();

  // 日文歌名（含假名）必须保留假名，否则「愛の奇蹟」会被下面的「只留中文主体」削成「愛」
  if (/[\u3040-\u30ff]/.test(t)) return t || String(s || '').trim();

  // 只在中文打头时做：「A.I. 爱」是英文打头，削成「爱」就毁了

  return t || String(s || '').trim();
}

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

function isSameByPinyin(a, b) {
  if (!a || !b) return false;
  const ca = cjkOnly(a), cb = cjkOnly(b);
  if (!ca || !cb) return false;
  if (ca.length !== cb.length || ca.length < 3) return false;
  const pa = pyKey(ca), pb = pyKey(cb);
  return !!pa && pa === pb;
}

function keyOf(s) {
  const t = cleanTitle(s);
  // 含假名的日文歌名不能剥假名：否则「愛の奇蹟」「愛にゆこう」都会塌成 key「爱」互相吞掉
  const k = /[\u3040-\u30ff]/.test(t) || /[A-Za-z]/.test(t) ? normName(t) : (cjkOnly(t) || normName(t));
  return k || normName(String(s || '')) || String(s || '').trim().toLowerCase();
}

function isSameTitle(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const s = a.length <= b.length ? a : b;
  const l = a.length <= b.length ? b : a;
  if (s.length < 3) return false;
  if (l.length - s.length > 6) return false;
  return l.includes(s);
}

module.exports = {
  classify, normName, cjkOnly, keyOf, cleanTitle, isSameTitle, isSameByPinyin, pyKey, toCN,
};
