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

Requirements: GNOME Shell 45–48, `python3`, `yt-dlp`, and GStreamer with the
good/bad/libav plugins.

```bash
git clone https://github.com/lnarayanan03/ytmusic-pill
cd ytmusic-pill
./install.sh
```

Then:

1. Log out and back in.
2. In Chrome, Brave, Edge or Chromium, open `chrome://extensions`, turn on
   **Developer mode**, click **Load unpacked** and pick `bridge/chrome-extension`.
3. Play something on music.youtube.com.

To remove it, run `./install.sh --uninstall`.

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
