# 架构

## 端口与调用链

```
浏览器
  ↓ nginx（一个域名，四条 location 前缀）
  ├─ /kugoumusiclast/ → 127.0.0.1:8890   kugou-checkup     (Node)
  ├─ /qqmusiclast/    → 127.0.0.1:8892   qq-checkup        (Node，内部再拉 8891)
  │                        └→ 127.0.0.1:8891  @yakult-green-tea/qq-music-api（同进程）
  ├─ /kuguzhengli/    → 127.0.0.1:8893   kugou-organizer   (Node + Express)
  └─ /qqzhengli/      → 127.0.0.1:8894   qq-organizer      (Python，标准库 http.server)
```

四个服务默认都只监听 `127.0.0.1`，不直接暴露公网；前端所有请求走同源相对路径，因此子路径部署不需要改 JS（前端用 `location.pathname` 推导 API 前缀）。

## 目录

```
kugou-checkup/
  server.js            HTTP 服务：路由 / 设备会话 / 任务 / 导出
  core/                酷狗接口库（扫码登录、歌单读写、歌手作品、搜索）
  core/artist.js       歌名归一化 + 分类（正式/现场/翻唱/非歌曲）★
  core/checkup.js      单歌单体检：拉作品 → 建索引 → 比对 → 出差异
  public/index.html    单文件前端

kugou-organizer/
  server.js            Express 服务 + 设备上下文中间件
  app/store.js         按设备分目录存登录态（AsyncLocalStorage）
  app/jobs.js          按设备分桶的任务表
  app/routes.js        HTTP 路由
  app/dupes.js         同名不同版本扫描 / 合并
  app/merge.js         同名歌单合并
  app/sort.js          按规则排序
  app/importer.js      跨歌单搬歌
  core/                与 kugou-checkup 同一套酷狗接口库
  public/index.html    单文件前端

qq-checkup/
  server.js            对外 8892，同进程 require 上游起 8891
  lib/qq.js            上游接口的薄封装（节流、错误归一化）
  lib/checkup.js       与酷狗同构的体检
  lib/classify.js      与 core/artist.js 同一套分类规则 ★
  public/index.html    单文件前端

qq-organizer/
  main.py              单文件：HTTP 服务 + 会话 + 任务 + 扫描/整理/搬歌
  web/index.html       单文件前端
```

## 登录态与设备隔离

| 项目 | 设备 id 来源 | 凭证落盘 | 任务隔离 |
|---|---|---|---|
| kugou-checkup | 头 `x-mk-device`（也接受 `?dev=`） | `data/sessions.json`（设备 → cookie）+ `data/fingerprint.json`（设备指纹 6 个字段，全局共用） | `jobs` Map，按设备 |
| qq-checkup | 同上 | `data/sessions.json`（设备 → 上游 `qqmusic_session` token） | `jobs` Map，按设备 |
| kugou-organizer | 同上，非法值退化成 `local` | `data/dev/<设备id>/cookie.json`、`device.json`、`cache/`、`reports/` | `app/jobs.js` 按设备分桶 |
| qq-organizer | 同上 | `data/dev/<设备id>/credential.json` | `JOBS` 字典 + `dev` 字段 |

几个约定：

- `x-mk-device` 只允许 `[A-Za-z0-9_-]{6,80}`，其它一律当匿名；
- 浏览器把设备 id 存在 localStorage 的 `mk_dev`，没有就生成一个；
- 服务器上没有任何「公共账号」，无 session 一律 401 + `needLogin: true`，前端据此弹登录；
- 酷狗的**设备指纹**（`KUGOU_API_GUID/MID/DEV/MAC/WEBGL` + `dfid`）是全局共用的：它决定了接口签名，跟账号无关；用户 token 才是按设备的。

## 请求签名

### 酷狗

- 普通接口：`core/util/request.js` 的 `createRequest` 注入 `dfid / mid / uuid / appid / clientver / clienttime` 和 `kg-*` 头。
- 云歌单接口：`createCloudRequest`，`key = MD5(appid + appkey + clientver + clienttime)`，`p = Hex(RSA({aes, uid, token}))`，body 走 AES-CBC，`x-router: cloudlist.service.kugou.com`。
- **平台 appid 是关键**：标准版 `1005`、概念版 `3116`。token 与 appid 绑定，用 App 身份（1001）签出的 token 调云歌单接口一律 `error_code=20017`。所以扫码查询（`login_qr_check`）必须用平台 appid，而不是 App appid —— 这是本项目最容易踩的一个坑，详见 [faq](faq.md#20017)。

### QQ 音乐

全部委托给 [`@yakult-green-tea/qq-music-api`](https://www.npmjs.com/package/@yakult-green-tea/qq-music-api)（手机 QQ / 微信 / QQ音乐 App 三通道扫码登录，自带会话持久化）。我们的 `lib/qq.js` 只做：会话头透传、节流（默认 260ms 间隔）、字段归一化。

用到的主要上游接口：

| 用途 | 接口 |
|---|---|
| 出码 / 查状态 | `GET /login/qr/key`、`/login/qr/create`、`/login/qr/check` |
| 我的歌单 | `GET /user/playlist`（字段 `dirId / dirName / tid / songNum`） |
| 歌单曲目 | `GET /user/playlist-detail?tid=&dirid=&offset=&limit=` |
| 写自建歌单 | `POST /user/playlist/tracks {tid, op:'add', songs:[{id,type:0}]}`（仅 `dirId < 200`） |
| 写「我喜欢」 | `POST /user/song/like/batch {songs:[{id,mid,type:0}], liked:true}` |
| 歌手作品 | `GET /getSingerHotsong?singermid=&limit=&page=`、`GET /getSingerAlbum?singermid=&limit=&page=` |
| 同名版本 | `GET /song/versions?mid=<songmid>` |
| 搜索 | `GET /search?keyword=&type=song|singer|album|playlist` |

> 注意：歌手接口的参数必须走 query；路径式（`/getSingerAlbum/:singermid`）会返回 `{"response":"no singermid"}`。

## 体检的数据流

```
歌单（listid/tid） ──读取全部曲目──▶ 每首歌：名字 + 歌手 + 时长 + album
        │
        └─ 用歌单名搜歌手 ──▶ 歌手页单曲（全部分页）+ 全部专辑曲目
                                   │
                                   ├─ 分类：正式 / 原唱现场 / 翻唱现场 / 非歌曲
                                   └─ 以 keyOf(歌名) 建索引（同 key 取最优一条）
                                                        │
歌单曲目同样分类、同样取 key ──比对──▶ 差异
                                        ├─ missing.studio    缺的正式作品
                                        ├─ missing.liveOwn   缺的原唱现场
                                        ├─ missing.liveCover 缺的翻唱现场
                                        └─ extra             歌单里的野歌
```

`unique` 是去重后的作品口径：`all = studio + live + junkSources`（垃圾音源单独计数，不参与缺歌）。

## 任务模型

四个服务的任务都是「进程内单例 + 按设备隔离」：同一设备同一时间只能跑一个任务（再提交返回 409），不同设备互不影响；服务重启即清空任务和结果（重新体检即可）。结果不落盘（除了 `kugou-organizer` 的扫描快照 `scan-latest.json`）。
