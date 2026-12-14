#!/usr/bin/env bash
# Build test: generates a blank Expo app, installs this package into it,
# prebuilds and compiles it for the iOS simulator, then inspects what got
# linked.
#
#   scripts/ci/build-host-app.sh stub   # default build: zero toolkit frameworks, untouched Info.plist
#   scripts/ci/build-host-app.sh dat    # GLASSES_DAT_ENABLED=1: toolkit frameworks embedded
set -euo pipefail
mode="${1:?usage: build-host-app.sh stub|dat}"
pkg="$(cd "$(dirname "$0")/../.." && pwd)"
work="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/glasses-host-$mode"
app="$work/hostapp"
rm -rf "$work"
mkdir -p "$work"

unset GLASSES_DAT_ENABLED CODEPRESS_MOBILE_GLASSES
if [ "$mode" = dat ]; then export GLASSES_DAT_ENABLED=1; fi

echo "== Packing @glasses-live/expo-meta-glasses"
[ -f "$pkg/build/index.js" ] || { echo "error: run the package build first" >&2; exit 1; }
(cd "$pkg" && npm pack --pack-destination "$work" >/dev/null)
tarball="$(ls "$work"/glasses-live-expo-meta-glasses-*.tgz)"

echo "== Creating a blank Expo app"
(cd "$work" && npx --yes create-expo-app@latest hostapp --template blank-typescript --no-install >/dev/null)
cd "$app"
npm install --no-audit --no-fund >/dev/null
if [ "$mode" = dat ]; then npx expo install expo-build-properties >/dev/null; fi

node -e '
const fs = require("fs");
const app = JSON.parse(fs.readFileSync("app.json", "utf8"));
app.expo.scheme = "glasseshost";
app.expo.ios = Object.assign({}, app.expo.ios, { bundleIdentifier: "dev.glasseslive.hostapp" });
app.expo.plugins = app.expo.plugins || [];
if (process.argv[1] === "dat") app.expo.plugins.push(["expo-build-properties", { ios: { deploymentTarget: "17.2" } }]);
fs.writeFileSync("app.json", JSON.stringify(app, null, 2));
' "$mode"

echo "== Baseline prebuild (without this package)"
npx expo prebuild -p ios --no-install --clean >/dev/null
plutil -convert xml1 -o "$work/baseline-Info.plist" ios/hostapp/Info.plist
cp ios/hostapp/hostapp.entitlements "$work/baseline.entitlements" 2>/dev/null || echo '{}' > "$work/baseline.entitlements"

echo "== Installing the package and its config plugin"
npm install --no-audit --no-fund "$tarball" >/dev/null
node -e '
const fs = require("fs");
const app = JSON.parse(fs.readFileSync("app.json", "utf8"));
app.expo.plugins.push(["@glasses-live/expo-meta-glasses", { teamId: "ABCDE12345" }]);
fs.writeFileSync("app.json", JSON.stringify(app, null, 2));
'
cat > App.tsx <<'TSX'
import { StatusBar } from "expo-status-bar";
import { Text, View } from "react-native";
import { createMetaWearablesDeviceAdapter, isMetaGlassesAvailable } from "@glasses-live/expo-meta-glasses";

const adapter = createMetaWearablesDeviceAdapter();

export default function App() {
  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
      <Text>{`glasses available: ${isMetaGlassesAvailable()} tools: ${adapter.listDeviceTools().length}`}</Text>
      <StatusBar style="auto" />
    </View>
  );
}
TSX
npx tsc --noEmit -p . || { echo "error: host app does not typecheck against the package" >&2; exit 1; }

echo "== Prebuild with the package (mode: $mode)"
npx expo prebuild -p ios --no-install --clean >/dev/null
plutil -convert xml1 -o "$work/Info.plist" ios/hostapp/Info.plist
cp ios/hostapp/hostapp.entitlements "$work/app.entitlements" 2>/dev/null || echo '{}' > "$work/app.entitlements"

echo "== pod install"
(cd ios && pod install >"$work/pod-install.log" 2>&1) || { tail -80 "$work/pod-install.log"; exit 1; }
grep -E "ExpoMetaGlasses|Meta Wearables" "$work/pod-install.log" || true

echo "== xcodebuild (Debug, iOS simulator)"
status=0
xcodebuild build \
  -workspace ios/hostapp.xcworkspace \
  -scheme hostapp \
  -configuration Debug \
  -sdk iphonesimulator \
  -destination "generic/platform=iOS Simulator" \
  -derivedDataPath "$work/dd" \
  CODE_SIGNING_ALLOWED=NO \
  >"$work/xcodebuild.log" 2>&1 || status=$?
if [ "$status" != 0 ]; then
  grep -E "error:" "$work/xcodebuild.log" | head -60 || true
  tail -60 "$work/xcodebuild.log"
  exit "$status"
fi
bundle="$(find "$work/dd/Build/Products" -maxdepth 2 -name 'hostapp.app' -type d | head -1)"
binary="$bundle/hostapp"
echo "built: $bundle"

echo "== Inspecting the build"
fail=0
check() { if eval "$2"; then echo "ok   - $1"; else echo "FAIL - $1"; fail=1; fi; }

linked="$(otool -L "$binary" | tail -n +2)"
embedded="$(ls "$bundle/Frameworks" 2>/dev/null || true)"
symbols="$(nm -m "$binary" 2>/dev/null | grep -c 'MWDAT' || true)"
echo "embedded frameworks: $(echo $embedded)"
echo "MWDAT symbol references in main binary: $symbols"

check "ExpoMetaGlasses module compiled into the app" "nm \"$binary\" | grep -q ExpoMetaGlassesModule"

if [ "$mode" = stub ]; then
  check "no MWDAT framework embedded" "! echo \"$embedded\" | grep -q MWDAT"
  check "no MWDAT framework linked" "! echo \"$linked\" | grep -q MWDAT"
  check "zero MWDAT symbols in the app binary" "[ \"$symbols\" = 0 ]"
  check "no MWDAT pod in Podfile.lock" "! grep -q MWDAT ios/Podfile.lock"
  check "ExpoMetaGlasses pod vendors no framework" "! grep -q vendored_frameworks 'ios/Pods/Local Podspecs/ExpoMetaGlasses.podspec.json'"
  check "no toolkit frameworks fetched" "[ ! -d node_modules/@glasses-live/expo-meta-glasses/ios/vendor ]"
  check "Info.plist identical to the app without this package" "diff -u \"$work/baseline-Info.plist\" \"$work/Info.plist\""
  check "entitlements identical to the app without this package" "diff -u \"$work/baseline.entitlements\" \"$work/app.entitlements\""
else
  for f in MWDATCore MWDATCamera MWDATMockDevice; do
    check "$f.framework embedded" "echo \"$embedded\" | grep -q '^$f.framework$'"
  done
  check "MWDATCore linked" "echo \"$linked\" | grep -q MWDATCore"
  check "Info.plist has the MWDAT configuration" "/usr/libexec/PlistBuddy -c 'Print :MWDAT:AppLinkURLScheme' \"$work/Info.plist\" | grep -q glasseshost"
  check "Info.plist opts out of toolkit analytics" "[ \"\$(/usr/libexec/PlistBuddy -c 'Print :MWDAT:Analytics:OptOut' \"$work/Info.plist\")\" = true ]"
  check "Bluetooth usage string present" "/usr/libexec/PlistBuddy -c 'Print :NSBluetoothAlwaysUsageDescription' \"$work/Info.plist\" >/dev/null"
fi
exit "$fail"
