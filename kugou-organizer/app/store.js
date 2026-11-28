// 本地数据：登录态、设备指纹、扫描缓存、结果文件
// 多设备版：每台设备（浏览器）一个独立目录，互不干扰
//   - 带 x-mk-device 请求头 => data/dev/<设备id>/ 下
//   - 不带（本机 127.0.0.1 直接打开）=> 仍用 data/ 根目录，老的本地数据不受影响
const fs = require('fs');
const kgUtil = require('../core/util/util');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');

const ROOT = path.join(__dirname, '..');
const BASE_DATA = path.join(ROOT, 'data');

const als = new AsyncLocalStorage();
const DEV_RE = /^[A-Za-z0-9_-]{6,80}$/;

function currentDev() {
  const s = als.getStore();
  return (s && s.dev) || 'local';
}

// 在某个设备的上下文里跑 fn
function runAs(dev, fn) {
  const d = DEV_RE.test(String(dev || '')) ? String(dev) : 'local';
  return als.run({ dev: d }, fn);
}

function DATA_DIR() {
  const d = currentDev();
  return d === 'local' ? BASE_DATA : path.join(BASE_DATA, 'dev', d);
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}
ensureDir(BASE_DATA);

const CACHE_VER = 2;   // 解析规则一变就加这个号，旧缓存自动作废

// ===== 歌单内容缓存：记住每个歌单的歌曲和版本号，没改动就不再重读 =====
function cacheDir() {
  const d = path.join(DATA_DIR(), 'cache');
  ensureDir(d);
  return d;
}
function readCache(listid) {
  try {
    const o = JSON.parse(fs.readFileSync(path.join(cacheDir(), listid + '.json'), 'utf8'));
    if (!o || o.v !== CACHE_VER) return null;   // 旧格式/旧解析结果，不用
    return o;
  } catch {
    return null;
  }
}
function writeCache(listid, obj) {
  try {
    fs.writeFileSync(path.join(cacheDir(), listid + '.json'), JSON.stringify({ ...obj, v: CACHE_VER }));
  } catch (e) {
    console.log('[缓存写入失败]', e.message);
  }
}
function clearCache(listid) {
  try {
    fs.unlinkSync(path.join(cacheDir(), listid + '.json'));
  } catch {}
}

const f = (n) => path.join(DATA_DIR(), n);
const readJson = (p) => {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
};
const writeJson = (p, v) => {
  ensureDir(path.dirname(p));
  fs.writeFileSync(p, JSON.stringify(v, null, 2), { mode: 0o600 });
};

// ===== 登录态 =====
function getCookie() {
  const c = readJson(f('cookie.json'));
  if (!c) return null;
  if (c.device && c.device.guid && !c.KUGOU_API_GUID) return null; // 旧安卓格式，不认
  return c;
}

function saveCookie(c) {
  if (!c) return;
  if (c.userid != null && !/^\d+$/.test(String(c.userid).trim())) delete c.userid;
  writeJson(f('cookie.json'), c);
  if (c.userid) writeJson(f('cookie.' + c.userid + '.json'), c);
}

function clearCookie() {
  try { fs.unlinkSync(f('cookie.json')); } catch {}
}

function getDevice() {
  const dev = readJson(f('device.json'));
  if (dev && dev.KUGOU_API_GUID && dev.KUGOU_API_MID) return dev;
  const cur = getCookie();
  if (cur && cur.KUGOU_API_GUID && cur.KUGOU_API_MID) return cur;
  return ensureDevice();
}

function saveDevice(dev) {
  if (dev && dev.KUGOU_API_GUID) writeJson(f('device.json'), dev);
}

// 每台设备第一次访问时生成一份稳定的设备指纹（GUID/MID/DEV/MAC/WEBGL/dfid）。
// 没有 MID 时核心库会把 mid 头写成字符串 "undefined"，云歌单接口会拒绝。
function ensureDevice() {
  const cur = readJson(f('device.json'));
  if (cur && cur.KUGOU_API_GUID && cur.KUGOU_API_MID && cur.dfid) {
    const ck = getCookie();
    if (ck && !ck.KUGOU_API_MID) saveCookie(Object.assign({}, cur, ck));
    return cur;
  }
  const hex = (n) => Array.from({ length: n }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('');
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const guid = hex(32);
  const dev = {
    KUGOU_API_GUID: guid,
    KUGOU_API_MID: kgUtil.calculateMid(guid),
    KUGOU_API_DEV: Array.from({ length: 10 }, () => chars[Math.floor(Math.random() * chars.length)]).join(''),
    KUGOU_API_MAC: '02:00:00:00:00:00',
    KUGOU_API_WEBGL: String(1303303228821041516n + BigInt(Math.floor(Math.random() * 100000))),
    dfid: Array.from({ length: 24 }, () => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'[Math.floor(Math.random() * 62)]).join(''),
  };
  writeJson(f('device.json'), dev);
  return dev;
}

// ===== 扫描缓存（版本统一用） =====
function saveScan(scan) { writeJson(f('scan-latest.json'), scan); }
function loadScan() { return readJson(f('scan-latest.json')); }

// ===== 结果记录 =====
function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function appendReport(name, lines) {
  const dir = path.join(DATA_DIR(), 'reports');
  ensureDir(dir);
  const p = path.join(dir, `${name}-${stamp()}.txt`);
  fs.writeFileSync(p, lines.join('\n') + '\n');
  return p;
}

module.exports = {
  ROOT, currentDev, runAs,
  get DATA_DIR() { return DATA_DIR(); },
  get CACHE_DIR() { return cacheDir(); },
  getCookie, saveCookie, clearCookie, getDevice, saveDevice, ensureDevice,
  readCache, writeCache, clearCache,
  saveScan, loadScan, appendReport, stamp,
};
