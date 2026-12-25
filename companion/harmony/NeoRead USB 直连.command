#!/bin/bash
set -euo pipefail
fail() { printf 'NeoRead：%s\n' "$1" >&2; exit 1; }
hdc="${HDC:-$HOME/Library/Application Support/NeoRead/HarmonyOS/toolchains/hdc}"
if [[ ! -x "$hdc" ]]; then hdc="$(command -v hdc || true)"; fi
if [[ ! -x "$hdc" ]]; then hdc='/Applications/DevEco-Studio.app/Contents/sdk/default/openharmony/toolchains/hdc'; fi
[[ -x "$hdc" ]] || fail '找不到华为 HDC，请安装 DevEco 工具链。'
ids=$("$hdc" list targets -v | awk '$2=="USB" && $3=="Connected" {print $1}')
[[ -n "$ids" && "$ids" != *$'\n'* ]] || fail '请只连接一台鸿蒙设备，并在设备上允许 USB 调试。'
device() { "$hdc" -t "$ids" "$@"; }
cert="$HOME/Library/Application Support/NeoRead Companion/Embedded/identity/cert.pem"
[[ -f "$cert" ]] || fail '请先在 Mac 的 NeoRead 设置 → 论文库中开启手机离线书库。'
/usr/bin/nc -z -w 2 127.0.0.1 18430 || fail '请打开 Mac 的 NeoRead 并开启手机离线书库。'
if ! device fport ls | grep -Fq 'tcp:28430 tcp:18430'; then
  device rport tcp:28430 tcp:18430 | grep -q 'result:OK' || fail '无法建立 USB 转发，请重新插线。'
fi
device shell 'netstat -lnt' | grep -Eq '127\.0\.0\.1:28430[[:space:]]' || fail '未发现平板本机监听端口。'
printf '%s\n' 'USB 直连已就绪。请在平板 NeoRead 选择「USB 直连」，首次使用时扫码配对。' '此窗口可以关闭。拔线后再连接，请重新运行本工具。'
