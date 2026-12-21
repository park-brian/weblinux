#!/bin/sh
# Assemble the static site the Pages workflow deploys: the page, the engine
# and the image, in the repository's layout (web/ loads ../src/ and
# ../build/image/), with the image's translations (tools/build-translations.js).
# Needs build/image (tools/build-image.js).
#
#   tools/build-site.sh [OUT]      default: _site
set -e
cd "$(dirname "$0")/.."
out=${1:-_site}
test -f build/image/manifest.json || { echo "build/image is missing: run node tools/build-image.js" >&2; exit 2; }
rm -rf "$out"
mkdir -p "$out/build"
cp -r src web "$out/"
cp -r build/image "$out/build/"
node tools/build-translations.js "$out/build/image"
printf '<!doctype html><meta charset="utf-8"><title>weblinux</title><meta http-equiv="refresh" content="0; url=web/"><a href="web/">weblinux</a>\n' > "$out/index.html"
touch "$out/.nojekyll"
echo "site: $out ($(du -sh "$out" | cut -f1))"
