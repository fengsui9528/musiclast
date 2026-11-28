# musiclast · 歌单体检 & 歌单整理

四个自用的小工具，治「歌单乱、缺歌、找不到版本」这几种慢性病。酷狗和 QQ 音乐各一套：

| 工具 | 干什么 | 技术栈 | 默认端口 |
|---|---|---|---|
| [`kugou-checkup`](kugou-checkup) | 酷狗歌单体检：拉出歌手的全部作品，和歌单逐首比对，告诉你缺哪几首正式作品、哪些是原唱现场、哪些是翻唱现场、歌单里混进了哪些野歌 | Node.js ≥18 | 8890 |
| [`qq-checkup`](qq-checkup) | QQ 音乐歌单体检：同一套体检逻辑，跑在 QQ 音乐账号上 | Node.js ≥20 | 8892（内嵌上游 8891） |
| [`kugou-organizer`](kugou-organizer) | 酷狗歌单整理：扫描同名不同版本、合并重复、按规则排序、跨歌单搬歌、清理杂项 | Node.js ≥18 + Express | 8893 |
| [`qq-organizer`](qq-organizer) | QQ 音乐歌单整理：一键整理全部、版本统一、搬歌，任务带进度/暂停/停止 | Python ≥3.10 | 8894 |

页面长这样：

![首页](screenshots/home.png)

## 体检是怎么算的

1. 用歌单名去搜歌手（搜不到精确同名歌手时，退化成「歌单里出现次数最多的歌手」）。
2. 拉这个歌手的全部单曲音频 + 全部专辑曲目，按歌名归一化后建索引。
3. 每个音频分类成 `正式作品 / 原唱现场 / 翻唱现场 / 非歌曲`，你的歌单里的每首歌也同样分类。
4. 差集就是「缺的」：缺正式作品、缺原唱现场、缺翻唱现场；歌单里有但歌手作品里没有的就是「野歌」。

分类规则（歌名归一化、现场/翻唱识别、垃圾音源过滤）是这套代码里最值钱的部分，单独写在 [docs/classify-rules.md](docs/classify-rules.md)。

## 一人一号，按设备隔离

四个工具都支持「每台设备登录自己的账号」：

- 浏览器生成一个设备 id 存 localStorage，请求带 `x-mk-device` 头；
- 服务端按设备存登录态（`data/sessions.json` / `data/dev/<设备id>/`），任务也按设备隔离；
- 服务器上**不保留任何公共账号**，不登录就只看到登录页；
- 酷狗支持「扫码 / 短信验证码」，QQ 音乐支持「QQ音乐 App / 手机 QQ / 微信」三种扫码。

## 快速开始

```bash
# 酷狗体检
cd kugou-checkup && npm install && PORT=8890 node server.js

# QQ 体检（需要 node ≥20；会在同进程内起上游 qq-music-api）
cd qq-checkup && npm install && PORT=8892 node server.js

# 酷狗整理
cd kugou-organizer && npm install && PORT=8893 node server.js

# QQ 整理
cd qq-organizer && python -m venv venv && ./venv/bin/pip install -r requirements.txt && PORT=8894 ./venv/bin/python main.py
```

然后浏览器打开 `http://127.0.0.1:8890/` 之类的地址，扫码登录即可。

首次启动会自动生成 `data/fingerprint.json`（只有设备指纹：guid / mid / dfid / webgl，**不含任何账号**），扫码拿到 key 靠它。删掉这个文件等于换了一台「新设备」，需要重新扫码。

## 部署

生产部署（systemd + nginx 反向代理 + 子路径）看 [docs/deploy.md](docs/deploy.md)，`scripts/` 里有现成的 service 单元和 nginx 示例。

## 架构

端口链、数据流、两个平台的接口签名方式见 [docs/architecture.md](docs/architecture.md)。

## 踩过的坑

`20017 登录身份失效`、`HTTP 405`、`歌曲数全是 0`、`专辑翻页翻不完`、`日文歌名被削成一个字`、`整理后歌单备注消失`…… 都记在 [docs/faq.md](docs/faq.md)。

## 免责声明

- 这些工具调用的是酷狗 / QQ 音乐的**非公开接口**，随时可能失效；仅供个人整理自己的歌单使用，请勿高频请求。
- 扫码登录拿到的凭证只保存在你部署的服务器上，请自己做好备份与访问控制（本项目默认只监听 `127.0.0.1`，靠 nginx 反代对外）。
- 「整理」是**破坏性操作**：会重写歌单顺序、删除重复项，QQ 音乐侧还会丢掉歌单备注，操作前请自己确认。

## License

本项目采用 **[CC BY-NC-SA 4.0](LICENSE)**（署名-非商业性使用-相同方式共享 4.0 国际）许可协议：

- **署名**：转载、修改、二次发布都要注明出处（本项目地址 + 作者）；
- **非商业**：不得用于商业目的——包括但不限于付费服务、广告变现、企业内部商业用途；
- **相同方式共享**：基于本项目的修改版，必须继续用 CC BY-NC-SA 4.0 发布。

完整法律文本见 [LICENSE](LICENSE)，中文说明见 [docs/license.md](docs/license.md)。
（GitHub 的 License 徽章可能显示为 “Other” 而不是 CC BY-NC-SA 4.0，这是它对 NC 系列协议识别不全，协议本身没变。）
