#!/usr/bin/env bash
# Build dist/chinese-lens-<version>.zip with only the files Chrome needs.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

VERSION="$(node -p "require('./manifest.json').version")"
OUT="$ROOT/dist"
ZIP="$OUT/chinese-lens-$VERSION.zip"

mkdir -p "$OUT"
rm -f "$ZIP"

if ! command -v zip >/dev/null 2>&1; then
  echo "zip is required (macOS and Linux ship it by default)." >&2
  exit 1
fi

zip -r -q "$ZIP" \
  manifest.json \
  icons \
  src \
  data/dict \
  README.md \
  LICENSE \
  NOTICE \
  -x '*.DS_Store'

echo "Wrote ${ZIP#"$ROOT"/} ($(du -h "$ZIP" | cut -f1))"
unzip -l "$ZIP" | tail -n 3
