#!/usr/bin/env bash
# Baja un asset, verifica su SHA-256 y lo descomprime en ~/.pilas/motores/<nombre>/<versión>.
# Uso: bajar.sh <nombre> <versión> <url> <sha256>
set -euo pipefail
name=$1; ver=$2; url=$3; sha=$4
dest="$HOME/.pilas/motores/$name/$ver"
zip="$HOME/.pilas/motores/_descargas/$(basename "$url")"
mkdir -p "$(dirname "$zip")" "$dest"
if [ ! -f "$zip" ] || [ "$(sha256sum "$zip" | cut -d' ' -f1)" != "$sha" ]; then
  curl -sSL --retry 3 -o "$(cygpath -w "$zip")" "$url"
fi
got=$(sha256sum "$zip" | cut -d' ' -f1)
[ "$got" = "$sha" ] || { echo "SHA-256 NO coincide para $zip: $got"; exit 1; }
case "$zip" in
  *.zip) unzip -q -o "$zip" -d "$dest" ;;
  *.tar.gz) tar -xzf "$zip" -C "$dest" ;;
esac
echo "ok $name $ver → $dest ($(du -sh "$dest" | cut -f1))"
