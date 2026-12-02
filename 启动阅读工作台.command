#!/bin/sh
set -eu
cd "$(dirname "$0")"
desktop="$PWD/apps/desktop"
electron="$desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
if [ ! -x "$electron" ] || [ ! -x "$desktop/bin/neoread-server" ] || [ ! -f "$desktop/dist/entry.cjs" ] || [ ! -f apps/web/dist/index.html ]; then
  printf '%s\n' '请先在仓库根目录执行 pnpm install --frozen-lockfile 和 pnpm build，完成首次构建。' >&2
  exit 1
fi
official="/Applications/NeoRead.app"
if [ ! -d "$official" ]; then
  printf '%s\n' '未找到 /Applications/NeoRead.app；共享模式不会改用空书库。' >&2
  exit 1
fi
if ! /usr/bin/pgrep -u "$(id -u)" -x NeoRead >/dev/null; then
  /usr/bin/open -gj "$official"
fi
export NEOREAD_SHARE_OFFICIAL=1
exec "$electron" "$desktop" "$@"
