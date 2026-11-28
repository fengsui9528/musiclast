#!/usr/bin/env bash
# musiclast 一键安装：装依赖 + 配 systemd（nginx 需要自己按 docs/deploy.md 配）
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NPM_REGISTRY="${NPM_REGISTRY:-https://registry.npmmirror.com}"
PIP_INDEX="${PIP_INDEX:-https://pypi.tuna.tsinghua.edu.cn/simple}"

echo "==> 项目目录: $ROOT"

for p in kugou-checkup kugou-organizer qq-checkup; do
  echo "==> npm install: $p"
  ( cd "$ROOT/$p" && npm install --omit=dev --registry="$NPM_REGISTRY" )
done

echo "==> python venv: qq-organizer"
cd "$ROOT/qq-organizer"
[ -d venv ] || python3 -m venv venv
./venv/bin/pip install -q -i "$PIP_INDEX" -r requirements.txt

echo "==> 生成 QQ_SESSION_SECRET（如未设置）"
SECRET="${QQ_SESSION_SECRET:-$(head -c 24 /dev/urandom | xxd -p -c 48)}"
echo "    QQ_SESSION_SECRET=$SECRET"
echo "    （记得把它写进 /etc/systemd/system/mk-qq-checkup.service）"

echo "==> 安装 systemd 单元"
sed "s#/root/musiclast#$ROOT#g" "$ROOT/scripts/systemd/"*.service > /tmp/.mk-units 2>/dev/null || true
for f in "$ROOT"/scripts/systemd/*.service; do
  sed "s#/root/musiclast#$ROOT#g" "$f" > "/etc/systemd/system/$(basename "$f")"
done
systemctl daemon-reload
systemctl enable --now mk-kugou-checkup mk-qq-checkup mk-kugou-organizer mk-qq-organizer

echo "==> 状态"
systemctl --no-pager --lines=0 status mk-kugou-checkup mk-qq-checkup mk-kugou-organizer mk-qq-organizer || true
echo "==> 完成。nginx 配置见 docs/deploy.md / scripts/nginx.example.conf"