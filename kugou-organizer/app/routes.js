// HTTP 接口
const express = require('express');
const router = express.Router();

const kg = require('../core');
const store = require('./store');
const J = require('./jobs');
const sorter = require('./sort');
const dupes = require('./dupes');
const merge = require('./merge');
const importer = require('./importer');

const R = (fn) => (req, res) => {
  Promise.resolve(fn(req, res)).catch((e) => {
    if (!res.headersSent) res.status(e.status || 500).json({ error: (e && e.message) || String(e) });
  });
};

function needLogin() {
  const c = store.getCookie();
  if (!c) {
    const e = new Error('还没登录，先扫码或验证码登录');
    e.status = 401;
    throw e;
  }
  return c;
}

// 同一时间只跑一个任务，避免把接口限流打死
function startJob(kind, title, fn, opts) {
  const busy = J.runningJob();
  if (busy) {
    const e = new Error(`已有任务在跑：${busy.title}（${busy.done}/${busy.total}），等它结束或先停止`);
    e.status = 409;
    throw e;
  }
  const j = J.createJob(kind, title, opts);
  J.run(j, fn);
  return j;
}

// ===== 登录 =====
router.get('/status', R(async (req, res) => {
  const c = store.getCookie();
  res.json({ loggedIn: !!c, userid: c ? String(c.userid || '') : '' });
}));

router.post('/logout', R(async (req, res) => {
  store.clearCookie();
  res.json({ ok: true });
}));

// 二维码按设备各存一份：两台设备同时点登录不会抢同一张码
const qrCaches = new Map();
const qrCacheOf = () => {
  const d = store.currentDev();
  let c = qrCaches.get(d);
  if (!c) { c = { key: '', img: '', at: 0 }; qrCaches.set(d, c); }
  return c;
};
router.get('/login/qr', R(async (req, res) => {
  const qc = qrCacheOf();
  if (qc.key && Date.now() - qc.at < 100000) {
    return res.json({ key: qc.key, qr: qc.img, cached: true });
  }
  const key = await kg.qrKey(store.getDevice());
  if (!key) throw new Error('拿不到二维码，稍后再试');
  const img = await kg.qrImage(key);
  qc.key = key; qc.img = img; qc.at = Date.now();
  res.json({ key, qr: img });
}));

router.get('/login/check', R(async (req, res) => {
  const qc = qrCacheOf();
  const key = String(req.query.key || qc.key || '');
  if (!key) return res.json({ status: 1 });
  const device = store.getDevice();
  const r = await kg.qrCheck(key, device);
  const body = r && r.body;
  const status = body && body.data && body.data.status;
  if (Number(status) === 4) {
    const cookie = { ...device };
    (r.cookie || []).forEach((c) => {
      const i = c.indexOf('=');
      if (i > 0) cookie[c.slice(0, i)] = c.slice(i + 1);
    });
    // 扫码拿到的 token 有时作用域不全，再刷一次换成标准 token（补齐 t1）
    try {
      await kg.refreshToken({ cookie });
    } catch (e) {
      console.log('[登录] token 刷新失败（不影响登录）：' + e.message);
    }
    store.saveCookie(cookie);
    store.saveDevice({ ...device, ...cookie });
    qc.key = ''; qc.img = ''; qc.at = 0;
    return res.json({ status: 4, userid: cookie.userid });
  }
  res.json({ status });
}));

router.post('/login/send-code', R(async (req, res) => {
  const mobile = String(req.body.mobile || '').trim();
  if (!/^1\d{10}$/.test(mobile)) throw new Error('手机号不对');
  const r = await kg.sendCode(mobile, store.getDevice());
  res.json(r.body || {});
}));

