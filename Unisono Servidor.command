#!/bin/zsh
# Doble clic: abre el servidor de Unísono para escuchar en la misma red (wifi).
# Para cerrarlo, cerrá esta ventana.
cd "$(dirname "$0")"
if [ ! -x bin/unisono-servidor ]; then
  echo "Primera vez: compilando (tarda un par de minutos)…"
  ./scripts/instalar.sh || { echo "No se pudo compilar."; read -k1; exit 1; }
fi
exec bin/unisono-servidor "$@"
