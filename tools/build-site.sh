#!/bin/sh
# Assemble the static site the Pages workflow deploys: the page, the engine
# and the image, in the repository's layout (web/ loads ../src/ and
# ../build/image/), with the image's translations (tools/build-translations.js),
# and other images beside it, such as build/alpine, which the page offers
# (with translations from test/images/alpine.commands). An image with node
# gets node's library (tools/build-node-lib.js).
# Needs build/image (tools/build-image.js).
#
#   tools/build-site.sh [OUT [IMAGE...]]      default: _site
set -e
cd "$(dirname "$0")/.."
out=${1:-_site}
test -f build/image/manifest.json || { echo "build/image is missing: run node tools/build-image.js" >&2; exit 2; }
rm -rf "$out"
mkdir -p "$out/build"
cp -r src web "$out/"
shift || true
names=
for image in build/image "$@"; do
  cp -r "$image" "$out/build/"
  commands=test/images/$(basename "$image").commands # what to run for them, if not the default's BusyBox commands
  if grep -q '"/usr/local/bin/node":{"type":"file"' "$image/manifest.json"; then node tools/build-node-lib.js "$out/build/$(basename "$image")"; fi # node on the browser's own engine
  node tools/build-translations.js "$out/build/$(basename "$image")" $(test -f "$commands" && echo --commands "$commands")
  names="$names\"$(basename "$image")\","
done
printf '[%s]\n' "${names%,}" > "$out/build/images.json" # the page offers them
printf '<!doctype html><meta charset="utf-8"><title>weblinux</title><meta http-equiv="refresh" content="0; url=web/"><a href="web/">weblinux</a>\n' > "$out/index.html"
touch "$out/.nojekyll"
echo "site: $out ($(du -sh "$out" | cut -f1))"
