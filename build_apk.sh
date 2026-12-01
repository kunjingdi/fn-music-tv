#!/usr/bin/env bash
# 飞牛音乐 TV · 手工打包链路（不需要 Android Studio / Gradle）
#   aapt2 compile/link → javac → d8 → 塞 classes.dex → zipalign → apksigner
#
# ⚠️ aapt2 在 Windows 上打不开含中文的目录（"failed to open directory"），
#    所以先把源码复制到纯英文工作目录 /c/fntvbuild 里编，编完再把 APK 拷回来。
#
# 用法： bash build_apk.sh
set -e

cd "$(dirname "$0")"
PROJ="$PWD"
export JAVA_HOME="$PROJ/tools/jdk-17.0.20.1+1"
export PATH="$JAVA_HOME/bin:$PATH"
SDK="$PROJ/tools/sdk"
BT="$SDK/build-tools/34.0.0"

WORK="/c/fntvbuild/$(date +%H%M%S)"
# 版本号只有一个来源：AndroidManifest.xml
# 踩过的坑（1.3.0）：脚本里改成了 1.3.0，清单里还留着 1.2.9，而 aapt2 以清单为准，
# 于是装到电视上系统照旧显示 1.2.9、versionCode 还是旧的 22 —— 用户一眼就以为没更新。
MANIFEST="$PROJ/android/AndroidManifest.xml"
VERSION_CODE=$(grep -o 'android:versionCode="[0-9]*"' "$MANIFEST" | head -1 | grep -o '[0-9]*')
VERSION_NAME=$(grep -o 'android:versionName="[^"]*"' "$MANIFEST" | head -1 | sed 's/.*="//; s/"$//')
if [ -z "$VERSION_CODE" ] || [ -z "$VERSION_NAME" ]; then
  echo "!! 从 $MANIFEST 里读不到 versionCode / versionName" >&2
  exit 1
fi
APK_NAME="咔一下子音乐TV-${VERSION_NAME}.apk"

# ── 分享版（SHARE=1 bash build_apk.sh）──────────────────────────────────────
# 给别人的包必须把三样东西清掉：
#   ① assets/fn_config.json 里的 authxPrefix / clientKey —— 这不是谁的账号密码，
#      是从飞牛音乐网页端逆向出来的 API 签名常量。跟着包发出去等于把钥匙给出去。
#      **但清掉不等于用不了**：1.3.3 起，连接飞牛时会自动去那台 NAS 的 /music/
#      前端页面把常量取回来（存在他自己的 NAS 上，公开可访问），取一次缓存在本机。
#      Docker 曲库本来就不需要签名，照旧能用。
#   ② 源码注释里的内网 IP —— 不影响功能，但白送别人一份你家网络拓扑。
#   ③ 签名证书 DN 里的姓名/城市 —— 每条 apksigner 都能查出来。
# ⚠️ 账号密码从来不进 APK：密码只存在设备的 SharedPreferences 里，运行时才有。
if [ "${SHARE:-0}" = "1" ]; then
  APK_NAME="咔一下子音乐TV-${VERSION_NAME}-公开版.apk"
  echo "==> 分享版：签名常量清空（运行时从对方自己的 NAS 取）· 内网 IP 抹掉 · 独立匿名证书"
fi

# 前端那串 build 号也得跟清单对上，不然「关于」里显示的还是上一版
JBUILD=$(grep -o "const APP_BUILD = '[^']*'" "$PROJ/android/assets/www/tv.js" | sed "s/.*'\(.*\)'/\1/")
if [ "$JBUILD" != "fntv-$VERSION_NAME" ]; then
  echo "!! tv.js 的 APP_BUILD=$JBUILD 和清单版本 $VERSION_NAME 不一致，先改一致再打包" >&2
  exit 1
fi
echo "==> 版本 $VERSION_NAME (versionCode $VERSION_CODE)"

