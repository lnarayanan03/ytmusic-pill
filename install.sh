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
BROWSERS=(google-chrome google-chrome-beta google-chrome-unstable chromium BraveSoftware/Brave-Browser microsoft-edge vivaldi)
SHELL_MIN=45
SHELL_MAX=48

if [[ "${1:-}" == "--uninstall" ]]; then
    gnome-extensions disable "$UUID" 2>/dev/null || true
    rm -rf "$EXT_DIR" "$HOST_DIR"
    for b in "${BROWSERS[@]}"; do rm -f "$HOME/.config/$b/NativeMessagingHosts/$HOST_NAME.json"; done
    echo "Removed. Log out and back in to finish."
    exit 0
fi

# ---- package names for the hints, by distro family -------------------------
DISTRO="other"
if [[ -r /etc/os-release ]]; then
    # shellcheck disable=SC1091
    . /etc/os-release
    case " ${ID:-} ${ID_LIKE:-} " in
        *" debian "*|*" ubuntu "*) DISTRO="debian" ;;
        *" fedora "*|*" rhel "*)   DISTRO="fedora" ;;
        *" arch "*)                DISTRO="arch" ;;
        *" suse "*|*" opensuse "*) DISTRO="suse" ;;
    esac
fi
pkg() {  # pkg <debian> <fedora> <arch> <suse>
    case "$DISTRO" in
        debian) echo "sudo apt install $1" ;;
        fedora) echo "sudo dnf install $2" ;;
        arch)   echo "sudo pacman -S $3" ;;
        suse)   echo "sudo zypper install $4" ;;
        *)      echo "install: $1 (Debian/Ubuntu names)" ;;
    esac
}

MISSING=0
WARN=0
miss() { echo "  ✗ $1"; echo "      → $2"; MISSING=1; }
warn() { echo "  ! $1"; echo "      → $2"; WARN=1; }
ok()   { echo "  ✓ $1"; }

echo "Checking what YT Music Pill needs..."

# GNOME Shell, in a supported version
if ! command -v gnome-shell >/dev/null; then
    miss "GNOME Shell" "YT Music Pill is a GNOME Shell extension; it does not run on KDE, XFCE, Cinnamon and others."
else
    ver="$(gnome-shell --version 2>/dev/null | grep -oE '[0-9]+' | head -1 || true)"
    if [[ -z "$ver" ]]; then
        warn "GNOME Shell (version unknown)" "Supported: GNOME $SHELL_MIN-$SHELL_MAX."
    elif (( ver < SHELL_MIN || ver > SHELL_MAX )); then
        miss "GNOME Shell $ver" "Supported: GNOME $SHELL_MIN-$SHELL_MAX. GNOME will refuse to load it on $ver."
    else
        ok "GNOME Shell $ver"
    fi
fi

command -v python3 >/dev/null && ok "python3" || miss "python3" "$(pkg python3 python3 python python3)"
command -v glib-compile-schemas >/dev/null && ok "glib-compile-schemas" \
    || miss "glib-compile-schemas" "$(pkg libglib2.0-bin glib2 glib2 glib2-tools)"

# yt-dlp (the video player also looks in ~/.local/bin and pipx's folder)
YTDLP="$(PATH="$PATH:$HOME/.local/bin:$HOME/.local/share/pipx/venvs/yt-dlp/bin" command -v yt-dlp || true)"
if [[ -n "$YTDLP" ]]; then
    ok "yt-dlp ($("$YTDLP" --version 2>/dev/null || echo '?'))"
else
    miss "yt-dlp" "pipx install yt-dlp   (distro packages are often too old for YouTube)"
fi

# a JavaScript runtime: yt-dlp needs one for YouTube (and for livestreams)
if command -v deno >/dev/null || command -v node >/dev/null || compgen -G "$HOME/.nvm/versions/node/*/bin/node" >/dev/null; then
    ok "JavaScript runtime (deno/node)"
else
    miss "deno or node" "yt-dlp needs a JavaScript runtime for YouTube. Easiest: curl -fsSL https://deno.land/install.sh | sh   (or $(pkg nodejs nodejs nodejs nodejs))"
fi

# GStreamer from Python, and the plugins the video player uses
if command -v python3 >/dev/null; then
    GST_OUT="$(python3 -I - <<'PY' 2>/dev/null || echo "NOGI"
import gi
try:
    gi.require_version("Gst", "1.0")
    from gi.repository import Gst
except Exception:
    print("NOGST"); raise SystemExit
