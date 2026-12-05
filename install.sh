#!/bin/sh
# Run on the Home Assistant box (Terminal / SSH add-on). Copies the app into /config/www/mom.
# It only adds a folder. It does not touch any HA config.
set -e
D=/config/www/mom
mkdir -p "$D"
for f in index.html style.css app.js hls.min.js manifest.webmanifest icon-180.png icon-512.png; do
  curl -fsSL -o "$D/$f" "https://raw.githubusercontent.com/Silvertibby/mom-assurance/main/app/$f"
done
echo "Done. Open http://ha-bt.tail9a16fb.ts.net:8123/local/mom/"