echo "==> 0/7 准备纯英文工作目录 $WORK"
# 不再 rm -rf 整个 WORK：目录里文件一多会触发本机的批量删除保护，导致打包静默失败。
# 改成每次用带时间戳的新目录，天然干净。
mkdir -p "$WORK/out/gen" "$WORK/out/classes" "$WORK/out/dex"
cp -r "$PROJ/android" "$WORK/android"
cp "$SDK/platforms/android-34/android.jar" "$WORK/android.jar"
AJAR="$WORK/android.jar"
SRC="$WORK/android"
OUT="$WORK/out"

# 分享版：在**工作目录**里替换，源目录那份自用配置一个字都不动。
# 换完立刻比对，确认和源文件真的不一样了，否则直接中止 ——
# 这种事宁可打不出包，也不能打出一个悄悄带着密钥的包。
if [ "${SHARE:-0}" = "1" ]; then
  echo "==> 分享版：清空 assets/fn_config.json"
  cp "$PROJ/android/fn_config.share.json" "$WORK/android/assets/fn_config.json"
  if cmp -s "$PROJ/android/assets/fn_config.json" "$WORK/android/assets/fn_config.json"; then
    echo "!! 分享版的 fn_config.json 和自用版一模一样，替换没生效，中止" >&2
    exit 1
  fi
  echo "   已替换成空值版本"
fi

cd "$WORK"

echo "==> 1/7 aapt2 编译资源"
"$BT/aapt2.exe" compile --dir "$SRC/res" -o "$OUT/res.zip" > /dev/null
mkdir -p "$OUT/flat"
python - "$OUT" <<'PY'
import sys, os, zipfile
out = sys.argv[1]
with zipfile.ZipFile(os.path.join(out, 'res.zip')) as z:
    z.extractall(os.path.join(out, 'flat'))
PY