router.post('/login/phone', R(async (req, res) => {
  const mobile = String(req.body.mobile || '').trim();
  const code = String(req.body.code || '').trim();
  if (!/^1\d{10}$/.test(mobile)) throw new Error('手机号不对');
  if (!code) throw new Error('验证码没填');
  const device = store.getDevice();
  const r = await kg.phoneLogin(mobile, code, device);
  const body = (r && r.body) || {};
  if (body.status == 1 || (body.data && body.data.token)) {
    const cookie = { ...device };
    (r.cookie || []).forEach((c) => {
      const i = c.indexOf('=');
      if (i > 0) cookie[c.slice(0, i)] = c.slice(i + 1);
    });
    store.saveCookie(cookie);
    store.saveDevice({ ...device, ...cookie });
    return res.json({ ok: true, userid: cookie.userid || '' });
  }
  throw new Error(body.errmsg || body.error_msg || '登录失败，验证码可能过期');
}));

// ===== 歌单 =====
router.get('/playlists', R(async (req, res) => {
  const cookie = needLogin();
  const list = await kg.listPlaylists(cookie);
  res.json({ list, total: list.length });
}));

router.get('/tracks/:listid', R(async (req, res) => {
  const cookie = needLogin();
  const listid = Number(req.params.listid);
  const type = Number(req.query.type || 0);
  const name = String(req.query.name || '');
  const wantSorted = String(req.query.sorted || '') === '1';

  const { tracks, listVer } = await kg.listTracks(cookie, listid, type);
  if (!wantSorted) {
    return res.json({ listid, listVer, total: tracks.length, tracks });
  }
  const pv = sorter.preview(tracks, name);
  res.json({ listid, listVer, total: tracks.length, ...pv });
}));

router.post('/delete', R(async (req, res) => {
  const cookie = needLogin();
  const { listid, type, listVer, fileids } = req.body || {};
  if (!Array.isArray(fileids) || !fileids.length) throw new Error('没选歌');
  const r = await kg.deleteTracks(cookie, Number(listid), Number(type || 0), Number(listVer || 0), fileids);
  res.json({ ok: true, result: r });
}));

router.get('/other/playlists/:userid', R(async (req, res) => {
  const cookie = needLogin();
  const list = await kg.otherPlaylists(cookie, String(req.params.userid || '').trim());
  res.json({ userid: req.params.userid, list, total: list.length });
}));

router.get('/other/tracks/:gid', R(async (req, res) => {
  const cookie = needLogin();
  const tracks = await kg.otherTracks(cookie, req.params.gid, {});
  res.json({ gid: req.params.gid, tracks, total: tracks.length });
}));

// ===== 设置 =====
router.get('/settings', (req, res) => res.json({ gap: kg.getGap() }));
router.post('/settings', (req, res) => {
  const gap = Number((req.body || {}).gap);
  if (gap) kg.setGap(gap);
  res.json({ gap: kg.getGap() });
});

// ===== 任务：整理 =====
async function sortOnePlaylist(j, cookie, pl) {
  const r = await dupes.getTracksCached(j, cookie, { ...pl, list_ver: pl.list_ver || pl.listVer || 0 });
  if (r.tracks.length < 2) return { ok: true, skipped: true, reason: '不足2首' };
  const sorted = sorter.sortSongs(r.tracks, pl.name);
  await kg.sortTracks(cookie, pl.listid, pl.type, r.listVer, sorted);
  store.clearCache(pl.listid);
  return { ok: true, count: sorted.length, det: sorted.ownInfo, cached: !!r.cached };
}

router.post('/job/sort-one', R(async (req, res) => {
  const cookie = needLogin();
  const { listid, type, name } = req.body || {};
  const pl = { listid: Number(listid), type: Number(type || 0), name: String(name || '') };
  const j = startJob('sort-one', `整理「${pl.name}」`, async (job) => {
    job.stage = '读取歌单';
    job.total = 1;
    const r = await sortOnePlaylist(job, cookie, pl);
    job.done = 1;
    job.current = pl.name;
    job.stage = r.skipped ? '跳过' : '已写入';
    J.log(job, r.skipped ? '歌曲太少，跳过' : `已重排 ${r.count} 首（本命 ${r.det.enabled ? '已识别' : '未识别'}）`);
    return r;
  });
  res.json({ jobId: j.id, total: 1 });
}));