Gst.init(None)
need = {"appsrc": "base", "appsink": "base", "decodebin": "base", "playbin": "base",
        "videoconvert": "base", "videoscale": "base", "videocrop": "good", "qtdemux": "good",
        "souphttpsrc": "good", "pulsesrc": "good", "spectrum": "good", "h264parse": "bad", "hlsdemux": "bad", "avdec_h264": "libav"}
print(" ".join(sorted({p for e, p in need.items() if Gst.ElementFactory.find(e) is None})) or "OK")
PY
)"
    case "$GST_OUT" in
        OK)    ok "GStreamer + plugins" ;;
        NOGI)  miss "Python GObject (python3-gi)" "$(pkg 'python3-gi gir1.2-gstreamer-1.0' python3-gobject python-gobject python3-gobject)" ;;
        NOGST) miss "GStreamer for Python" "$(pkg 'gir1.2-gstreamer-1.0 gir1.2-gst-plugins-base-1.0' 'gstreamer1 gstreamer1-plugins-base' 'gstreamer gst-plugins-base' 'typelib-1_0-Gst-1_0 gstreamer-plugins-base')" ;;
        *)
            hint=""
            for p in $GST_OUT; do
                case "$p" in
                    base)  hint+="$(pkg gstreamer1.0-plugins-base gstreamer1-plugins-base gst-plugins-base gstreamer-plugins-base)  " ;;
                    good)  hint+="$(pkg gstreamer1.0-plugins-good gstreamer1-plugins-good gst-plugins-good gstreamer-plugins-good)  " ;;
                    bad)   hint+="$(pkg gstreamer1.0-plugins-bad gstreamer1-plugins-bad-free gst-plugins-bad gstreamer-plugins-bad)  " ;;
                    libav) hint+="$(pkg gstreamer1.0-libav gstreamer1-plugin-libav gst-libav gstreamer-plugins-libav)  " ;;
                esac
            done
            miss "GStreamer plugins: $GST_OUT" "$hint" ;;
    esac
fi

if [[ $MISSING == 1 ]]; then
    echo
    echo "Install the missing pieces above, then run ./install.sh again."
    exit 1
fi

# ---- extension ---------------------------------------------------------------
rm -rf "$EXT_DIR"
mkdir -p "$EXT_DIR"
cp -r "$HERE/gnome/." "$EXT_DIR/"
glib-compile-schemas "$EXT_DIR/schemas"

# ---- beat bridge: native host for the browser extension ------------------------
mkdir -p "$HOST_DIR"
install -m 755 "$HERE/bridge/host/ytmusic_pill_host.py" "$HOST_DIR/"
LINKED=()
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
    LINKED+=("$b")
done

# Snap / Flatpak browsers run in a sandbox that cannot reach the pill's socket.
SANDBOXED=()
[[ -d "$HOME/snap/chromium" ]] && SANDBOXED+=("Chromium (Snap)")
for app in com.google.Chrome org.chromium.Chromium com.brave.Browser com.microsoft.Edge com.vivaldi.Vivaldi io.github.ungoogled_software.ungoogled_chromium; do
    [[ -d "$HOME/.var/app/$app" ]] && SANDBOXED+=("$app (Flatpak)")
done

gnome-extensions enable "$UUID" 2>/dev/null || true

echo
echo "Installed YT Music Pill."
if (( ${#LINKED[@]} )); then
    echo "Browser bridge set up for: ${LINKED[*]}"
else
    echo "! No Chrome / Chromium / Brave / Edge / Vivaldi profile found (normal, non-Snap install)."
    echo "  The pill still works (controls, video found by title); the live visualiser needs one of them."
    echo "  Install one, open it once, then run ./install.sh again."
fi
if (( ${#SANDBOXED[@]} )); then
    echo "! Sandboxed browser(s) found: ${SANDBOXED[*]}"
    echo "  Their sandbox blocks the bridge, so the visualiser will not work from them."
    echo "  Use the .deb/.rpm build of Chrome, Brave, Edge or Vivaldi for YouTube Music instead."
fi
cat <<MSG

Next:
 1. Log out and back in (on Wayland, GNOME loads new extensions only at login).
 2. In the browser, open chrome://extensions, turn on Developer mode,
    click "Load unpacked" and pick:  $HERE/bridge/chrome-extension
    (keep this folder: the browser loads the extension from it)
 3. Play something on music.youtube.com.
MSG
[[ $WARN == 1 ]] && echo "(See the warnings above.)"
exit 0
