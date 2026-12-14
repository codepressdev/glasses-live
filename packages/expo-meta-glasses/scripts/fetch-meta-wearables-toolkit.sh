#!/usr/bin/env bash
# Downloads Meta's Wearables Device Access Toolkit binary frameworks for a
# toolkit-enabled (GLASSES_DAT_ENABLED=1) build.
#
# The frameworks are Meta's, licensed under the Meta Wearables Developer
# Terms, and are never committed to or redistributed by this repository: they
# are fetched from Meta's public repository at a pinned release and commit.
#
# Usage: fetch-meta-wearables-toolkit.sh <dest-dir> [Framework ...]
#   e.g. fetch-meta-wearables-toolkit.sh ios/vendor MWDATCore MWDATCamera MWDATMockDevice
set -euo pipefail

REPO_URL="${META_WEARABLES_TOOLKIT_REPO:-https://github.com/meta/meta-wearables-dat-ios.git}"
TAG="1.1.1"
COMMIT="58ed4093849b0884012b501ffa5cc934c2cc4a46"

dest="${1:?destination directory required}"
shift
frameworks=("$@")
if [ "${#frameworks[@]}" -eq 0 ]; then
  frameworks=(MWDATCore MWDATCamera MWDATMockDevice)
fi

work="$(mktemp -d "${TMPDIR:-/tmp}/meta-wearables-toolkit.XXXXXX")"
trap 'rm -rf "$work"' EXIT

git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$TAG" --filter=blob:none --sparse "$REPO_URL" "$work/repo"
actual="$(git -C "$work/repo" rev-parse HEAD)"
if [ "$actual" != "$COMMIT" ]; then
  echo "error: toolkit tag $TAG resolved to $actual, expected $COMMIT" >&2
  exit 1
fi

paths=()
for f in "${frameworks[@]}"; do paths+=("$f.xcframework"); done
git -C "$work/repo" sparse-checkout set --no-cone "${paths[@]/#//}"

mkdir -p "$dest"
for f in "${frameworks[@]}"; do
  if [ ! -d "$work/repo/$f.xcframework" ]; then
    echo "error: $f.xcframework not found in toolkit $TAG" >&2
    exit 1
  fi
  rm -rf "$dest/$f.xcframework"
  cp -R "$work/repo/$f.xcframework" "$dest/"
  echo "fetched $f.xcframework ($TAG)"
done
