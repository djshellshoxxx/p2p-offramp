#!/usr/bin/env bash
# Linux x64 only. Same release archive and compiler as the development container.
set -euo pipefail
: "${RUNNER_TEMP:?}" "${GITHUB_PATH:?}" "${GITHUB_ENV:?}"
bin=$(mktemp -d "$RUNNER_TEMP/evm-tools.XXXXXXXX")
cd "$bin"
fetch_checked() {
  local name=$1 url=$2 digest=$3
  curl --proto '=https' --proto-redir '=https' --tlsv1.2 --fail --silent --show-error --location \
    --retry 2 --max-time 180 --output "$name" "$url"
  printf '%s  %s\n' "$digest" "$name" | sha256sum --check
}
fetch_checked foundry.tar.gz \
  https://github.com/foundry-rs/foundry/releases/download/v1.5.1/foundry_v1.5.1_linux_amd64.tar.gz \
  73640b01bd9ed29fdb4965085099371f8cf0dbbec3e2086cf54564efc4dcfe88
fetch_checked solc-0.8.30 \
  https://github.com/ethereum/solidity/releases/download/v0.8.30/solc-static-linux \
  f3e987dc6ecebd4bd350c48edcbc320b46cf9e3109bd3fc3d88f1acaf4c428f7
tar -xzf foundry.tar.gz forge anvil cast
chmod 755 forge anvil cast solc-0.8.30
for tool in forge cast anvil; do
  version=$("./$tool" --version)
  echo "$version"
  grep -Fq '1.5.1-v1.5.1' <<<"$version"
  grep -Fq 'b0a9dd9ceda36f63e2326ce530c10e6916f4b8a2' <<<"$version"
done
./solc-0.8.30 --version | grep -F '0.8.30'
printf '%s\n' "$bin" >> "$GITHUB_PATH"
printf 'FOUNDRY_BIN=%s\nFOUNDRY_SOLC=%s/solc-0.8.30\nFOUNDRY_OFFLINE=true\n' "$bin" "$bin" >> "$GITHUB_ENV"
