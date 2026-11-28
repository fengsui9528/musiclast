// 后台任务框架：所有耗时操作都跑成任务，前端只查进度
// 多设备版：任务按设备分桶，别人的任务既看不到也不会互相占坑
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const store = require('./store');

const byDev = new Map();
const KEEP = 30;

function bucket() {
  const d = store.currentDev();
  let m = byDev.get(d);
  if (!m) { m = new Map(); byDev.set(d, m); }
  return m;
}

// 对外仍是一个 Map 的样子（routes.js 里用 .get/.set/.values/.size）
const jobs = {
  get size() { return bucket().size; },
  get(id) { return bucket().get(id); },
  set(id, j) { bucket().set(id, j); },
  delete(id) { bucket().delete(id); },
  values() { return bucket().values(); },
  has(id) { return bucket().has(id); },
};

function pub(j) {
  return {
    id: j.id, kind: j.kind, title: j.title, stage: j.stage,
    running: j.running, paused: j.paused, stopped: j.stopped,
    total: j.total, done: j.done, fail: j.fail, skip: j.skip,
    current: j.current, error: j.error, finishedAt: j.finishedAt, startedAt: j.startedAt,
    log: j.log.slice(-40),
    result: j.result,
  };
}

function runningJob() {
  for (const j of jobs.values()) if (j.running) return j;
  return null;
}

function createJob(kind, title, opts = {}) {
  const id = kind + '-' + Date.now().toString(36);
  const j = {
    id, kind, title,
    stage: '准备中', running: true, paused: false, stopped: false,
    total: opts.total || 0, done: 0, fail: 0, skip: 0,
    current: '', error: '', result: null,
    startedAt: Date.now(), finishedAt: 0,
    log: [],
    // 内部字段
    _cancel: false,
  };
  jobs.set(id, j);
  // 只留最近 30 个
  if (jobs.size > KEEP) {
    const old = [...jobs.values()].filter((x) => !x.running).sort((a, b) => a.startedAt - b.startedAt);
    for (const o of old.slice(0, jobs.size - KEEP)) jobs.delete(o.id);
  }
  return j;
}

function log(j, msg) {
  j.log.push(`${new Date().toLocaleTimeString('zh-CN')} ${msg}`);
  if (j.log.length > 200) j.log.splice(0, j.log.length - 200);
}

class Stopped extends Error {
  constructor() { super('已停止'); this.name = 'Stopped'; }
}

// 每个工作单元前调用：处理暂停/停止
async function checkpoint(j) {
  while (j.paused && !j.stopped) await sleep(300);
  if (j.stopped) throw new Stopped();
}

function stop(j) {
  j.stopped = true;
  j.stage = '正在停止…';
  log(j, '收到停止指令');
}

function pause(j) {
  if (!j.running) return;
  j.paused = true;
  j.stage = '已暂停';
}

function resume(j) {
  if (!j.running) return;
  j.paused = false;
  j.stage = j.stage === '已暂停' ? '继续' : j.stage;
}

// 启动任务：fn 是 async (job) => result
function run(j, fn) {
  Promise.resolve()
    .then(() => fn(j))
    .then((result) => {
      if (result !== undefined) j.result = result;
      j.stage = j.stopped ? '已停止' : '完成';
    })
    .catch((e) => {
      if (e && e.name === 'Stopped') {
        j.stage = '已停止';
        log(j, '任务已停止');
      } else {
        j.stage = '出错';
        j.error = (e && e.message) || String(e);
        log(j, '出错：' + j.error);
      }
    })
    .finally(() => {
      j.running = false;
      j.paused = false;
      j.finishedAt = Date.now();
    });
}

module.exports = { jobs, pub, runningJob, createJob, log, checkpoint, stop, pause, resume, run, Stopped, sleep };
