// 版本统一：全库扫描同名不同版本，然后按选择替换
// 关键原则：先加成功，再删旧的。加失败就不删，绝不丢歌。
const kg = require('../core');
const T = require('../core/text');
const fs = require('fs');
const path = require('path');
const store = require('./store');
const { checkpoint, log } = require('./jobs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SCAN_VERSION = 2;
// 同歌手 + 时长差在这个范围内 = 同一录音的不同音源（不同专辑收录/不同码率），不是不同版本
const SAME_TAKE_MS = 2000;


// ===== 带缓存的读歌单：版本号没变就不再重新拉 =====
async function getTracksCached(j, cookie, pl) {
  const c = store.readCache(pl.listid);
  if (
    c &&
    c.listVer &&
    pl.list_ver &&
    Number(c.listVer) === Number(pl.list_ver) &&
    Array.isArray(c.tracks)
  ) {
    // 歌名永远按当前规则重新解析，避免解析规则改了、缓存还是老结果
    const tracks = c.tracks.map((t) => ({
      ...t,
      songName: T.parseSongName(t.name, t.singer),
    }));
    return { tracks, listVer: c.listVer, cached: true };
  }
  const r = await kg.listTracks(cookie, pl.listid, pl.type, {
    onRetry: (label, why, n) => log(j, `${pl.name}：${why}，第${n}次重试`),
  });
  store.writeCache(pl.listid, {
    listVer: r.listVer,
    count: r.tracks.length,
    at: Date.now(),
    tracks: r.tracks,
  });
  return { tracks: r.tracks, listVer: r.listVer, cached: false };
}

// ===== 扫描 =====
async function scan(j, cookie) {
  j.stage = '拉取歌单列表';
  const playlists = await kg.listPlaylists(cookie);
  const targets = playlists.filter((p) => p.type === 0 && !p.is_def && p.count > 0);
  j.total = targets.length;
  j.stage = '读取每个歌单的歌曲';

  const map = new Map();
  const scannedLists = [];
  let cacheHit = 0, cacheMiss = 0;

  for (const pl of targets) {
    await checkpoint(j);
    j.current = pl.name;
    let r;
    try {
      r = await getTracksCached(j, cookie, pl);
    } catch (e) {
      j.fail++;
      log(j, `跳过「${pl.name}」：${e.message}`);
      j.done++;
      continue;
    }
    if (r.cached) cacheHit++; else cacheMiss++;
    scannedLists.push({ listid: pl.listid, name: pl.name, count: r.tracks.length, listVer: r.listVer, cached: !!r.cached });

    for (const t of r.tracks) {
      const key = T.groupKey(t.songName || t.name);
      if (!key) continue;
      let g = map.get(key);
      if (!g) {
        g = { key, names: new Set(), hashes: new Map() };
        map.set(key, g);
      }
      g.names.add(t.songName || t.name);
      let v = g.hashes.get(t.hash);
      if (!v) {
        v = {
          hash: t.hash, name: t.name || t.songName, singer: t.singer, duration: t.duration,
          timelen: t.timelen || 0, bitrate: t.bitrate || 0, size: t.size || 0,
          album_id: t.album_id, mixsongid: t.mixsongid, locations: [],
        };
        g.hashes.set(t.hash, v);
      }
      v.locations.push({
        listid: pl.listid, listName: pl.name, type: pl.type,
        fileid: t.fileid, listVer: r.listVer,
      });
    }
    j.done++;
  }

  j.stage = '归并版本';
  const groups = [];
  let hidden = 0;
  let sameFileSongs = 0, sameFileExtra = 0;

  for (const g of map.values()) {
    if (g.hashes.size < 2) {
      // 只有一份音源、但散在多个歌单里 —— 不是"版本不同"，是同一份文件重复
      const only = [...g.hashes.values()][0];
      const extra = only ? only.locations.length - 1 : 0;
      if (extra > 0) { sameFileSongs++; sameFileExtra += extra; }
      continue;
    }

    // 把「同歌手 + 时长几乎一样」的指纹合并成一个实际版本（同一录音的不同音源）
    const entities = [];
    for (const v of g.hashes.values()) {
      const nSinger = T.normalize(v.singer);
      let e = entities.find((x) => {
        if (x.nSinger !== nSinger) return false;
        if (!x.timelen || !v.timelen) return true; // 缺时长数据，按同一录音处理
        return Math.abs(x.timelen - v.timelen) <= SAME_TAKE_MS;
      });
      if (!e) {
        e = { id: 'e' + entities.length, singer: v.singer, nSinger, timelen: v.timelen || 0, duration: v.duration || 0, hashes: [] };
        entities.push(e);
      }
      if (!e.timelen && v.timelen) { e.timelen = v.timelen; e.duration = v.duration; }
      e.hashes.push(v);
    }

    // 每个歌单里一共有几处
    const perList = new Map();
    for (const e of entities) {
      for (const h of e.hashes) {
        for (const l of h.locations) perList.set(l.listid, (perList.get(l.listid) || 0) + 1);
      }
    }
    const hasInnerDup = [...perList.values()].some((c) => c >= 2);

    let kind;
    if (entities.length >= 2) kind = 'real';        // 真的不同版本（现场/翻唱/时长不同）
    else if (hasInnerDup) kind = 'same';            // 同一录音，但同一个歌单里重复出现了
    else { hidden++; continue; }                    // 只是散在不同歌单里的同一个音源，不用管

    for (const e of entities) {
      e.count = e.hashes.reduce((n, h) => n + h.locations.length, 0);
      const m = new Map();
      for (const h of e.hashes) {
        for (const l of h.locations) {
          const o = m.get(l.listid) || { listid: l.listid, listName: l.listName, count: 0 };
          o.count++; m.set(l.listid, o);
        }
      }
      e.lists = [...m.values()].sort((a, b) => b.count - a.count);
      // 代表音源：码率高优先，其次出现多
      e.hashes.sort((a, b) => (b.bitrate - a.bitrate) || (b.locations.length - a.locations.length));
      e.repHash = e.hashes[0] ? e.hashes[0].hash : '';
      e.bitrates = [...new Set(e.hashes.map((h) => h.bitrate).filter(Boolean))].sort((a, b) => b - a);
    }
    entities.sort((a, b) => b.count - a.count || a.duration - b.duration);

    groups.push({
      key: g.key,
      name: [...g.names].sort((a, b) => a.length - b.length)[0] || g.key,
      names: [...g.names],
      kind,
      innerDup: [...perList.values()].reduce((n, c) => n + Math.max(0, c - 1), 0),
      totalLocations: entities.reduce((n, e) => n + e.count, 0),
      entities,
    });
  }

  groups.sort((a, b) => (b.kind === 'real' ? 1 : 0) - (a.kind === 'real' ? 1 : 0)
    || b.entities.length - a.entities.length || b.totalLocations - a.totalLocations);

  const scan = {
    v: SCAN_VERSION,
    scannedAt: Date.now(),
    scannedLists,
    groups,
    summary: {
      lists: scannedLists.length,
      songs: scannedLists.reduce((n, l) => n + l.count, 0),
      dupeGroups: groups.filter((g) => g.kind === 'real').length,
      sameGroups: groups.filter((g) => g.kind === 'same').length,
      ignored: hidden,
      cacheHit,
      cacheMiss,
      sameFileSongs,
      sameFileExtra,
      locations: groups.reduce((n, g) => n + g.totalLocations, 0),
    },
  };
  store.saveScan(scan);
  return publicScan(scan);
}

// 扫描文档只在版本号一致时可用
function loadScan() {
  const s = store.loadScan();
  if (!s || s.v !== SCAN_VERSION) return null;
  return s;
}

// 给前端看的精简版（不带具体位置，位置留在服务端）
function publicScan(scan) {
  return {
    scannedAt: scan.scannedAt,
    summary: scan.summary,
    groups: scan.groups.map((g) => ({
      key: g.key,
      name: g.name,
      names: g.names,
      kind: g.kind,
      innerDup: g.innerDup,
      totalLocations: g.totalLocations,
      entities: g.entities.map((e) => ({
        id: e.id,
        singer: e.singer,
        duration: e.duration,
        repHash: e.repHash,
        bitrates: e.bitrates,
        sourceCount: e.hashes.length,
        count: e.count,
        lists: e.lists,
      })),
    })),
  };
}

// ===== 把「留哪个版本」翻译成具体操作 =====
// selections: { groupKey: entityId }
function buildPlans(scan, selections) {
  const plans = [];
  for (const g of scan.groups) {
    const eid = selections[g.key];
    if (!eid) continue;
    const target = g.entities.find((e) => e.id === eid);
    if (!target) continue;

    const targetHashes = new Set(target.hashes.map((h) => h.hash));

    const byList = new Map();
    for (const e of g.entities) {
      for (const h of e.hashes) {
        for (const l of h.locations) {
          if (!byList.has(l.listid)) {
            byList.set(l.listid, { listid: l.listid, listName: l.listName, type: l.type, locs: [] });
          }
          byList.get(l.listid).locs.push({ ...l, hash: h.hash });
        }
      }
    }

    for (const b of byList.values()) {
      const mine = b.locs.filter((l) => targetHashes.has(l.hash));
      const others = b.locs.filter((l) => !targetHashes.has(l.hash));

      let add = null;
      let del;
      if (mine.length >= 1) {
        // 这个歌单本来就有目标版本 → 只删多出来的（同一版本在同一歌单出现两次也只留一份）
        del = [...mine.slice(1), ...others];
      } else {
        const rep = target.hashes[0];
        add = { name: rep.name, hash: rep.hash, album_id: rep.album_id, mixsongid: rep.mixsongid };
        del = others;
      }
      if (!add && !del.length) continue;

      plans.push({
        groupKey: g.key, groupName: g.name, listid: b.listid, listName: b.listName, type: b.type,
        add, del: del.map((l) => l.fileid),
      });
    }
  }
  return plans;
}

// ===== 执行 =====
async function execute(j, cookie, selections) {
  const scan = loadScan();
  if (!scan) throw new Error('没有扫描结果，请先扫描');

  const plans = buildPlans(scan, selections);
  j.total = plans.length;
  if (!plans.length) {
    j.stage = '没有需要处理的位置';
    return { plans: 0, added: 0, deleted: 0, failed: 0 };
  }
  j.stage = '开始替换（先加后删）';

  let added = 0, deleted = 0, failed = 0;
  const manual = [];
  const report = [`版本统一执行 ${new Date().toLocaleString('zh-CN')}`, `计划处理 ${plans.length} 处`, ''];

  for (const p of plans) {
    await checkpoint(j);
    j.current = `${p.groupName} → ${p.listName}`;

    try {
      let ver = 0;

      // 1) 先加（目标版本不在这个歌单时才加）
      if (p.add) {
        const r = await kg.addTracks(cookie, p.listid, p.type, [p.add]);
        added++;
        ver = kg.pickListVer(r);
        log(j, `已加：${p.groupName} ← ${p.listName}`);
      }

      // 2) 加成功了才删旧的
      if (p.del.length) {
        store.clearCache(p.listid);
        for (let i = 0; i < p.del.length; i += 50) {
          if (!ver) {
            const fresh = await kg.listTracks(cookie, p.listid, p.type, { onlyFirst: true });
            ver = fresh.listVer;
          }
          const batch = p.del.slice(i, i + 50);
          await kg.deleteTracks(cookie, p.listid, p.type, ver, batch);
          deleted += batch.length;
          ver = 0; // 删完版本号变了，下一批重新取
        }
        log(j, `已删旧版 ${p.del.length} 首：${p.listName}`);
      }

      j.done++;
      report.push(`OK   ${p.groupName} | ${p.listName} | 加${p.add ? 1 : 0} 删${p.del.length}`);
    } catch (e) {
      failed++;
      j.fail++;
      j.done++;
      log(j, `失败：${p.groupName} @ ${p.listName} —— ${e.message}`);
      report.push(`失败 ${p.groupName} | ${p.listName} | ${e.message}`);
      manual.push(`${p.groupName} @ ${p.listName}：${e.message}`);
    }
  }

  report.push('', `合计：新增 ${added}，删除 ${deleted}，失败 ${failed}`);
  if (manual.length) report.push('', '需要手工处理：', ...manual);
  const file = store.appendReport('版本统一', report);

  j.stage = '完成';
  return { plans: plans.length, added, deleted, failed, reportPath: file };
}


// ===== 指定替换：把全库同名歌统一成用户指定的那一版 =====
const PLAN_PATH = () => path.join(store.DATA_DIR, 'replace-plan.json');

async function buildTargetPlan(j, cookie, target, opts) {
  // 默认：全库同名**全部**换成目标版本（含片段、翻唱、其他版本）。
  // 只有用户主动勾「时长差大的先别动」才跳过 —— 默认绝不拦，这是用户的原始需求。
  const skipOff = !!(opts && opts.skipOff);
  const key = T.groupKey(target.songName || target.name);
  if (!key) throw new Error('歌名解析不出来');

  j.stage = '拉取歌单列表';
  const playlists = await kg.listPlaylists(cookie);
  const targets = playlists.filter((p) => p.type === 0 && !p.is_def && p.count > 0);
  j.total = targets.length;
  j.stage = '逐个歌单找同名歌';

  const lists = [];
  let addCount = 0, delCount = 0, found = 0, cachedCount = 0, readCount = 0;
  let skipped = 0;
  const skipDetail = [];
  let diffCount = 0;                 // 时长跟目标差超过 5 秒的，只是"提醒"，默认照样换
  const diffDetail = [];

  // 只做标记，不做拦截：时长差大的（片段/翻唱/其他版本）照样替换，页面上提示一句
  const TOL = 5;
  const durOk = (t) => {
    const a = Number(target.duration) || 0;
    const b = Number(t.duration) || 0;
    if (!a || !b) return true;          // 有一边不知道时长，就不拦
    return Math.abs(a - b) <= TOL;
  };

  for (const pl of targets) {
    await checkpoint(j);
    j.current = pl.name;
    let r;
    try {
      r = await getTracksCached(j, cookie, pl);
    } catch (e) {
      j.fail++;
      j.done++;
      log(j, `跳过「${pl.name}」：${e.message}`);
      continue;
    }
    if (r.cached) cachedCount++; else readCount++;
    j.done++;
    const same = r.tracks.filter((t) => T.groupKey(t.songName || t.name) === key);
    if (!same.length) continue;

    found += same.length;

    const diff = same.filter((t) => !durOk(t));
    if (diff.length) {
      diffCount += diff.length;
      diffDetail.push({
        listName: pl.name,
        items: diff.map((t) => ({ name: t.songName || t.name, duration: t.duration })),
      });
    }

    const use = skipOff ? same.filter(durOk) : same.slice();
    const off = skipOff ? diff : [];
    if (off.length) {
      skipped += off.length;
      skipDetail.push({
        listName: pl.name,
        items: off.map((t) => ({ name: t.songName || t.name, duration: t.duration })),
      });
    }
    if (!use.length) continue;

    const hit = use.find((t) => t.hash === target.hash) || null;
    const del = use.filter((t) => t !== hit).map((t) => t.fileid);
    if (!hit) addCount++;
    delCount += del.length;
    if (!hit || del.length) {
      lists.push({
        listid: pl.listid, listName: pl.name, type: pl.type,
        add: !hit, del, count: use.length,
      });
    }
  }

  const plan = { target, key, lists, addCount, delCount, found, skipped, skipDetail, diffCount, diffDetail, skipOff, builtAt: Date.now() };
  fs.writeFileSync(PLAN_PATH(), JSON.stringify(plan, null, 2));
  return {
    target,
    found,
    listsTouched: lists.length,
    addCount,
    delCount,
    skipped,
    skipDetail,
    diffCount,
    diffDetail,
    skipOff,
    cachedLists: cachedCount,
    readLists: readCount,
    lists: lists.map((l) => ({ listName: l.listName, add: l.add ? 1 : 0, delCount: l.del.length, count: l.count })),
  };
}

function loadTargetPlan() {
  try {
    return JSON.parse(fs.readFileSync(PLAN_PATH(), 'utf8'));
  } catch {
    return null;
  }
}

async function executeTarget(j, cookie) {
  const plan = loadTargetPlan();
  if (!plan || !plan.lists || !plan.lists.length) throw new Error('没有预览结果，先点「预览」');

  j.total = plan.lists.length;
  j.stage = '开始替换（先加后删）';
  let added = 0, deleted = 0, failed = 0;
  const report = [
    `指定替换 ${new Date().toLocaleString('zh-CN')}`,
    `目标版本：${plan.target.name} / ${plan.target.singer || ''} / ${plan.target.hash}`,
    `计划：${plan.lists.length} 个歌单，新增 ${plan.addCount}，删除 ${plan.delCount}`,
  ];
  if (plan.diffCount) {
    report.push(`注意：${plan.diffCount} 处时长跟目标差超过 5 秒（片段/其他版本），已一起换成目标版本`);
    for (const d of plan.diffDetail || []) {
      report.push(`   ${d.listName}：${d.items.map((x) => x.name + '(' + x.duration + 's)').join('、')}`);
    }
  }
  report.push('');
  const manual = [];

  for (const L of plan.lists) {
    await checkpoint(j);
    j.current = `${plan.target.songName || plan.target.name} → ${L.listName}`;
    try {
      let ver = 0;
      if (L.add) {
        await sleep(kg.getGap());
        store.clearCache(L.listid);
        const r = await kg.addTracks(cookie, L.listid, L.type, [{
          name: plan.target.name,
          hash: plan.target.hash,
          album_id: plan.target.album_id,
          mixsongid: plan.target.mixsongid,
        }]);
        added++;
        ver = kg.pickListVer(r);
        log(j, `已加：${L.listName}`);
      }
      if (L.del.length) {
        store.clearCache(L.listid);
        for (let i = 0; i < L.del.length; i += 50) {
          if (!ver) {
            const fresh = await kg.listTracks(cookie, L.listid, L.type, { onlyFirst: true });
            ver = fresh.listVer;
          }
          const batch = L.del.slice(i, i + 50);
          await kg.deleteTracks(cookie, L.listid, L.type, ver, batch);
          deleted += batch.length;
          ver = 0;
        }
        log(j, `已删旧版 ${L.del.length} 首：${L.listName}`);
      }
      j.done++;
      report.push(`OK   ${L.listName} | 加${L.add ? 1 : 0} 删${L.del.length}`);
    } catch (e) {
      failed++;
      j.fail++;
      j.done++;
      log(j, `失败：${L.listName} —— ${e.message}`);
      report.push(`失败 ${L.listName} | ${e.message}`);
      manual.push(`${L.listName}：${e.message}`);
    }
  }

  report.push('', `合计：新增 ${added}，删除 ${deleted}，失败 ${failed}`);
  if (manual.length) report.push('', '需要手工处理：', ...manual.map((x) => '- ' + x));
  const file = store.appendReport('指定替换', report);

  j.stage = '完成';
  return { added, deleted, failed, reportPath: file };
}

module.exports = { scan, publicScan, buildPlans, execute, loadScan, SCAN_VERSION, getTracksCached,
  buildTargetPlan, loadTargetPlan, executeTarget };
