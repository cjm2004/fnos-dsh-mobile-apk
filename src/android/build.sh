#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# DSH 手机端 APK 一键构建（无 Gradle / 无网络依赖）
#   资源: aapt2 compile + link
#   代码: javac 17 (classpath android.jar) -> d8 --release -> classes.dex
#   打包: zip 追加 dex -> zipalign -p 4 -> apksigner (v1+v2+v3)
# 用法:
#   bash android/build.sh
#   VERSION_NAME=1.0.1 VERSION_CODE=2 bash android/build.sh
#   ANDROID_SDK=/path/to/sdk bash android/build.sh
# 产物: android/out/dsh-mobile-<versionName>.apk
# 无交互、可重复（每次重建 build/ 中间目录，keystore 首次自动生成后复用）。
# ---------------------------------------------------------------------------
set -eo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

SDK="${ANDROID_SDK:-$PROJECT_ROOT/tools/sdk}"
BUILD_TOOLS="$SDK/build-tools/36.0.0"
ANDROID_JAR="$SDK/platforms/android-36/android.jar"
JAVAC="${JAVAC_BIN:-/usr/bin/javac}"
KEYTOOL="${KEYTOOL_BIN:-/usr/bin/keytool}"

APP_SRC="$SCRIPT_DIR/app/src/main"
RES_DIR="$APP_SRC/res"
JAVA_DIR="$APP_SRC/java"
ASSETS_DIR="$APP_SRC/assets"
MANIFEST="$APP_SRC/AndroidManifest.xml"
VERSION_PROPS="$SCRIPT_DIR/version.properties"

BUILD_DIR="$SCRIPT_DIR/build"
OUT_DIR="$SCRIPT_DIR/out"
KEYSTORE_DIR="$SCRIPT_DIR/keystore"
KEYSTORE="$KEYSTORE_DIR/dshmobile.jks"
KS_PASS="dshmobile123"
KEY_ALIAS="dshmobile"

MIN_SDK=26
TARGET_SDK=36

# ---- 版本号: 环境变量 > version.properties > 默认 ----
VERSION_NAME="${VERSION_NAME:-}"
VERSION_CODE="${VERSION_CODE:-}"
if [ -f "$VERSION_PROPS" ]; then
  pv_name="$(sed -n 's/^versionName[[:space:]]*=[[:space:]]*//p' "$VERSION_PROPS" | tail -1)"
  pv_code="$(sed -n 's/^versionCode[[:space:]]*=[[:space:]]*//p' "$VERSION_PROPS" | tail -1)"
  if [ -z "$VERSION_NAME" ] && [ -n "$pv_name" ]; then VERSION_NAME="$pv_name"; fi
  if [ -z "$VERSION_CODE" ] && [ -n "$pv_code" ]; then VERSION_CODE="$pv_code"; fi
fi
if [ -z "$VERSION_NAME" ]; then VERSION_NAME="1.0.0"; fi
if [ -z "$VERSION_CODE" ]; then VERSION_CODE="1"; fi

APK_NAME="dsh-mobile-$VERSION_NAME.apk"
FINAL_APK="$OUT_DIR/$APK_NAME"

log() { echo "==> $*"; }
fail() { echo "ERROR: $*" >&2; exit 1; }

echo "=============================================================="
echo " DSH 手机端 APK 构建"
echo " versionName=$VERSION_NAME  versionCode=$VERSION_CODE  minSdk=$MIN_SDK  targetSdk=$TARGET_SDK"
echo " SDK=$SDK"
echo "=============================================================="

# ---------- 0. 环境检查 ----------
[ -f "$ANDROID_JAR" ] || fail "找不到 android.jar: $ANDROID_JAR"
for tool in aapt2 d8 zipalign apksigner; do
  [ -x "$BUILD_TOOLS/$tool" ] || fail "找不到构建工具: $BUILD_TOOLS/$tool"
done
[ -x "$JAVAC" ] || fail "找不到 javac: $JAVAC"
[ -f "$MANIFEST" ] || fail "找不到 AndroidManifest.xml: $MANIFEST"
[ -d "$RES_DIR" ] || fail "找不到 res 目录: $RES_DIR"
[ -d "$JAVA_DIR" ] || fail "找不到 java 目录: $JAVA_DIR"
[ -d "$ASSETS_DIR" ] || fail "找不到 assets 目录: $ASSETS_DIR"
command -v zip >/dev/null 2>&1 || fail "缺少 zip 命令"

