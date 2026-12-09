#!/bin/bash
# 打完 fnpack 后做两件事：
#   1) 把 app/ui/ 复制到 fpk 顶层 ui/（手机端应用中心需要）
#   2) 写入 manifest.checksum = MD5(app.tgz)（本机 fnpack 1.2.4 不会自动写，缺了会报 10150）
set -euo pipefail
FPKDIR=/vol1/@appshare/Harness/dshapk/fpk
OUT=/vol1/@appshare/Harness/dshapk/out
VER=$(sed -n 's/^version[[:space:]]*=[[:space:]]*//p' "$FPKDIR/manifest" | head -1 | tr -d '[:space:]')
cd "$FPKDIR"
rm -rf /tmp/fpkfix && mkdir -p /tmp/fpkfix /tmp/fpkfix-manifest
tar -xzf dshmobile.fpk -C /tmp/fpkfix
# 顶层 ui（手机端图标/入口）
rm -rf /tmp/fpkfix/ui && cp -r ui /tmp/fpkfix/ui
# 权限修正：fnpack 会把目录打成 644（丢 +x），飞牛启动时读 config/privilege 会失败 → 11000
find /tmp/fpkfix -type d -exec chmod 755 {} \;
find /tmp/fpkfix -type f ! -path '*/cmd/*' -exec chmod 644 {} \;
chmod 755 /tmp/fpkfix/cmd/* 2>/dev/null
# checksum 修正
SUM=$(md5sum /tmp/fpkfix/app.tgz | cut -d' ' -f1)
cd /tmp/fpkfix
grep -v '^checksum' manifest > /tmp/manifest.new || true
printf 'checksum              = %s\n' "$SUM" >> /tmp/manifest.new
mv /tmp/manifest.new manifest
echo "manifest.checksum = $SUM"
tar -czf /tmp/dshmobile.fpk manifest ICON.PNG ICON_256.PNG cmd config wizard ui app.tgz
mkdir -p "$OUT" && cp /tmp/dshmobile.fpk "$OUT/dshmobile-$VER.fpk"
echo '=== 顶层'; tar -tzf "$OUT/dshmobile-$VER.fpk" | head -10
echo '=== md5 一致性'; tar -xzOf "$OUT/dshmobile-$VER.fpk" manifest | grep checksum; tar -xzf "$OUT/dshmobile-$VER.fpk" -O app.tgz | md5sum
ls -l "$OUT/dshmobile-$VER.fpk"; sha256sum "$OUT/dshmobile-$VER.fpk"