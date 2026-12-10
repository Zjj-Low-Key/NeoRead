#!/bin/zsh
set -e
cd -- "${0:A:h}"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v node >/dev/null || ! command -v npm >/dev/null || ! node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 12) ? 0 : 1)'; then
  print -u2 '请先安装 Node.js 22.12 或更新版本。'
  exit 1
fi
if [[ ! -d node_modules/qrcode ]]; then
  npm ci --omit=dev --no-audit --no-fund
fi
exec node desktop/main.mjs "$@"
