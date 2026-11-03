#!/bin/zsh
# Compila todo e instala el plugin en Ableton.
#
#   ./scripts/instalar.sh
#
# Deja el servidor en bin/ y el plugin en ~/Library/Audio/Plug-Ins/VST3.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "→ Compilando el servidor y la fuente de prueba…"
cargo build --release -p unisono_server -p unisono_fuente

echo "→ Armando el plugin (VST3 y CLAP)…"
cargo xtask bundle unisono_plugin --release

# Reemplazo atómico: si el servidor está corriendo, no se le pisa el binario.
mkdir -p bin
for b in unisono-servidor unisono-fuente; do
  cp target/release/$b bin/.$b.nuevo
  mv -f bin/.$b.nuevo bin/$b
done

VST3_DIR="$HOME/Library/Audio/Plug-Ins/VST3"
mkdir -p "$VST3_DIR"
rm -rf "$VST3_DIR/Unisono.vst3"
cp -R target/bundled/Unisono.vst3 "$VST3_DIR/"
codesign --force --deep -s - "$VST3_DIR/Unisono.vst3" >/dev/null 2>&1 || true

echo
echo "Listo."
echo "  Servidor: bin/unisono-servidor (o doble clic en «Unisono Servidor.command»)"
echo "  Plugin:   $VST3_DIR/Unisono.vst3"
echo "Si Ableton estaba abierto, cerralo y abrilo de nuevo para que tome el plugin nuevo."
