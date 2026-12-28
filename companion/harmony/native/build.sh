#!/bin/bash
set -euo pipefail
lib=$1
printf '%s  %s\n' 956f27a45c6c2df4ff51b9dd6a19b7021e3de4020a7d092e64bbcee36d726832 "$lib" | shasum -a 256 -c -
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
if [[ -n ${TSNET_SOURCE:-} ]]; then
  git clone -q --no-local "$TSNET_SOURCE" "$work/src"
else
  git clone -q --depth 1 --branch v0.5.0 https://github.com/lifecoder1988/tsnet-ohos.git "$work/src"
fi
test "$(git -C "$work/src" rev-parse HEAD)" = 3ac2aff988775efbf13359695c0de186ca925da7
tar -xzf "$lib" -C "$work"
cp native/network*.go "$work/src/go/capi/"
# v0.5.0 has the DNS hook but its JSON start API ignores network settings.
# Apply the settings under the SDK's start mutex, after shutting down the old node.
sed -i.bak '/eng, err := engine.New(cfg)/i\
	configureNetwork(cfgJSON)
' "$work/src/go/capi/dispatch.go"
(cd "$work/src/go" && go test ./capi/network.go ./capi/network_test.go)
OHOS_ABIS=arm64-v8a sh "$work/src/scripts/build-ohos.sh" "$work/package/libs"
COPYFILE_DISABLE=1 tar -czf entry/libs/tsnet-neoread-0.5.0.har -C "$work" package