# 注意：不能把 compile 出来的 zip 直接交给 link（它会被当成 overlay 包，
# 报 "resource string/app_name does not override an existing resource"）。
# 正确姿势是把 .flat 一个个作为输入文件传，并加 --auto-add-overlay。
echo "==> 2/7 aapt2 链接（生成 R.java + 基础 APK，带上 assets）"
"$BT/aapt2.exe" link \
  -o "$OUT/base.apk" \
  -I "$AJAR" \
  --auto-add-overlay \
  --manifest "$SRC/AndroidManifest.xml" \
  --java "$OUT/gen" \
  -A "$SRC/assets" \
  --min-sdk-version 21 \
  --target-sdk-version 34 \
  --version-code $VERSION_CODE \
  --version-name $VERSION_NAME \
  "$OUT"/flat/*.flat

echo "==> 3/7 javac 编译 Java 源码"
javac -encoding UTF-8 -source 8 -target 8 -nowarn \
  -bootclasspath "$AJAR" \
  -d "$OUT/classes" \
  "$SRC"/java/com/junze/fntv/*.java \
  "$OUT"/gen/com/junze/fntv/R.java

echo "==> 4/7 d8 转 dex"
jar cf "$OUT/classes.jar" -C "$OUT/classes" .
"$BT/d8.bat" --lib "$AJAR" --min-api 21 --output "$OUT/dex" "$OUT/classes.jar" > /dev/null

echo "==> 5/7 合成 APK + zipalign"
python - "$OUT" <<'PY'
import sys, os, zipfile, shutil
out = sys.argv[1]
shutil.copyfile(os.path.join(out, 'base.apk'), os.path.join(out, 'app-raw.apk'))
with zipfile.ZipFile(os.path.join(out, 'app-raw.apk'), 'a', zipfile.ZIP_DEFLATED) as z:
    z.write(os.path.join(out, 'dex', 'classes.dex'), 'classes.dex')
print('   classes.dex 已写入')
PY

echo "==> 6/7 对齐 + 签名"
"$BT/zipalign.exe" -f -p 4 "$OUT/app-raw.apk" "$OUT/app-aligned.apk"

KS="$PROJ/fnmusic-tv.keystore"
# 签名证书的 DN 是随包公开的（apksigner/aapt 一查就有），
# 默认那套写着 CN=junze / L=Shenyang / ST=Liaoning —— 等于把城市写在门上。
# 分享版改用独立的匿名证书，以后给同一个人升级也一直用它，能正常覆盖安装。
KS_DNAME="CN=junze, OU=dev, O=junze, L=Shenyang, ST=Liaoning, C=CN"
if [ "${SHARE:-0}" = "1" ]; then
  KS="$PROJ/fnmusic-tv-share.keystore"
  KS_DNAME="CN=KxyzMusic, OU=app, O=KxyzMusic, C=CN"
fi
# 签名密码走环境变量，不写进仓库：export KS_PASS=你的密码
if [ -z "$KS_PASS" ]; then
  echo "!! 缺少签名密码。请先执行： export KS_PASS=你的签名密码" >&2
  echo "   （这个密码要和 $(basename "$KS") 对应，忘了就再也签不出一致的升级包）" >&2
  exit 1
fi
if [ ! -f "$KS" ]; then
  echo "   首次打包：生成签名证书 $(basename "$KS")（以后升级必须用同一个）"
  keytool -genkeypair -keystore "$KS" -alias fntv -keyalg RSA -keysize 2048 \
    -validity 12000 -storepass "$KS_PASS" -keypass "$KS_PASS" \
    -dname "$KS_DNAME" > /dev/null 2>&1
fi

"$BT/apksigner.bat" sign \
  --ks "$KS" --ks-pass "pass:$KS_PASS" --key-pass "pass:$KS_PASS" \
  --v1-signing-enabled true --v2-signing-enabled true \
  --out "$WORK/$APK_NAME" "$OUT/app-aligned.apk"

echo "==> 7/7 校验"
"$BT/apksigner.bat" verify --print-certs "$WORK/$APK_NAME" | head -4

# 分享版出包自检：把成品重新拆开扫一遍，扫出任何一条就当场失败，不往外发。
# 只在 SHARE=1 时跑 —— 自用版本来就该带自己的签名常量。
if [ "${SHARE:-0}" = "1" ]; then
  echo "==> 分享版自检：重新拆开成品扫一遍"
  python - "$WORK/$APK_NAME" <<'PY'
import sys, zipfile, re, json
apk = sys.argv[1]
z = zipfile.ZipFile(apk)
names = z.namelist()
bad = []

if 'assets/fn_config.json' not in names:
    bad.append('没找到 assets/fn_config.json（结构变了？）')
else:
    cfg = json.loads(z.read('assets/fn_config.json').decode('utf-8'))
    for k in ('authxPrefix', 'clientKey'):
        if str(cfg.get(k, '')).strip():
            bad.append('fn_config.json 里 %s 还有值' % k)

# 前端：内网地址 + 任何看起来像预置凭据的赋值
js = z.read('assets/www/tv.js').decode('utf-8')
for ip in sorted(set(re.findall(r'\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b', js))):
    if not ip.startswith('127.'):
        bad.append('tv.js 里还有地址 %s' % ip)
# 只认「纯 ASCII 的值」才算写死的凭据 —— 界面文案里本来就有 pass: '输入密码' 这种，
# 中文不可能是密码，别让它误报。
for pat, why in [(r"pass(?:word)?\s*:\s*'[A-Za-z0-9!@#$%^&*._/+=-]{4,}'", '疑似写死的密码')]:
    if re.search(pat, js):
        bad.append(why)

# dex 里不该有域名/内网地址，只允许回环
dex = z.read('classes.dex')
for ip in sorted(set(re.findall(rb'\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}', dex))):
    s = ip.decode()
    if not s.startswith('127.'):
        bad.append('classes.dex 里还有地址 %s' % s)

if bad:
    print('!! 分享版自检没过，这个包不许发：')
    for b in bad:
        print('   -', b)
    sys.exit(1)
print('   通过：签名常量已清空 · 无内网地址 · 无写死凭据')
PY
fi

cp "$WORK/$APK_NAME" "$PROJ/$APK_NAME"
ls -lh "$PROJ/$APK_NAME"
echo "==> 完成：$PROJ/$APK_NAME"
