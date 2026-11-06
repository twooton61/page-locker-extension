#!/usr/bin/env bash
# Regenerate Chrome's PNG assets from the editable SVG sources.
# Requires librsvg's rsvg-convert; the extension itself needs no build step.
set -euo pipefail
cd "$(dirname "$0")/.."
command -v rsvg-convert >/dev/null || {
  echo 'Install librsvg (rsvg-convert) to regenerate icons.' >&2
  exit 1
}
for name in page page-locked; do
  for size in 16 32 48 128; do
    rsvg-convert --width "$size" --height "$size" \
      "icons/$name.svg" --output "icons/$name-$size.png"
  done
done