router.post('/job/sort-all', R(async (req, res) => {
  const cookie = needLogin();
  const only = Array.isArray((req.body || {}).listids) ? req.body.listids.map(Number) : null;

  const j = startJob('sort-all', '一键整理全部歌单', async (job) => {
    job.stage = '拉取歌单列表';
    const all = await kg.listPlaylists(cookie);
    let targets = all.filter((p) => p.type === 0 && !p.is_def && p.count > 0);
    if (only && only.length) targets = targets.filter((p) => only.includes(p.listid));
    job.total = targets.length;
    job.stage = '逐个整理';

    let ok = 0, skip = 0;
    for (const pl of targets) {
      await J.checkpoint(job);
      job.current = pl.name;
      try {
        const r = await sortOnePlaylist(job, cookie, pl);
        if (r.skipped) { skip++; J.log(job, `${pl.name}：跳过`); }
        else { ok++; J.log(job, `${pl.name}：已重排 ${r.count} 首`); }
      } catch (e) {
        job.fail++;
        J.log(job, `${pl.name}：失败 ${e.message}`);
      }
      job.done++;
    }
    job.stage = '完成';
    return { ok, skip, fail: job.fail, total: targets.length };
  }, { total: 0 });

  res.json({ jobId: j.id });
}));

// ===== 任务：版本统一 =====
router.post('/job/scan', R(async (req, res) => {
  const cookie = needLogin();
  const j = startJob('scan', '扫描重复版本', async (job) => {
    const result = await dupes.scan(job, cookie);
    J.log(job, `扫完：${result.summary.lists} 个歌单、${result.summary.songs} 首、同名不同版本 ${result.summary.dupeGroups} 组`);
    return result;
  });
  res.json({ jobId: j.id });
}));

router.get('/scan', R(async (req, res) => {
  const s = dupes.loadScan();
  if (!s) return res.json({ empty: true });
  res.json({ empty: false, ...dupes.publicScan(s) });
}));

router.post('/scan/plan', R(async (req, res) => {
  const s = dupes.loadScan();
  if (!s) throw new Error('没有扫描结果，请先重新扫描');
  const selections = (req.body || {}).selections || {};
  const plans = dupes.buildPlans(s, selections);
  const addCount = plans.filter((p) => p.add).length;
  const delCount = plans.reduce((n, p) => n + p.del.length, 0);
  res.json({ plans: plans.length, addCount, delCount, groups: Object.keys(selections).length });
}));

router.post('/job/exchange', R(async (req, res) => {
  const cookie = needLogin();
  const selections = (req.body || {}).selections || {};
  if (!Object.keys(selections).length) throw new Error('还没选要保留哪个版本');

  const j = startJob('exchange', '执行版本统一', async (job) =>
    dupes.execute(job, cookie, selections)
  );
  res.json({ jobId: j.id });
}));

// ===== 任务：搬歌 =====
router.post('/job/import', R(async (req, res) => {
  const cookie = needLogin();
  const body = req.body || {};
  const sources = Array.isArray(body.sources) ? body.sources.filter((s) => s && s.gid) : [];
  if (!sources.length) throw new Error('没选要搬的歌单');
  if (body.mode === 'exist' && !Number(body.targetListid)) throw new Error('没选要并进哪个歌单');

  const title = `搬歌 ${sources.length} 个歌单`;
  const j = startJob('import', title, async (job) =>
    importer.run(job, cookie, {
      userid: body.userid,
      sources,
      mode: body.mode,
      targetListid: body.targetListid,
      prefix: body.prefix,
    })
  );
  res.json({ jobId: j.id });
}));

// ===== 指定替换：搜歌 -> 预览 -> 全库替换 =====
router.post('/replace/search', R(async (req, res) => {
  const cookie = needLogin();
  const kw = String((req.body || {}).keyword || '').trim();
  if (!kw) throw new Error('先输入歌名');
  const list = await kg.search(cookie, kw, 1, 20);
  res.json({ list });
}));

