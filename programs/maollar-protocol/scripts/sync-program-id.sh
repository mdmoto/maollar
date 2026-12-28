#!/usr/bin/env bash
# 把程序地址改成 target/deploy/maollar_protocol-keypair.json 对应的地址（部署前运行一次）。
# 会改 lib.rs 的 declare_id!、Anchor.toml 和测试里的 PROGRAM_ID。密钥对文件本身不进仓库。
set -euo pipefail
cd "$(dirname "$0")/.."
KEY=target/deploy/maollar_protocol-keypair.json
[ -f "$KEY" ] || { echo "找不到 $KEY：先运行 solana-keygen new -o $KEY"; exit 1; }
NEW=$(solana-keygen pubkey "$KEY")
OLD=$(grep -oE 'declare_id!\("[1-9A-HJ-NP-Za-km-z]+"\)' programs/maollar-protocol/src/lib.rs | sed -E 's/declare_id!\("(.*)"\)/\1/')
[ "$OLD" = "$NEW" ] && { echo "程序地址已经是 $NEW"; exit 0; }
for f in programs/maollar-protocol/src/lib.rs Anchor.toml programs/maollar-protocol/tests/protocol.rs; do
  sed -i.bak "s/$OLD/$NEW/g" "$f" && rm -f "$f.bak"
done
echo "程序地址：$OLD → $NEW。接着运行 cargo build-sbf。"
