// 同名歌单合并：把名字相同的多个歌单并成一个，其余删掉
const fs = require('fs');
const path = require('path');
const kg = require('../core');
const T = require('../core/text');
const store = require('./store');
const sorter = require('./sort');
const dupes = require('./dupes');
const { checkpoint, log } = require('./jobs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PLAN_PATH = () => path.join(store.DATA_DIR, 'merge-plan.json');
const BATCH = 100;

// 「同名」怎么算：
//  1) 去掉所有空白
//  2) 去掉结尾的 (2)（3）[2] —— 只削纯数字括号，「王菲 (精选)」不动
//  3) 去掉结尾的「- 副本」「副本2」
//  4) 去掉结尾的泛称「歌单 / 的歌单 / 歌单集 / 歌单列表 / 歌单2」——「毛不易歌单」与「毛不易」算同名
// 第 4 步兜底：削完为空、或削成「我的」「新建」这类无意义词时，保留原名
const GENERIC_TAIL = /(?:的)?歌单(?:集|列表)?\d*$/i;
const BARE_BLACKLIST = new Set(['我', '我的', '新建', '默认', '收藏', '喜欢', '新', '全部', '所有']);
function normName(raw) {
  let n = String(raw || '').replace(/\s+/g, '');
  for (let i = 0; i < 5; i++) {
    const before = n;
    n = n.replace(/[\(（\[【]\d+[\)）\]】]$/, '');
    n = n.replace(/[-—_·]*(副本|拷贝|copy)\d*$/i, '');
    if (n === before) break;
  }
  const bare = n.replace(GENERIC_TAIL, '');
  if (bare && bare !== n && bare.length >= 2 && !BARE_BLACKLIST.has(bare)) n = bare;
  return n.toLowerCase();
}

// 名字里有没有「歌单」这类泛称尾巴（选保留者时优先保留干净的那个）
function hasGenericTail(raw) {
  const n = String(raw || '').replace(/\s+/g, '');
  return GENERIC_TAIL.test(n) && !!n.replace(GENERIC_TAIL, '');
}

function hashSet(tracks) {
  const s = new Set();
  for (const t of tracks) if (t.hash) s.add(t.hash);
  return s;
}

// ===== 预览：只读，算出每组要加几首、要删哪个歌单 =====
async function buildPreview(j, cookie) {
  j.stage = '拉取歌单列表';
  const playlists = await kg.listPlaylists(cookie);
  const targets = playlists.filter((p) => p.type === 0 && !p.is_def && p.count > 0);

  // 先按严格归一化的名字统计一遍，用来判断「结尾多了个数字」算不算副本
  // 例如「徐佳莹」和「徐佳莹1」：因为库里有「徐佳莹」，所以「徐佳莹1」归到它那组
  const strictCount = new Map();
  for (const pl of targets) {
    const k = normName(pl.name);
    if (!k) continue;
    strictCount.set(k, (strictCount.get(k) || 0) + 1);
  }
  const baseOf = (k) => k.replace(/[-—_·]*\d+$/, '');
  const keyOf = (pl) => {
    const n = normName(pl.name);
    const b = baseOf(n);
    if (b === n || !b) return n;
    if (strictCount.has(b)) return b;                       // 库里有不带数字的那组
    for (const k of strictCount.keys()) {                    // 或者有另一个只差数字的
      if (k !== n && baseOf(k) === b) return b;
    }
    return n;
  };

  const byName = new Map();
  for (const pl of targets) {
    const k = keyOf(pl);
    if (!k) continue;
    if (!byName.has(k)) byName.set(k, []);
    byName.get(k).push(pl);
  }

  const dupeGroups = [...byName.entries()].filter(([, arr]) => arr.length >= 2);
  j.total = dupeGroups.length;
  j.stage = '逐组算要并多少首';

  const groups = [];
  let totalAdd = 0, totalDelete = 0, totalSongs = 0;

  for (const [key, arr] of dupeGroups) {
    await checkpoint(j);
    // 保留者怎么选：名字最"干净"的优先（「徐佳莹」胜过「徐佳莹1」），
    // 其次歌多的，最后 listid 小的（通常是最早建的）
    const clean = (pl) => (normName(pl.name) === key ? 0 : 1);
    const tail = (pl) => (hasGenericTail(pl.name) ? 1 : 0);
    const members = arr.slice().sort(
      (a, b) => (clean(a) - clean(b)) || (tail(a) - tail(b)) || (b.count - a.count) || (a.listid - b.listid)
    );
    const keeper = members[0];
    const others = members.slice(1);
    j.current = keeper.name;

    let keeperTracks;
    try {
      keeperTracks = (await dupes.getTracksCached(j, cookie, keeper)).tracks;
    } catch (e) {
      j.fail++;
      j.done++;
      log(j, `跳过「${keeper.name}」：${e.message}`);
      continue;
    }
    const seen = hashSet(keeperTracks);

    const detail = [];
    let groupAdd = 0;
    for (const o of others) {
      let tracks;
      try {
        tracks = (await dupes.getTracksCached(j, cookie, o)).tracks;
      } catch (e) {
        detail.push({ listid: o.listid, name: o.name, count: o.count, addCount: 0, error: e.message });
        continue;
      }
      let add = 0;
      for (const t of tracks) {
        if (!t.hash || seen.has(t.hash)) continue;
        seen.add(t.hash);
        add++;
      }
      groupAdd += add;
      detail.push({ listid: o.listid, name: o.name, count: o.count, addCount: add });
    }

    totalAdd += groupAdd;
    totalDelete += others.length;
    totalSongs += keeperTracks.length + detail.reduce((n, d) => n + d.count, 0);

    groups.push({
      key,
      name: keeper.name,
      keeper: { listid: keeper.listid, name: keeper.name, count: keeper.count },
      others: detail,
      addCount: groupAdd,
      deleteCount: others.length,
      finalCount: keeperTracks.length + groupAdd,
    });
    j.done++;
  }

  // 顺手把「只差个空格/括号但只有一个歌单」的名字冲突也提醒一下（不处理）
  const plan = { groups, totalAdd, totalDelete, totalSongs, builtAt: Date.now() };
  fs.writeFileSync(PLAN_PATH(), JSON.stringify(plan, null, 2));
  return {
    groups: groups.map((g) => ({
      key: g.key, name: g.name, keeper: g.keeper,
      others: g.others, addCount: g.addCount, deleteCount: g.deleteCount, finalCount: g.finalCount,
    })),
    groupCount: groups.length,
    totalAdd,
    totalDelete,
  };
}

function loadPlan() {
  try {
    return JSON.parse(fs.readFileSync(PLAN_PATH(), 'utf8'));
  } catch {
    return null;
  }
}

// ===== 执行：先加成功并核对，再删歌单，最后排序 =====
async function execute(j, cookie, onlyKeys) {
  const plan = loadPlan();
  if (!plan || !plan.groups || !plan.groups.length) throw new Error('没有预览结果，先点「预览」');

  const want = Array.isArray(onlyKeys) && onlyKeys.length ? new Set(onlyKeys) : null;
  const groups = plan.groups.filter((g) => !want || want.has(g.key));

  j.total = groups.length;
  j.stage = '开始合并';

  const report = [
    `同名歌单合并 ${new Date().toLocaleString('zh-CN')}`,
    `共 ${groups.length} 组`,
    '',
  ];
  const backup = { at: Date.now(), groups: [] };
  let addedSongs = 0, deletedLists = 0, failed = 0, sorted = 0;

  for (const g of groups) {
    await checkpoint(j);
    j.current = `${g.name}（合并 ${g.deleteCount} 个）`;
    const keeper = g.keeper;
    const groupBackup = { name: g.name, keeper, merged: [] };

    let keeperTracks;
    try {
      keeperTracks = (await dupes.getTracksCached(j, cookie, keeper)).tracks;
    } catch (e) {
      failed++;
      j.fail++;
      j.done++;
      log(j, `失败：读不到保留歌单「${g.name}」—— ${e.message}`);
      report.push(`失败 ${g.name}：读不到保留歌单 ${e.message}`);
      continue;
    }
    const seen = hashSet(keeperTracks);
    let groupAdded = 0, groupDeleted = 0;

    for (const o of g.others) {
      await checkpoint(j);
      j.current = `${g.name} ← ${o.name}`;
      let tracks;
      try {
        tracks = (await dupes.getTracksCached(j, cookie, { listid: o.listid, name: o.name, type: 0 })).tracks;
      } catch (e) {
        failed++;
        log(j, `跳过「${o.name}」：读不到歌曲 ${e.message}`);
        report.push(`失败 ${g.name} / ${o.name}：读不到歌曲 ${e.message}`);
        continue;
      }

      const toAdd = [];
      for (const t of tracks) {
        if (!t.hash || seen.has(t.hash)) continue;
        seen.add(t.hash);
        toAdd.push(t);
      }

      try {
        for (let i = 0; i < toAdd.length; i += BATCH) {
          await checkpoint(j);
          const batch = toAdd.slice(i, i + BATCH).map((t) => ({
            name: t.name, hash: t.hash, album_id: t.album_id, mixsongid: t.mixsongid,
          }));
          await kg.addTracks(cookie, keeper.listid, 0, batch);
          groupAdded += batch.length;
          await sleep(kg.getGap());
        }
      } catch (e) {
        failed++;
        j.fail++;
        log(j, `加歌失败，这个歌单不删：${o.name} —— ${e.message}`);
        report.push(`失败 ${g.name} / ${o.name}：加歌失败，源歌单保留。${e.message}`);
        continue;
      }

      // 加完核对：新增的歌是否真的都在保留歌单里了
      let ok = true;
      try {
        const now = (await kg.listTracks(cookie, keeper.listid, 0)).tracks;
        const have = hashSet(now);
        ok = toAdd.every((t) => have.has(t.hash));
      } catch (e) {
        ok = false;
      }
      if (!ok) {
        failed++;
        j.fail++;
        log(j, `核对没过，这个歌单先不删：${o.name}`);
        report.push(`失败 ${g.name} / ${o.name}：加进去的歌核对不上，源歌单保留`);
        continue;
      }

      // 备份被删歌单的歌曲清单，方便以后查/恢复
      groupBackup.merged.push({
        listid: o.listid, name: o.name,
        songs: tracks.map((t) => ({ name: t.songName || t.name, singer: t.singer, hash: t.hash })),
      });

      try {
        await sleep(kg.getGap());
        await kg.deletePlaylist(cookie, o.listid, 0);
        store.clearCache(o.listid);
        groupDeleted++;
        deletedLists++;
        log(j, `已并入并删除：${o.name}`);
        report.push(`OK   ${g.name} ← ${o.name}（加 ${toAdd.length} 首，源歌单已删）`);
      } catch (e) {
        failed++;
        j.fail++;
        log(j, `删歌单失败（歌已经并过去了）：${o.name} —— ${e.message}`);
        report.push(`注意 ${g.name} / ${o.name}：歌已并过去，但删歌单失败：${e.message}`);
      }
    }

    // 合并完按规则排一遍
    try {
      await checkpoint(j);
      const fresh = await kg.listTracks(cookie, keeper.listid, 0);
      const ordered = sorter.sortSongs(fresh.tracks, keeper.name);
      if (ordered.length > 1) {
        await sleep(kg.getGap());
        await kg.sortTracks(cookie, keeper.listid, 0, fresh.listVer, ordered);
        sorted++;
        log(j, `已排序：${g.name}（${ordered.length} 首）`);
      }
      store.clearCache(keeper.listid);
    } catch (e) {
      log(j, `排序失败（内容已合并）：${g.name} —— ${e.message}`);
    }

    addedSongs += groupAdded;
    backup.groups.push(groupBackup);
    j.done++;
  }

  report.push('', `合计：并入 ${addedSongs} 首，删除歌单 ${deletedLists} 个，排序 ${sorted} 组，失败 ${failed}`);
  const file = store.appendReport('同名合并', report);
  try {
    fs.writeFileSync(path.join(store.DATA_DIR, `合并备份-${Date.now()}.json`), JSON.stringify(backup, null, 2));
  } catch {}

  j.stage = '完成';
  return { addedSongs, deletedLists, sorted, failed, reportPath: file };
}

module.exports = { normName, hasGenericTail, buildPreview, execute, loadPlan };
