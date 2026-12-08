# YT Music Pill

A music pill for the GNOME top bar, made for YouTube Music and YouTube.
While a song plays, the pill turns into the song's own video, with a soft
glow (or a blurred reflection) carrying the picture out to the right, ambient
light around the pill and a live visualiser.

**Version 1.0.0** · GNOME Shell 45–48

## Features

- **Song video in the pill.** The pill finds the song's video and plays it,
  muted, in sync with the music you hear. The top bar grows taller to fit it,
  and windows move down so nothing is covered.
- **Video sizes.** Small, Medium, Large, or Huge (as big as fits before the
  clock).
- **Tail styles.** *Soft colour glow* or *Blurred reflection* to the right of
  the video.
- **Ambient light** in the video's colours around the pill.
- **Live visualiser.** It uses beat numbers from the browser tab. No audio
  ever leaves the tab.
- **youtube.com mode.** Watch a YouTube video in the top bar while you work.
  It shows the whole 16:9 picture, with the controls on hover.
- **Livestreams** play at their live point.
- **Normal pill** when no video plays: album-art colours, buttons, title and
  progress, plus a dropdown card with seek, volume and a big video.
- **Quick settings switch** called "Song video".

## Install

### Requirements

- **GNOME Shell 45–48** (Ubuntu 23.10–25.04, Fedora 39–42, Arch, and others).
  It is a GNOME extension: KDE, XFCE, Cinnamon and others are not supported.
- **python3** with GObject (`python3-gi`).
- **yt-dlp**, recent: `pipx install yt-dlp` (distro packages are often too old).
- **deno or node**: yt-dlp needs a JavaScript runtime for YouTube.
- **GStreamer** with the base, good, bad and libav plugins.
- A **Chrome-based browser** (Chrome, Chromium, Brave, Edge, Vivaldi) installed
  as a normal package, *not* Snap or Flatpak, for the live visualiser.
  Firefox isn't supported.

| Distro | Command |
| --- | --- |
| Ubuntu / Debian | `sudo apt install python3-gi gir1.2-gstreamer-1.0 gir1.2-gst-plugins-base-1.0 gstreamer1.0-plugins-good gstreamer1.0-plugins-bad gstreamer1.0-libav libglib2.0-bin pipx nodejs && pipx install yt-dlp` |
| Fedora | `sudo dnf install python3-gobject gstreamer1-plugins-base gstreamer1-plugins-good gstreamer1-plugins-bad-free gstreamer1-plugin-libav pipx nodejs && pipx install yt-dlp` |
| Arch | `sudo pacman -S python-gobject gst-plugins-base gst-plugins-good gst-plugins-bad gst-libav python-pipx nodejs && pipx install yt-dlp` |

`./install.sh` checks all of this first and tells you exactly what is missing.

### Steps

```bash
git clone https://github.com/lnarayanan03/ytmusic-pill
cd ytmusic-pill
./install.sh
```

Then:

1. Log out and back in (on Wayland, GNOME loads new extensions only at login).
2. In Chrome, Brave, Edge or Chromium, open `chrome://extensions`, turn on
   **Developer mode**, click **Load unpacked** and pick `bridge/chrome-extension`.
   Keep the cloned folder: the browser loads the extension from it.
3. Play something on music.youtube.com.

To remove it, run `./install.sh --uninstall`.

## Troubleshooting

| Problem | What to do |
| --- | --- |
| No pill after installing | Log out and back in. Then check `gnome-extensions info ytmusic-pill@lnarayanan03.github.io` says *ENABLED* / *ACTIVE*. |
| "Extension is not compatible" | Your GNOME is outside 45–48 (`gnome-shell --version`). |
| Pill shows, but no video | Update yt-dlp (`pipx upgrade yt-dlp`) and make sure `deno` or `node` is installed. The first video of a song takes a few seconds. |
| No visualiser | Load the browser extension (step 2), use a non-Snap/Flatpak browser, and run `./install.sh` again after installing the browser. |
| Video is choppy or the CPU is busy | Pick a smaller **Video size** in the settings, or switch **Song video** off in quick settings. |
| See what went wrong | `journalctl --user -b -o cat /usr/bin/gnome-shell \| grep -i ytmusic` |

## Settings

Right-click the pill, or run `gnome-extensions prefs ytmusic-pill@lnarayanan03.github.io`.

| Setting | Values |
| --- | --- |
| Play the video in the pill | on / off (also in quick settings) |
| Video size (songs) | Small · Medium · Large · Huge |
| Video size (youtube.com) | Same as songs · Large · Bigger · Biggest |
| Video extension style | Soft colour glow · Blurred reflection |
| Ambient light | on / off |
| Panel | track name, buttons, side (left by the clock / right), title length |

## How it works

```
music.youtube.com tab ──(browser extension: beat levels, video id, queue)──┐
                                                                           ▼
media player (MPRIS) ──► gnome/player.js ──► gnome/indicator.js ◄── bridge socket
                                               │
                         videoinfo.py ◄────────┤  finds the song's video (yt-dlp)
                         videoplay.py ◄────────┘  plays its picture (GStreamer)
```

| Path | What it is |
| --- | --- |
| `gnome/` | the GNOME Shell extension |
| `gnome/extension.js` | entry point, quick settings switch, panel placement |
| `gnome/player.js` | finds media players on D-Bus (MPRIS) and follows the active one |
| `gnome/indicator.js` | the pill, its layouts and the dropdown card |
| `gnome/video.js` | video feed, the video and glow/reflection shaders |
| `gnome/strip.js` | ambient light around the pill |
| `gnome/bridge.js` | socket for the browser extension (beat levels, frames, queue) |
| `gnome/videoinfo.py` | looks up a song's YouTube video |
| `gnome/videoplay.py` | plays the video's picture, muted, and sends frames to the pill |
| `bridge/chrome-extension/` | browser extension in the YouTube Music / YouTube tab |
| `bridge/host/` | native messaging host that relays the tab's data to the pill |

Caches live in `~/.cache/ytmusic-pill/` and are safe to delete.

## Privacy

Everything runs on your computer. The browser extension sends only numbers
(beat levels), the video id and small video frames, and only to the local
socket. The pill doesn't record any audio, and it has no accounts and no
telemetry.

## Credits

The idea of a YouTube Music panel controller was inspired by
[ytmusic-gnome-extension](https://github.com/v-Woody/ytmusic-gnome-extension)
by Jamie Woodruff.

## License

GPL-3.0. See [LICENSE](LICENSE).
