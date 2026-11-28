// 搬歌：对方的公开歌单 → 自己的歌单（可新建，可并进已有的）
const kg = require('../core');
const store = require('./store');
const { checkpoint, log } = require('./jobs');

async function run(j, cookie, opts) {
  const sources = Array.isArray(opts.sources) ? opts.sources : [];
  const mode = opts.mode === 'exist' ? 'exist' : 'new';
  const fixedTarget = Number(opts.targetListid || 0);
  const prefix = String(opts.prefix || '');

  j.stage = '读取对方歌单';
  j.total = sources.reduce((n, s) => n + (Number(s.count) || 0), 0) || sources.length;

  let added = 0, skipped = 0, failedSongs = 0;
  const report = [
    `搬歌 ${new Date().toLocaleString('zh-CN')}`,
    `对方账号：${opts.userid || '-'}`,
    `目标方式：${mode === 'new' ? '每个歌单新建同名歌单' : '并入已有歌单（listid=' + fixedTarget + '）'}`,
    '',
  ];
  const badLists = [];

  for (const src of sources) {
    await checkpoint(j);
    j.current = src.name || src.gid;
    j.stage = `读取「${src.name}」`;

    let tracks;
    try {
      tracks = await kg.otherTracks(cookie, src.gid, {
        onRetry: (label, why, n) => log(j, `${src.name}：${why}，第${n}次重试`),
      });
    } catch (e) {
      j.fail++;
      log(j, `跳过「${src.name}」：${e.message}`);
      badLists.push(`${src.name}：${e.message}`);
      report.push(`失败 ${src.name} | ${e.message}`);
      continue;
    }
    if (!tracks.length) {
      log(j, `「${src.name}」是空的，跳过`);
      report.push(`空   ${src.name}`);
      continue;
    }

    // 目标歌单
    let target = fixedTarget;
    if (mode === 'new') {
      try {
        target = await kg.createPlaylist(cookie, prefix + (src.name || '导入歌单'));
        log(j, `新建歌单「${prefix + src.name}」(listid=${target})`);
      } catch (e) {
        j.fail++;
        badLists.push(`${src.name}：建歌单失败 ${e.message}`);
        report.push(`失败 ${src.name} | 建歌单失败 ${e.message}`);
        continue;
      }
    }

    // 目标已有歌曲，用来去重
    const existing = new Set();
    try {
      const cur = await kg.listTracks(cookie, target, 0, {
        onRetry: (label, why, n) => log(j, `目标歌单：${why}，第${n}次重试`),
      });
      for (const t of cur.tracks) if (t.hash) existing.add(t.hash);
    } catch (e) {
      log(j, `读取目标歌单失败（按空列表处理）：${e.message}`);
    }

    const use = [];
    for (const t of tracks) {
      if (!t.hash) { skipped++; continue; }
      if (existing.has(t.hash)) { skipped++; continue; }
      existing.add(t.hash); // 同一批里重复的也只加一次
      use.push(t);
    }

    j.stage = `搬「${src.name}」：${use.length} 首`;
    let listAdded = 0;
    for (let i = 0; i < use.length; i += 100) {
      await checkpoint(j);
      const batch = use.slice(i, i + 100);
      try {
        await kg.addTracks(cookie, target, 0, batch);
        listAdded += batch.length;
        added += batch.length;
        log(j, `「${src.name}」已加 ${listAdded}/${use.length}`);
      } catch (e) {
        failedSongs += batch.length;
        j.fail++;
        log(j, `「${src.name}」一批 ${batch.length} 首加失败：${e.message}`);
        report.push(`加歌失败 ${src.name} | ${batch.length} 首 | ${e.message}`);
      }
      j.done += batch.length;
    }

    report.push(
      `OK   ${src.name} | 对方 ${tracks.length} 首 | 加入 ${listAdded} | 跳过(重复/无指纹) ${tracks.length - listAdded} | 目标 listid=${target}`
    );
  }

  report.push('', `合计：加入 ${added}，跳过 ${skipped}，失败 ${failedSongs}${badLists.length ? '，异常歌单 ' + badLists.length + ' 个' : ''}`);
  if (badLists.length) report.push('', '异常歌单：', ...badLists.map((x) => '- ' + x));
  const file = store.appendReport('搬歌结果', report);

  j.stage = '完成';
  return { added, skipped, failedSongs, badLists, reportPath: file };
}

module.exports = { run };