# ---------- 1. 清理中间目录 ----------
rm -rf "$BUILD_DIR"
mkdir -p "$BUILD_DIR/res" "$BUILD_DIR/classes" "$BUILD_DIR/dex" "$BUILD_DIR/gen" "$OUT_DIR"

# ---------- 2. keystore（首次自动生成，之后复用） ----------
if [ ! -f "$KEYSTORE" ]; then
  log "生成签名证书 keystore/dshmobile.jks（alias=$KEY_ALIAS）"
  mkdir -p "$KEYSTORE_DIR"
  rm -f "$KEYSTORE"
  "$KEYTOOL" -genkeypair \
    -keystore "$KEYSTORE" -storetype PKCS12 \
    -storepass "$KS_PASS" -keypass "$KS_PASS" \
    -alias "$KEY_ALIAS" -keyalg RSA -keysize 2048 -validity 10950 \
    -dname "CN=DSH Mobile, OU=DSH, O=DSH Mobile, L=Local, ST=Local, C=CN" >/dev/null
else
  log "复用已有 keystore: $KEYSTORE"
fi

# ---------- 3. aapt2 compile ----------
log "aapt2 compile 资源"
"$BUILD_TOOLS/aapt2" compile --dir "$RES_DIR" -o "$BUILD_DIR/res/resources.zip"

# ---------- 4. aapt2 link ----------
log "aapt2 link 资源 + 生成 R.java"
# aapt2 的 --version-code/--version-name 只在清单缺失该属性时才注入，
# 所以生成一份改了版本号的清单副本，link 时用它。
MANIFEST_PATCHED="$BUILD_DIR/AndroidManifest.xml"
sed -e 's/android:versionCode="[^"]*"/android:versionCode="'"$VERSION_CODE"'"/' \
    -e 's/android:versionName="[^"]*"/android:versionName="'"$VERSION_NAME"'"/' \
    "$MANIFEST" > "$MANIFEST_PATCHED"
grep -q "android:versionName=\"$VERSION_NAME\"" "$MANIFEST_PATCHED" || fail "清单版本号注入失败"
echo "  manifest -> versionCode=$VERSION_CODE versionName=$VERSION_NAME"

"$BUILD_TOOLS/aapt2" link \
  -o "$BUILD_DIR/base-unsigned.apk" \
  -I "$ANDROID_JAR" \
  --manifest "$MANIFEST_PATCHED" \
  -A "$ASSETS_DIR" \
  --java "$BUILD_DIR/gen" \
  --min-sdk-version "$MIN_SDK" \
  --target-sdk-version "$TARGET_SDK" \
  --version-code "$VERSION_CODE" \
  --version-name "$VERSION_NAME" \
  --auto-add-overlay \
  "$BUILD_DIR/res/resources.zip"

# ---------- 5. javac ----------
log "javac 编译 Java 源码 (source/target 17)"
find "$JAVA_DIR" "$BUILD_DIR/gen" -name '*.java' | sort > "$BUILD_DIR/sources.txt"
[ -s "$BUILD_DIR/sources.txt" ] || fail "没有找到 Java 源文件"
"$JAVAC" -source 17 -target 17 -encoding UTF-8 -nowarn -Xlint:-options \
  -classpath "$ANDROID_JAR:$BUILD_TOOLS/core-lambda-stubs.jar" \
  -d "$BUILD_DIR/classes" \
  @"$BUILD_DIR/sources.txt"

# ---------- 6. d8 -> classes.dex ----------
log "d8 生成 classes.dex (--release --min-api $MIN_SDK)"
find "$BUILD_DIR/classes" -name '*.class' -print0 \
  | xargs -0 "$BUILD_TOOLS/d8" --release --min-api "$MIN_SDK" --lib "$ANDROID_JAR" --output "$BUILD_DIR/dex"
[ -f "$BUILD_DIR/dex/classes.dex" ] || fail "d8 未生成 classes.dex"

# ---------- 7. 打包（资源 apk + classes.dex） ----------
log "打包 classes.dex 到 APK"
cp "$BUILD_DIR/base-unsigned.apk" "$BUILD_DIR/unsigned.apk"
( cd "$BUILD_DIR/dex" && zip -q -X "$BUILD_DIR/unsigned.apk" classes.dex )

# ---------- 8. zipalign ----------
log "zipalign -p 4"
"$BUILD_TOOLS/zipalign" -f -p 4 "$BUILD_DIR/unsigned.apk" "$BUILD_DIR/aligned.apk"
"$BUILD_TOOLS/zipalign" -c -p 4 "$BUILD_DIR/aligned.apk" && log "zipalign 校验通过"

