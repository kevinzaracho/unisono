#!/bin/zsh
# Doble clic: abre el servidor y además lo publica por internet con un túnel
# de Cloudflare (para escuchar desde otra casa). La dirección pública aparece
# en esta ventana y en el plugin. Al cerrar la ventana, el túnel se cierra.
cd "$(dirname "$0")"
if ! command -v cloudflared >/dev/null 2>&1; then
  echo "Falta cloudflared. Instalalo con:  brew install cloudflared"
  read -k1
  exit 1
fi
exec ./"Unisono Servidor.command" --tunel "$@"
