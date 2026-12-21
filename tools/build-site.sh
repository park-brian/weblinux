#!/bin/sh
# Assemble the static site the Pages workflow deploys: the page, the engine
# and the image, in the repository's layout (web/ loads ../src/ and
# ../build/image.tar). Needs build/image.tar (tools/build-image.js).
#
#   tools/build-site.sh [OUT]      default: _site
set -e
cd "$(dirname "$0")/.."
out=${1:-_site}
test -f build/image.tar || { echo "build/image.tar is missing: run node tools/build-image.js" >&2; exit 2; }
rm -rf "$out"
mkdir -p "$out/build"
cp -r src web "$out/"
cp build/image.tar "$out/build/"
printf '<!doctype html><meta charset="utf-8"><title>weblinux</title><meta http-equiv="refresh" content="0; url=web/"><a href="web/">weblinux</a>\n' > "$out/index.html"
touch "$out/.nojekyll"
echo "site: $out ($(du -sh "$out" | cut -f1))"