# ---------- 9. apksigner 签名（v1 + v2 + v3） ----------
log "apksigner 签名 (v1 + v2 + v3)"
rm -f "$FINAL_APK"
"$BUILD_TOOLS/apksigner" sign \
  --ks "$KEYSTORE" \
  --ks-key-alias "$KEY_ALIAS" \
  --ks-pass "pass:$KS_PASS" \
  --key-pass "pass:$KS_PASS" \
  --min-sdk-version "$MIN_SDK" \
  --v1-signing-enabled true --v2-signing-enabled true --v3-signing-enabled true \
  --v4-signing-enabled false \
  --out "$FINAL_APK" \
  "$BUILD_DIR/aligned.apk"

# ---------- 10. 验证 ----------
echo
log "apksigner verify（安装路径：minSdk=$MIN_SDK，v2/v3 必需）"
"$BUILD_TOOLS/apksigner" verify --verbose --min-sdk-version "$MIN_SDK" "$FINAL_APK" | tee "$OUT_DIR/verify.txt"

# v1(JAR) 签名只对 API < 24 生效，verify 默认只报告 minSdk 范围内的方案；
# 这里额外按 API 21 区间验证一次，证明 v1+v2+v3 三套签名都在包里。
echo
log "apksigner verify（兼容性区间 minSdk=21：确认 v1 JAR 签名也在包里）"
"$BUILD_TOOLS/apksigner" verify --verbose --min-sdk-version 21 "$FINAL_APK" | tee "$OUT_DIR/verify-v1.txt"

echo
log "签名证书"
"$BUILD_TOOLS/apksigner" verify --print-certs "$FINAL_APK" | head -4 | tee -a "$OUT_DIR/verify.txt"

echo
log "包内容自检"
# 先落盘再 grep：`unzip -l | grep -q` 在 pipefail 下会因 SIGPIPE 偶发失败
unzip -l "$FINAL_APK" > "$BUILD_DIR/entries-all.txt"
grep -E "classes.dex|assets/www/|META-INF/MANIFEST.MF|res/xml/file_paths" "$BUILD_DIR/entries-all.txt" | tee "$OUT_DIR/entries.txt"
grep -q "classes.dex" "$BUILD_DIR/entries-all.txt" || fail "APK 缺少 classes.dex"
grep -q "assets/www/index.html" "$BUILD_DIR/entries-all.txt" || fail "APK 缺少 assets/www/index.html"
grep -q "META-INF/MANIFEST.MF" "$BUILD_DIR/entries-all.txt" || fail "APK 缺少 v1 JAR 签名"
# v3：应用内安装依赖的 FileProvider 路径白名单必须打进包
grep -q "res/xml/file_paths.xml" "$BUILD_DIR/entries-all.txt" || fail "APK 缺少 res/xml/file_paths.xml"

echo
log "aapt2 dump badging（包信息）"
"$BUILD_TOOLS/aapt2" dump badging "$FINAL_APK" > "$OUT_DIR/badging.txt"
grep -Fq "versionCode='$VERSION_CODE' versionName='$VERSION_NAME'" "$OUT_DIR/badging.txt" || fail "APK version mismatch"
sed -n '1,14p' "$OUT_DIR/badging.txt"

log "dex 内类清单"
"$BUILD_TOOLS/dexdump" -l plain "$BUILD_DIR/dex/classes.dex" 2>/dev/null \
  | grep "Class descriptor" | sed 's/.*: .L/  L/' | sed 's/;.*//' | sort | tee "$OUT_DIR/classes.txt"
CLASS_COUNT="$(wc -l < "$OUT_DIR/classes.txt")"

BYTES="$(stat -c%s "$FINAL_APK")"
HUMAN="$(du -h "$FINAL_APK" | cut -f1)"
SHA="$(sha256sum "$FINAL_APK" | cut -d' ' -f1)"

echo
echo "=============================================================="
echo " 构建成功"
echo " APK        : $FINAL_APK"
echo " 大小       : $BYTES 字节 ($HUMAN)"
echo " SHA-256    : $SHA"
echo " 签名       : v1 + v2 + v3  (keystore/$KEY_ALIAS)"
echo " 类数量     : $CLASS_COUNT"
echo " 报告       : out/verify.txt  out/verify-v1.txt  out/badging.txt  out/classes.txt"
echo " 安装       : adb install -r $FINAL_APK"
echo "=============================================================="
