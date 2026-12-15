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
import { createMetaWearablesDeviceAdapter, isMetaGlassesAvailable, loadNativeMetaGlassesPreviewView } from "@glasses-live/expo-meta-glasses";

const adapter = createMetaWearablesDeviceAdapter();
const MetaGlassesPreviewView = loadNativeMetaGlassesPreviewView();

export default function App() {
  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
      <Text>{`glasses available: ${isMetaGlassesAvailable()} tools: ${adapter.listDeviceTools().length}`}</Text>
      {MetaGlassesPreviewView ? <MetaGlassesPreviewView style={{ width: 180, height: 320 }} contentFit="cover" testID="glasses-preview" /> : null}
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
if [ "$mode" = dat ]; then
  # Ad-hoc "sign to run locally", as Xcode does by default for the simulator:
  # the toolkit needs the app's entitlements (keychain access) to configure.
  signing=(CODE_SIGN_STYLE=Manual "CODE_SIGN_IDENTITY=-" DEVELOPMENT_TEAM= PROVISIONING_PROFILE_SPECIFIER= CODE_SIGNING_REQUIRED=NO)
else
  signing=(CODE_SIGNING_ALLOWED=NO)
fi
status=0
xcodebuild build \
  -workspace ios/hostapp.xcworkspace \
  -scheme hostapp \
  -configuration Debug \
  -sdk iphonesimulator \
  -destination "generic/platform=iOS Simulator" \
  -derivedDataPath "$work/dd" \
  "${signing[@]}" \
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

# Debug builds keep the app's code in hostapp.debug.dylib next to a stub executable.
binaries=("$binary")
[ -f "$bundle/hostapp.debug.dylib" ] && binaries+=("$bundle/hostapp.debug.dylib")
linked="$(for b in "${binaries[@]}"; do otool -L "$b" | tail -n +2; done)"
embedded="$(ls "$bundle/Frameworks" 2>/dev/null || true)"
symbols="$(for b in "${binaries[@]}"; do nm -m "$b" 2>/dev/null; done | grep -c 'MWDAT' || true)"
app_symbols="$(for b in "${binaries[@]}"; do nm "$b" 2>/dev/null; done | xcrun swift-demangle)"
echo "inspected: ${binaries[*]}"
echo "embedded frameworks: $(echo $embedded)"
echo "MWDAT symbol references in app binaries: $symbols"

# Here-string, not a pipe: grep -q exits early and pipefail would report the echo's SIGPIPE.
check "ExpoMetaGlasses module compiled into the app" "grep -q -F ExpoMetaGlassesModule <<<\"\$app_symbols\""
check "native preview view compiled into the app" "grep -q -F ExpoMetaGlassesPreviewView <<<\"\$app_symbols\""

if [ "$mode" = stub ]; then
  check "no MWDAT framework embedded" "! grep -q MWDAT <<<\"\$embedded\""
  check "no MWDAT framework linked" "! grep -q MWDAT <<<\"\$linked\""
  check "zero MWDAT symbols in the app binaries" "[ \"$symbols\" = 0 ]"
  check "no MWDAT pod in Podfile.lock" "! grep -q MWDAT ios/Podfile.lock"
  check "ExpoMetaGlasses pod vendors no framework" "! grep -q vendored_frameworks 'ios/Pods/Local Podspecs/ExpoMetaGlasses.podspec.json'"
  check "no toolkit frameworks fetched" "[ ! -d node_modules/@glasses-live/expo-meta-glasses/ios/vendor ]"
  check "Info.plist identical to the app without this package" "diff -u \"$work/baseline-Info.plist\" \"$work/Info.plist\""
  check "entitlements identical to the app without this package" "diff -u \"$work/baseline.entitlements\" \"$work/app.entitlements\""
else
  for f in MWDATCore MWDATCamera MWDATMockDevice; do
    check "$f.framework embedded" "grep -q '^$f.framework$' <<<\"\$embedded\""
  done
  check "MWDATCore linked" "grep -q MWDATCore <<<\"\$linked\""
  check "Info.plist has the MWDAT configuration" "/usr/libexec/PlistBuddy -c 'Print :MWDAT:AppLinkURLScheme' \"$work/Info.plist\" | grep -q glasseshost"
  check "Info.plist opts out of toolkit analytics" "[ \"\$(/usr/libexec/PlistBuddy -c 'Print :MWDAT:Analytics:OptOut' \"$work/Info.plist\")\" = true ]"
  check "Bluetooth usage string present" "/usr/libexec/PlistBuddy -c 'Print :NSBluetoothAlwaysUsageDescription' \"$work/Info.plist\" >/dev/null"

  echo "entitlements signed into the app:"
  codesign -d --entitlements - "$bundle" 2>/dev/null | head -40 || echo "(none)"

  echo "== Simulator self-test: Mock Device Kit glasses, HEVC camera feed, WAV injection, hinge fold"
  udid="$(xcrun simctl list devices available -j | python3 -c '
import json, sys
best = None
for runtime, items in json.load(sys.stdin)["devices"].items():
    if "iOS" not in runtime:
        continue
    version = tuple(int(p) for p in runtime.rsplit("iOS-", 1)[-1].split("-") if p.isdigit())
    for d in items:
        if d.get("isAvailable") and d["name"].startswith("iPhone") and (best is None or version > best[0]):
            best = (version, d["udid"])
print(best[1] if best else "")
')"
  xcrun simctl boot "$udid" 2>/dev/null || true
  xcrun simctl bootstatus "$udid" -b >/dev/null
  xcrun simctl install "$udid" "$bundle"
  container="$(xcrun simctl get_app_container "$udid" dev.glasseslive.hostapp data)"
  mkdir -p "$container/tmp"
  cp "$pkg/ios/Tests/MetaGlassesCoreTests/Fixtures/glasses-504x896-7fps.mp4" "$container/tmp/feed.mp4"
  python3 - "$container/tmp/speech.wav" <<'PY'
import math, struct, sys, wave
with wave.open(sys.argv[1], "wb") as w:
    w.setnchannels(2); w.setsampwidth(2); w.setframerate(48000)
    w.writeframes(b"".join(struct.pack("<hh", s, s) for s in (int(8000 * math.sin(i * 2 * math.pi * 220 / 48000)) for i in range(72000))))
PY
  # Launch without a console PTY (that can hang on CI) and poll for the result line.
  log="$work/selftest.log"
  : >"$log"
  result=""
  for attempt in 1 2; do
    echo "launch attempt $attempt"
    SIMCTL_CHILD_GLASSES_SELFTEST_VIDEO="$container/tmp/feed.mp4" \
    SIMCTL_CHILD_GLASSES_SELFTEST_WAV="$container/tmp/speech.wav" \
      perl -e 'alarm shift; exec @ARGV' 90 xcrun simctl launch --terminate-running-process \
      --stdout="$work/selftest-$attempt.out" --stderr="$work/selftest-$attempt.err" \
      "$udid" dev.glasseslive.hostapp -GlassesLiveSelfTest || true
    for _ in $(seq 1 150); do
      if grep -a -q 'GLASSES_SELFTEST_RESULT ' "$work/selftest-$attempt.out" 2>/dev/null; then break; fi
      sleep 1
    done
    cat "$work/selftest-$attempt.out" "$work/selftest-$attempt.err" >>"$log" 2>/dev/null || true
    result="$(grep -a -o 'GLASSES_SELFTEST_RESULT .*' "$work/selftest-$attempt.out" 2>/dev/null | tail -1 | sed 's/^GLASSES_SELFTEST_RESULT //' || true)"
    [ -n "$result" ] && break
    xcrun simctl terminate "$udid" dev.glasseslive.hostapp 2>/dev/null || true
  done
  if [ -z "$result" ]; then
    echo "FAIL - self-test printed no result"; tail -40 "$work/selftest.log"; fail=1
  else
    echo "$result" | python3 -m json.tool
    echo "$result" | python3 -c '
import json, sys
r = json.load(sys.stdin)
checks = [
    ("self-test completed", r.get("ok") is True),
    ("mock glasses streamed camera frames", r.get("frameCount", 0) >= 2),
    ("frames are JPEG", r.get("framesAreJPEG") is True),
    ("JPEG longest side <= 768 px", 0 < r.get("frameMaxDimension", 0) <= 768),
    ("frames at <= 2 fps (gap >= 450 ms)", r.get("minFrameGapMs", 0) >= 450),
    ("native preview drew more frames than the model got (stream rate, not 2 fps)", r.get("previewFrames", 0) > r.get("frameCount", 0)),
    ("native preview blanked after the session stopped", r.get("previewBlankAfterStop") is True),
    ("HFP route checked before camera: simulator route flagged audio_not_on_glasses", "audio_not_on_glasses" in r.get("events", [])),
    ("injected WAV flowed through the mic path", r.get("wavChunks", 0) > 0 and r.get("audioChunksFromWav", 0) >= r.get("wavChunks")),
    ("battery/hinge sensor telemetry emitted", {"glasses.battery", "glasses.hinges"} <= set(r.get("sensorKeys", []))),
    ("folding the glasses stopped the session within 1 s", 0 <= r.get("hingeStopMs", -1) < 1000 and r.get("stateAfterFold") == "idle"),
]
bad = 0
for name, passed in checks:
    print(("ok   - " if passed else "FAIL - ") + name)
    bad += 0 if passed else 1
sys.exit(1 if bad else 0)
' || fail=1
  fi
fi
exit "$fail"