router.post('/job/replace-preview', R(async (req, res) => {
  const cookie = needLogin();
  const target = (req.body || {}).target || {};
  if (!target.hash) throw new Error('先选一个版本');
  const skipOff = !!(req.body || {}).skipOff;
  const j = startJob('replace-preview', '查找全库同名歌', async (job) =>
    dupes.buildTargetPlan(job, cookie, target, { skipOff })
  );
  res.json({ jobId: j.id });
}));

router.post('/job/replace-all', R(async (req, res) => {
  const cookie = needLogin();
  const plan = dupes.loadTargetPlan();
  if (!plan) throw new Error('没有预览结果，先点预览');
  const j = startJob('replace-all', '执行指定替换', async (job) =>
    dupes.executeTarget(job, cookie)
  );
  res.json({ jobId: j.id });
}));

router.get('/replace/plan', R(async (req, res) => {
  const p = dupes.loadTargetPlan();
  if (!p) return res.json({ empty: true });
  res.json({
    empty: false,
    target: p.target,
    found: p.found,
    addCount: p.addCount,
    delCount: p.delCount,
    skipped: p.skipped || 0,
    skipDetail: p.skipDetail || [],
    diffCount: p.diffCount || 0,
    diffDetail: p.diffDetail || [],
    skipOff: !!p.skipOff,
    lists: p.lists.map((l) => ({ listName: l.listName, add: l.add ? 1 : 0, delCount: l.del.length })),
  });
}));

// ===== 同名歌单合并 =====
router.post('/job/merge-preview', R(async (req, res) => {
  const cookie = needLogin();
  const j = startJob('merge-preview', '查找同名歌单', async (job) => merge.buildPreview(job, cookie));
  res.json({ jobId: j.id });
}));

router.post('/job/merge-all', R(async (req, res) => {
  const cookie = needLogin();
  const keys = (req.body || {}).keys || null;
  const j = startJob('merge-all', '合并同名歌单', async (job) => merge.execute(job, cookie, keys));
  res.json({ jobId: j.id });
}));

router.get('/merge/plan', R(async (req, res) => {
  const p = merge.loadPlan();
  if (!p || !p.groups || !p.groups.length) return res.json({ empty: true });
  res.json({
    empty: false,
    totalAdd: p.totalAdd,
    totalDelete: p.totalDelete,
    groups: p.groups.map((g) => ({
      key: g.key, name: g.name, keeper: g.keeper, others: g.others,
      addCount: g.addCount, deleteCount: g.deleteCount, finalCount: g.finalCount,
    })),
  });
}));

// ===== 任务查询/控制 =====
router.get('/jobs', (req, res) => {
  const list = [...J.jobs.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, 10).map(J.pub);
  res.json({ list });
});

router.get('/job/:id', (req, res) => {
  const j = J.jobs.get(req.params.id);
  if (!j) return res.status(404).json({ error: '任务不存在' });
  res.json(J.pub(j));
});

router.post('/job/:id/stop', (req, res) => {
  const j = J.jobs.get(req.params.id);
  if (!j) return res.status(404).json({ error: '任务不存在' });
  J.stop(j);
  res.json(J.pub(j));
});

router.post('/job/:id/pause', (req, res) => {
  const j = J.jobs.get(req.params.id);
  if (!j) return res.status(404).json({ error: '任务不存在' });
  J.pause(j);
  res.json(J.pub(j));
});

router.post('/job/:id/resume', (req, res) => {
  const j = J.jobs.get(req.params.id);
  if (!j) return res.status(404).json({ error: '任务不存在' });
  J.resume(j);
  res.json(J.pub(j));
});

// 错误统一处理
router.use((err, req, res, next) => {
  const code = err.status || 500;
  if (!res.headersSent) res.status(code).json({ error: err.message });
});

module.exports = router;
