/**
 * @fileoverview 登录态导入工具
 *
 * 有些用户的酷狗 PC 客户端 / 网页版已经登录，浏览器里就有可用的 token。
 * 本模块让用户把 token（或整段 cookie）直接粘进来，避免反复扫码。
 *
 * 支持格式（从宽到严都能解析）：
 *   1) token=xxx; userid=123; dfid=yyy      —— 完整 cookie 串
 *   2) token=xxx&userid=123                 —— query 串
 *   3) xxx:123                             —— token:userid
 *   4) xxx（仅 token，userid 从酷狗接口自动获取）
 *
 * @module token-import
 */

'use strict';

const fs = require('fs');
const path = require('path');

/** 从任意文本中解析出 token / userid / dfid */
function parseCredential(raw) {
  const text = String(raw || '').trim();
  const out = { token: '', userid: '', dfid: '' };
  if (!text) return out;

  // 1) key=value 形式（; 或 & 或换行分隔），大小写不敏感
  const pairs = text.split(/[;&\r\n]+/);
  for (const seg of pairs) {
    const i = seg.indexOf('=');
    if (i < 0) continue;
    const k = seg.slice(0, i).trim().toLowerCase().replace(/^[?\s]+/, '');
    const v = seg.slice(i + 1).trim().replace(/^"|"$/g, '');
    if (!k || !v) continue;
    if (k === 'token' || k === 'kugou_token' || k === 'usertoken') out.token = v;
    else if (k === 'userid' || k === 'uid' || k === 'kugouid' || k === 'user_id') out.userid = v;
    else if (k === 'dfid' || k === 'kg_dfid') out.dfid = v;
  }
  if (out.token) return out;

  // 2) token:userid 形式
  const m = text.match(/^([0-9a-f]{16,})[:,\s]+(\d{3,})$/i);
  if (m) return { token: m[1], userid: m[2], dfid: '' };

  // 3) 纯 token（32/64 位十六进制）
  if (/^[0-9a-f]{16,}$/i.test(text.replace(/\s+/g, ''))) return { token: text.replace(/\s+/g, ''), userid: '', dfid: '' };

  return out;
}

/** 读 cookie 文件（不存在返回 {}） */
function readCookie(file) {
  try { if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (e) { /* ignore */ }
  return {};
}

/**
 * 写入登录态：合并到现有 cookie 并落盘
 * @returns {{cookie: object, file: string}}
 */
function saveCredential(file, cred) {
  const cookie = readCookie(file);
  if (cred.token) cookie.token = String(cred.token);
  if (cred.userid) cookie.userid = String(cred.userid);
  if (cred.dfid) cookie.dfid = String(cred.dfid);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(cookie, null, 2), 'utf8');
  return { cookie, file };
}

module.exports = { parseCredential, readCookie, saveCredential };
