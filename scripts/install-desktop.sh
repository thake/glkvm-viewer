#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ELECTRON_BIN="$REPO_DIR/node_modules/.bin/electron"
ICON_PNG="$REPO_DIR/assets/icon.png"
ICON_SVG="$REPO_DIR/assets/icon.svg"
DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
DESKTOP_DIR="$DATA_HOME/applications"
ICON_DIR_PNG="$DATA_HOME/icons/hicolor/256x256/apps"
ICON_DIR_SVG="$DATA_HOME/icons/hicolor/scalable/apps"
DESKTOP_FILE="$DESKTOP_DIR/glkvm-viewer.desktop"
LEGACY_DESKTOP_FILE="$DESKTOP_DIR/glkvm.desktop"

if [[ ! -x "$ELECTRON_BIN" ]]; then
  echo "Electron binary not found at $ELECTRON_BIN. Run 'npm install' first." >&2
  exit 1
fi

mkdir -p "$DESKTOP_DIR" "$ICON_DIR_PNG" "$ICON_DIR_SVG"
rm -f "$LEGACY_DESKTOP_FILE"

cp -f "$ICON_PNG" "$ICON_DIR_PNG/glkvm-viewer.png"
if [[ -f "$ICON_SVG" ]]; then
  cp -f "$ICON_SVG" "$ICON_DIR_SVG/glkvm-viewer.svg"
fi

URL_ARG=""
if [[ -n "${1:-}" ]]; then
  URL_ARG=" --url=$1"
elif [[ -n "${GLKVM_URL:-}" ]]; then
  URL_ARG=" --url=$GLKVM_URL"
fi

cat > "$DESKTOP_FILE" <<EOF
[Desktop Entry]
Name=GLKVM Viewer
Comment=Native desktop viewer for GLKVM
Exec=$ELECTRON_BIN --no-sandbox $REPO_DIR$URL_ARG
Icon=glkvm-viewer
Terminal=false
Type=Application
Categories=Utility;Network;RemoteAccess;
StartupWMClass=glkvm-viewer
EOF

if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -f -t "$DATA_HOME/icons/hicolor" 2>/dev/null || true
fi
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$DESKTOP_DIR" 2>/dev/null || true
fi

echo "Installed desktop launcher: $DESKTOP_FILE"
