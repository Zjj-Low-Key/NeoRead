#!/usr/bin/env bash
set -euo pipefail
root=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
out="$root/build/tailnet"
mkdir -p "$out"
cd -- "$root/tailnet"
mode=${1:-}
tags=ts_omit_logtail,ts_omit_ssh,ts_omit_webclient,ts_omit_acme,ts_omit_taildrop,ts_omit_portmapper
module_format='{{with .Module}}{{if not .Main}}{{.Path}}{{"\t"}}{{.Dir}}{{end}}{{end}}'
case "$mode" in
  android)
    gomobile bind -target=android/arm64,android/amd64 -androidapi 26 -javapkg app.neoread.privatewire \
      -tags "$tags" -ldflags='-s -w' -trimpath -o "$out/neoread-tailnet.aar" ./mobile
    for arch in arm64 amd64; do
      GOOS=android GOARCH="$arch" CGO_ENABLED=1 go list -mod=readonly -tags "$tags" -deps -f "$module_format" ./mobile
    done | sort -u | python3 "$root/scripts/tailnet-notices.py" "$out/assets/licenses/tailnet"
    ;;
  mac)
    # Go's internal cgo linker can inherit the build host's newer SDK target.
    export MACOSX_DEPLOYMENT_TARGET=13.5 CGO_ENABLED=1
    export CGO_CFLAGS='-O2 -mmacosx-version-min=13.5' CGO_LDFLAGS='-mmacosx-version-min=13.5'
    go build -mod=readonly -buildvcs=false -trimpath -tags "$tags" \
      -ldflags='-s -w -linkmode=external -extldflags=-mmacosx-version-min=13.5' -o "$out/neoread-tailnet" ./cmd/desktop
    go list -mod=readonly -tags "$tags" -deps -f "$module_format" ./cmd/desktop | sort -u | python3 "$root/scripts/tailnet-notices.py" "$out/mac-licenses"
    ;;
  *) printf 'Usage: %s android|mac\n' "$0" >&2; exit 2 ;;
esac
