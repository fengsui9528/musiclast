# FAQ / 踩坑记录

都是真实遇到过、修好了的问题，按症状索引。

---

## <a id="20017"></a>`20017 登录身份失效`（扫码成功但立刻掉登录态）

**现象**：扫码显示成功，页面右上角闪一下「已登录」，紧接着弹「登录已失效」，`data/sessions.json` 变成 `{}`。

**原因**：酷狗的 token 与**签发它的平台 appid** 绑定。云歌单接口用的是标准版 appid `1005`，而扫码查询接口如果用 App appid `1001` 签发 token，这个 token 调 `/v7/get_all_list` 一律返回 `error_code=20017`。前端把 20017 当「登录失效」处理，于是自动登出，看起来就像「瞬间掉登录态」。

**修法**：`core/module/login_qr_check.js` 的 `params.appid` 用平台 appid（`core/util` 导出的那个，标准版 1005 / 概念版 3116），不要硬编码 1001；`login_qr_key.js` 里**出码**用 `1001`（App 身份，1014 会被云歌单接口拒），但 `qrcode_txt` 里插的是平台 appid —— 两处别搞混。

另外扫码拿到凭证后，登录流程里要顺手做两件事，失败就别写 session、直接把错误透给前端：

```js
await kg.refreshToken({ cookie: ck }).catch(() => false);   // 补齐 t1
const probe = await kg.probeLogin(ck);                      // 真的能用吗
if (!probe.ok) return json(502, { ok: false, error: `酷狗拒绝读取歌单（${probe.code}）` });
```

---

## <a id="sms"></a>手机验证码「发了但收不到」

**原因**：`/captcha/sent` 返回 `status: 1` 只代表**请求被接受**，酷狗可能因为风控根本不发短信；有时直接返回 `20028`（要求滑块验证）。

**修法**：不要把 `status: 1` 当成功就完事——前端要能把真实状态码显示出来（本项目在登录弹窗里放了一条红色错误条），`20028` 时提示「改用扫码登录」。短信通道能不能用取决于酷狗风控，扫码始终是主路径。

---

## <a id="device-bootstrap"></a>`Unable to start QR login` / `failureStage: device-bootstrap`

**原因**：给 systemd 单元加了 `IPAddressAllow=localhost` + `IPAddressDeny=any` 想「只允许本机访问」，结果把**出站**也掐断了。QQ 音乐要访问 `api.tencentmusic.com` 初始化设备指纹（QIMEI），连不上就起不了扫码。

**修法**：删掉那两个指令，改用 iptables 只挡入站：

```bash
iptables -C INPUT -p tcp --dport 8891 ! -s 127.0.0.1 -j DROP 2>/dev/null ||
iptables -I INPUT 1 -p tcp --dport 8891 ! -s 127.0.0.1 -j DROP
```

---

## <a id="405"></a>QQ 侧 `HTTP 405`

**原因**：上游 `@yakult-green-tea/qq-music-api` 的 `POST /user/playlist/tracks` 只接受 POST（GET 直接 405）；而**读**歌单曲目要用 `GET /user/playlist-detail`，不是 `/user/playlist/tracks`。

**修法**：读用 `playlist-detail?tid=&dirid=&offset=&limit=`，写用 POST `playlist/tracks`，两边别混。

---

## <a id="songnum"></a>QQ 歌单列表「歌曲数全是 0」

**原因**：`/user/playlist` 返回的字段是 `songNum`，代码里认的是 `songcnt / songCount / song_cnt`。

**修法**：`Number(x.count || x.songNum || x.songcnt || x.songCount || x.song_cnt || 0)`。

---

## <a id="album-page"></a>专辑翻页翻不完（同一张专辑反复出现，体检跑十几分钟）

**原因**：`/getSingerAlbum` 的 `page` 参数其实是 **begin 偏移**，按「页码」用会导致每页重复返回同一批。

**修法**：`begin += limit` 递增，按 `albumMid` 去重，返回条数 `< limit` 就停。

---

## <a id="kana"></a>「日文歌只看见一首」

**原因**：`cleanTitle` / `keyOf` 里「只留中文主体」把假名全剥掉，`愛にゆこう` 和 `愛の奇蹟` 都变成 key「爱」，`君が僕の歌を聴いたら` 和 `君の知らない空へ` 都变成「君」，不同歌互相吞并。

**修法**：`cleanTitle` 里「含假名直接返回」要放在收敛规则**之前**；`keyOf` 对含假名或含拉丁字母的名字用 `normName` 而不是 `cjkOnly`。详见 [classify-rules](classify-rules.md#反例都是踩过的坑别再退回去)。

---

## <a id="dupdellost"></a>整理器日志刷「已删旧版 0 首」

**原因**：扫描时把文件位置记进 `locations` 只存了 `fileid`，没存 `songid`；生成删除计划时 `songid: 0`，执行处 `[... if x["songid"]]` 永远过滤成空 → 只加新的，从不删旧的。

**修法**：扫描时同时记 `songid` / `songtype`；执行前用当前歌单的 `fileid → 曲目` 映射兜底解析；解析不出来就记一条「有 N 首旧版没拿到 songid、没删掉，建议重新扫描」。

---

## <a id="note"></a>整理之后歌单备注（简介）全没了

QQ 音乐侧「重写歌单曲目」会连带清空歌单备注，这是接口行为，不是 bug。整理器在四个视图顶部都放了红条警告，执行前的 confirm 里也重复了一遍。**改动前先把备注复制到别处。**

---

## <a id="subpath"></a>部署到子路径后页面报「返回格式异常」/ 接口打到站点根

**原因**：前端用相对路径 `api/...` 请求，在 `/kuguzhengli/` 这种子路径下会解析错。

**修法**：前端统一 `const API_BASE = location.pathname.replace(/\/+$/, '')`，请求走 `fetch(API_BASE + '/api' + path)`。nginx 用 `location /kuguzhengli/ { proxy_pass http://127.0.0.1:8893/; }`（结尾带斜杠，去掉前缀）。

---

## <a id="job404"></a>QQ 整理器任务进度不显示，一点就消失

**原因**：`/api/job/<id>` 里先 `if len(parts) == 2: j = JOBS.get(parts[1])`，紧跟着 `if j is not None and j.get("dev") != dev: ...`，自己的任务条件为假整段被跳过，`return` 写在后面永远走不到 → 自己查自己的任务也 404，前端第一次轮询就停表。

**修法**：判空和归属检查先做，`return` 放在前面：

```python
if len(parts) >= 2:
    j = JOBS.get(parts[1])
    if j is None or j.get("dev") != dev_id():
        raise ApiError("任务不存在", 404)
    if len(parts) == 2:
        return self._send(200, pub_job(j))
    # stop / pause / resume …
```

---

## 接口调试备忘

- 四个服务的 POST 都有同源校验，`curl` 调要带 `-H "Host: your.domain" -H "Origin: https://your.domain"`，否则 `{"ok":false,"error":"非法来源"}`。
- PowerShell 里 `curl -d '{"a":1}'` 的 JSON 容易被吃掉，用 `--data-binary "@body.json"` 最稳。
- 服务重启会清空内存里的任务和结果，调试体检前先重新提交一次任务。
- 改 `core/artist.js` 这种规则文件后，`node --check` 通过不代表规则对；用真歌手跑一遍看四个计数（`junkSources / studio / live / missing.studio`）才算验证过。
