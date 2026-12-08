#!/usr/bin/env bash
# YT Music Pill installer (GNOME, Linux). Run from the repo folder:
#   ./install.sh            install / update
#   ./install.sh --uninstall
set -euo pipefail

UUID="ytmusic-pill@lnarayanan03.github.io"
HERE="$(cd "$(dirname "$0")" && pwd)"
EXT_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions/$UUID"
HOST_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/ytmusic-pill"
HOST_NAME="com.ytmusic_pill.bridge"
EXT_ID="omhhbdalffndgkliceodopfehiffjife"   # fixed by the key in bridge/chrome-extension/manifest.json
BROWSERS=(google-chrome chromium BraveSoftware/Brave-Browser microsoft-edge vivaldi)

if [[ "${1:-}" == "--uninstall" ]]; then
    gnome-extensions disable "$UUID" 2>/dev/null || true
    rm -rf "$EXT_DIR" "$HOST_DIR"
    for b in "${BROWSERS[@]}"; do rm -f "$HOME/.config/$b/NativeMessagingHosts/$HOST_NAME.json"; done
    echo "Removed. Log out and back in to finish."
    exit 0
fi

need() { command -v "$1" >/dev/null || { echo "Missing: $1 ($2)"; MISSING=1; }; }
MISSING=0
need gnome-shell "GNOME 45-48"
need python3 "python3"
need yt-dlp "pipx install yt-dlp (or your package manager)"
need gst-launch-1.0 "GStreamer: gstreamer1.0-plugins-good/bad, gstreamer1.0-libav"
need glib-compile-schemas "libglib2.0-bin"
[[ $MISSING == 0 ]] || { echo "Install the missing tools above, then run this again."; exit 1; }

# extension
rm -rf "$EXT_DIR"
mkdir -p "$EXT_DIR"
cp -r "$HERE/gnome/." "$EXT_DIR/"
glib-compile-schemas "$EXT_DIR/schemas"

# beat bridge: native host for the browser extension
mkdir -p "$HOST_DIR"
install -m 755 "$HERE/bridge/host/ytmusic_pill_host.py" "$HOST_DIR/"
for b in "${BROWSERS[@]}"; do
    [[ -d "$HOME/.config/$b" ]] || continue
    mkdir -p "$HOME/.config/$b/NativeMessagingHosts"
    cat > "$HOME/.config/$b/NativeMessagingHosts/$HOST_NAME.json" <<JSON
{
  "name": "$HOST_NAME",
  "description": "YT Music Pill beat bridge",
  "path": "$HOST_DIR/ytmusic_pill_host.py",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://$EXT_ID/"]
}
JSON
done

gnome-extensions enable "$UUID" 2>/dev/null || true
cat <<MSG
Installed YT Music Pill.
 1. Log out and back in (Wayland loads new extensions only at login).
 2. Browser: open chrome://extensions, turn on Developer mode,
    "Load unpacked" -> $HERE/bridge/chrome-extension
 3. Play something on music.youtube.com.
MSG
