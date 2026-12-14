#!/usr/bin/env bash
# Builds and unit-tests the native core on an iOS simulator.
#   GLASSES_DAT_ENABLED=1 scripts/ci/run-swift-tests.sh   # toolkit build
#   scripts/ci/run-swift-tests.sh                         # zero-toolkit stub
set -euo pipefail
here="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$here/ios"

mode=stub
if [ "${GLASSES_DAT_ENABLED:-}" = "1" ] || [ "${CODEPRESS_MOBILE_GLASSES:-}" = "1" ]; then mode=dat; fi
echo "== Swift tests, mode: $mode"

# Dependency check straight from the manifest.
deps="$(swift package dump-package | python3 -c 'import json,sys; print(len(json.load(sys.stdin)["dependencies"]))')"
echo "package dependencies: $deps"
if [ "$mode" = stub ] && [ "$deps" != "0" ]; then
  echo "error: stub mode must have zero package dependencies" >&2
  exit 1
fi
if [ "$mode" = dat ] && [ "$deps" = "0" ]; then
  echo "error: toolkit mode should depend on meta-wearables-dat-ios" >&2
  exit 1
fi

udid="$(xcrun simctl list devices available -j | python3 -c '
import json, sys
devices = json.load(sys.stdin)["devices"]
best = None
for runtime, items in devices.items():
    if "iOS" not in runtime:
        continue
    version = tuple(int(p) for p in runtime.rsplit("iOS-", 1)[-1].split("-") if p.isdigit())
    for d in items:
        if d.get("isAvailable") and d["name"].startswith("iPhone"):
            if best is None or version > best[0]:
                best = (version, d["udid"], d["name"])
print(best[1] if best else "")
')"
if [ -z "$udid" ]; then echo "error: no iPhone simulator available" >&2; exit 1; fi
echo "simulator: $udid"

scheme="$(xcodebuild -list -json 2>/dev/null | python3 -c '
import json, sys
schemes = json.load(sys.stdin).get("workspace", {}).get("schemes", [])
print("MetaGlassesCore-Package" if "MetaGlassesCore-Package" in schemes else "MetaGlassesCore")
')"
echo "scheme: $scheme"

result="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/MetaGlassesCore-$mode.xcresult"
rm -rf "$result"
log="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/xcodebuild-$mode.log"
status=0
xcodebuild test \
  -scheme "$scheme" \
  -destination "platform=iOS Simulator,id=$udid" \
  -resultBundlePath "$result" \
  -skipPackagePluginValidation \
  CODE_SIGNING_ALLOWED=NO \
  > "$log" 2>&1 || status=$?
grep -E '^(Test Suite|Test Case)|error:|Executed|skipped|\*\* ' "$log" | grep -v '^Test Case .* started' || true
echo "xcodebuild exit: $status"
if [ "$status" != 0 ]; then
  echo "---- last 150 log lines ----"
  tail -150 "$log"
fi
exit "$status"
