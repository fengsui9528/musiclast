// 歌单整理器（多设备版）入口
// 本机直接打开 127.0.0.1:3457 仍按老办法用 data/ 根目录；
// 从服务器访问时前端会带 x-mk-device 头，数据落到 data/dev/<设备id>/，每台设备一份。
const express = require('express');
const path = require('path');
const store = require('./app/store');

const app = express();
const PORT = Number(process.env.PORT) || 3457;
const HOST = process.env.HOST || '127.0.0.1';

app.disable('x-powered-by');
app.use(express.json({ limit: '20mb' }));

// 设备隔离：所有后续处理都跑在该设备的上下文里
app.use((req, res, next) => {
  const raw = String(req.headers['x-mk-device'] || req.query.dev || '').trim();
  const dev = /^[A-Za-z0-9_-]{6,80}$/.test(raw) ? raw : 'local';
  res.setHeader('Cache-Control', 'no-store');
  store.runAs(dev, () => {
    // 每台设备第一次来就给它一份稳定的设备指纹（GUID/MID/dfid 等），
    // 否则云歌单接口会因为缺 mid 而拒绝请求。
    try { store.ensureDevice(); } catch (e) { console.error('[设备指纹]', e && e.message); }
    next();
  });
});

app.use(express.static(path.join(__dirname, 'public'), { etag: false, maxAge: 0 }));
app.use('/api', require('./app/routes'));

// 兜底：接口错误一律回 JSON，不让页面白屏
app.use('/api', (err, req, res, next) => {
  console.error('[接口错误]', err && err.message);
  if (!res.headersSent) res.status(err.status || 500).json({ error: (err && err.message) || '服务出错' });
});

process.on('unhandledRejection', (e) => {
  console.error('[未处理的异常]', e && e.message ? e.message : e);
});

// 单设备同一时间只跑一个任务：startJob 里用的是按设备分桶的 jobs，天然隔离

const server = app.listen(PORT, HOST, () => {
  console.log('');
  console.log('  歌单整理器已启动  http://' + HOST + ':' + PORT);
  console.log('');
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`端口 ${PORT} 被占用了。`);
  } else {
    console.error('启动失败：', e.message);
  }
  process.exit(1);
});
