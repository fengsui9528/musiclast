# 部署

以下命令以 Ubuntu 22.04 + nginx + systemd 为例，目录名按本仓库四个子项目。

## 1. 依赖

```bash
# Node.js 20（qq-checkup 要求 ≥20；其余 ≥18 即可）
curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
apt-get install -y nodejs nginx git

# Python 3.10+（qq-organizer）
apt-get install -y python3.10-venv python3-pip
```

> Ubuntu 22.04 默认没装 `python3.10-venv`，不装的话 `python -m venv` 会报 `ensurepip is not available`。

## 2. 放代码 + 装依赖

```bash
mkdir -p /root/musiclast && cd /root/musiclast
git clone https://github.com/fengsui9528/musiclast.git .

(cd kugou-checkup   && npm install --omit=dev)
(cd kugou-organizer && npm install --omit=dev)
(cd qq-checkup      && npm install --omit=dev)

cd qq-organizer
python3 -m venv venv
./venv/bin/pip install -r requirements.txt
cd ..
```

国内装 npm 依赖慢可以加 `--registry=https://registry.npmmirror.com`，Python 用 `-i https://pypi.tuna.tsinghua.edu.cn/simple`。

## 3. systemd

`scripts/systemd/` 下有四个现成单元，复制到 `/etc/systemd/system/` 后按需改路径：

```bash
cp scripts/systemd/*.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now mk-kugou-checkup mk-qq-checkup mk-kugou-organizer mk-qq-organizer
```

| 单元 | 端口 | 关键环境变量 |
|---|---|---|
| `mk-kugou-checkup.service` | 8890 | `PORT` |
| `mk-qq-checkup.service` | 8892 | `PORT`、`QQ_PORT`(8891)、`QQ_SESSION_SECRET`、`QQ_AUTH_SESSION_PATH` |
| `mk-kugou-organizer.service` | 8893 | `PORT` |
| `mk-qq-organizer.service` | 8894 | `PORT` |

`QQ_SESSION_SECRET` 必须固定（否则每次重启所有 QQ 会话失效）：

```bash
head -c 24 /dev/urandom | xxd -p -c 48   # 生成一个 48 位 hex 填进去
```

### 8891 别暴露

`qq-checkup` 内部会起上游 `qq-music-api`（8891），它没有额外鉴权，只应被本机的 8892 访问。用 iptables 挡掉外网：

```bash
iptables -C INPUT -p tcp --dport 8891 ! -s 127.0.0.1 -j DROP 2>/dev/null ||
iptables -I INPUT 1 -p tcp --dport 8891 ! -s 127.0.0.1 -j DROP
```

**不要**用 systemd 的 `IPAddressAllow=localhost` + `IPAddressDeny=any` 来做这件事：它连出站一起掐断，QQ 的设备指纹初始化（device-bootstrap，要访问腾讯的 `api.tencentmusic.com`）会直接超时，页面报 `Unable to start QR login`。这一点写进 [faq](faq.md#device-bootstrap)。

## 4. nginx

一份域名下四个子路径（`scripts/nginx.example.conf` 里有完整版）：

```nginx
location = /kugoumusiclast  { return 301 /kugoumusiclast/; }
location /kugoumusiclast/   { proxy_pass http://127.0.0.1:8890/; proxy_read_timeout 300s; }

location = /qqmusiclast     { return 301 /qqmusiclast/; }
location /qqmusiclast/      { proxy_pass http://127.0.0.1:8892/; proxy_read_timeout 300s; }

location = /kuguzhengli     { return 301 /kuguzhengli/; }
location /kuguzhengli/      { proxy_pass http://127.0.0.1:8893/; proxy_read_timeout 300s; }

location = /qqzhengli       { return 301 /qqzhengli/; }
location /qqzhengli/        { proxy_pass http://127.0.0.1:8894/; proxy_http_version 1.1; proxy_read_timeout 300s; }
```

`proxy_read_timeout` 给大一点：一次体检要拉几百上千条音频/专辑，慢的时候几分钟。

## 5. 反向代理与同源性

四个服务对 `POST` 都做了同源校验（比对 `Origin` / `Host`），所以：

- 通过域名访问时浏览器自动带对的头，正常；
- 用 `curl` 手动调接口时要自己带：`-H "Host: your.domain" -H "Origin: https://your.domain"`，否则返回 `{"ok":false,"error":"非法来源"}`。

## 6. 升级

```bash
cd /root/musiclast && git pull
(cd kugou-checkup && npm install --omit=dev)   # 依赖有变时
systemctl restart mk-kugou-checkup mk-qq-checkup mk-kugou-organizer mk-qq-organizer
```

**重启会清空内存里的体检结果和整理任务**（任务不会自动续跑），用户需要重新点一次。

## 7. 备份

需要备份的只有登录态，目录如下（都不进 git）：

```
kugou-checkup/data/sessions.json       # 各设备的酷狗 cookie
kugou-checkup/data/fingerprint.json    # 酷狗设备指纹（全局）
qq-checkup/data/sessions.json          # 各设备的 QQ 会话
qq-checkup/data/qq-auth-state.bin      # 上游 qq-music-api 的会话状态
kugou-organizer/data/dev/<设备id>/     # 酷狗整理器的每设备目录
qq-organizer/data/dev/<设备id>/        # QQ 整理器的每设备目录
```

这些文件里有可用的登录凭证，注意 `chmod 600`，别跟着代码一起上传。
