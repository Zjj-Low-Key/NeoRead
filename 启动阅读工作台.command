#!/bin/sh
set -eu
cd "$(dirname "$0")"
desktop="$PWD/apps/desktop"
electron="$desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
if [ ! -x "$electron" ] || [ ! -x "$desktop/bin/neoread-server" ] || [ ! -f "$desktop/dist/entry.cjs" ] || [ ! -f apps/web/dist/index.html ]; then
  printf '%s\n' '请先在仓库根目录执行 pnpm install --frozen-lockfile 和 pnpm build，完成首次构建。' >&2
  exit 1
fi
export NEOREAD_SHARE_OFFICIAL=1
exec "$electron" "$desktop" "$@"
