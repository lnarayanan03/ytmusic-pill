# YT Music Pill

A music pill for the GNOME top bar. While a song plays, the pill turns into the
song's own video. It also has a soft glow or a blurred reflection, ambient
light, a live visualiser that follows the beat, and playback controls. It works
with YouTube Music and YouTube, and with Spotify or any other player that shows
up in GNOME's media controls.

**Version 2.1.0** · GNOME Shell 45–48 · Linux only

> **Windows and macOS: not available yet.** YT Music Pill is a GNOME Shell
> extension, so it runs only on Linux desktops that use GNOME (Ubuntu, Fedora,
> Arch with GNOME, and others). Versions for Windows and macOS are planned but
> not ready. KDE, XFCE, Cinnamon and other Linux desktops are not supported
> either.

---

## Contents

- [Features](#features)
- [Requirements](#requirements)
- [Install](#install)
- [Keeping it: updates, the cloned folder, uninstalling](#keeping-it-updates-the-cloned-folder-uninstalling)
- [Using the pill](#using-the-pill)
- [Settings explained](#settings-explained)
- [Troubleshooting](#troubleshooting)
- [How it works](#how-it-works)
- [Privacy](#privacy)
- [What's new in 2.2.0](#whats-new-in-220)
- [What's new in 2.1.0](#whats-new-in-210)
- [What's new in 2.0.0](#whats-new-in-200)

---

## Features

### Song video in the pill
- The pill finds the video of the song that is playing and plays it **muted**,
  in sync with the music you hear.
- Songs that have no video of their own (for example Spotify tracks or YouTube
  Music "audio only" songs) are matched on YouTube by **song name and artist**.
- The top bar grows taller to fit the video, and windows move down, so nothing
  gets covered.
- The **down arrow** button (left of *previous*) moves the video out of the top
  bar into the floating window.
- The album cover appears straight away and holds the place until the video is
  ready. It takes a few seconds the first time a song plays.
- Black bars (letterboxing) are detected and cut, so the picture fills the pill.
- **Hover** over the video to bring up the controls: the buttons and title stay
  dimmed until you hover, then light up, and a red **✕** appears in the
  top-right corner. Clicking ✕ turns the video off at once, and the music keeps
  playing. The visualiser stays at full brightness the whole time.
- When you **pause**, the pill shrinks back to the normal pill after a second,
  and it grows again when you press play. The floating window stays as it is.
- **Livestreams** play at their live point.

### Floating video window
- If you prefer, the video can play in its **own window** instead of the top
  bar, and the pill stays small.
- Drag it anywhere. Resize it from **any edge or corner**; it keeps the video's
  shape.
- Adjust its **opacity**, from 20% (see-through, so you can watch while you work)
  up to fully solid.
- **✕** (top-right) closes the video, and the music keeps playing. The **up
  arrow** button, just left of the opacity slider, sends the video back to the
  top bar (the pill's **down arrow** sends it here again).
- It can **hide while paused** and come back when you press play (a setting).
- It remembers its position and size.

### youtube.com mode
- Watch a normal YouTube video in the top bar while you work. It shows the whole
  16:9 picture, and the controls appear when you hover (including the down
  arrow to move it to the floating window).

### Pauses when you step away
- Locking the screen or putting the computer to sleep **pauses the music**.
  This works with Caffeine on too (Caffeine only keeps the screen awake).
  Press play when you are back.

### Visualiser and beat effects
- **Full** visualiser: bars across the whole pill. **Compact**: small mirrored
  bars at the left, the same style as the bars beside the video. Or **off**.
- Bars adjust to each song's loudness on their own, so quiet songs still move
  and loud songs don't stay maxed out.
- **Beat effects** fire once on every bass hit, right on the beat, and each one
  can be switched on or off separately:
  - **Glow**: the pill's edge lights up in the song's colour.
  - **Vibration**: a light shake of a pixel or two.
  - **Size pulse**: the pill grows a little and springs back.
- The effects ease in for a moment when music starts or resumes, so you don't
  get a burst of flashes at the start.
- Where the beat comes from:
  - **YouTube / YouTube Music**: the browser extension sends beat levels from
    the tab. These are numbers only; no audio leaves the tab.
  - **Spotify (desktop or web) and other apps**: the pill reads the levels of the
    sound going to your speakers or headphones. It never uses the microphone and
    records nothing.

### Look
- **Glass finish** on the pill, the video and the floating window: a thin bright
  rim, a soft sheen, and frosted edges with a gentle glow when you hover.
- **Condensation**: like a cold glass of water. Each song starts with barely any
  rain, a fine mist with drops gathering at the edges, merging and now and then
  running down. You choose whether it stays light or builds up over the song.
  It fades with the floating window's opacity.
- **Tail styles**: a *soft colour glow* or a *blurred reflection* that carries
  the picture out to the right of the video.
- **Ambient light** in the video's colours around the pill.
- **Normal pill** when no video is playing: colours from the album art, buttons,
  title and progress.
- **Dropdown card** (click the pill): seek bar, volume and a big video.
- **Quick settings switch** called "Song video" to turn the video on or off fast.

---

## Requirements

- **Linux with GNOME Shell 45–48**: Ubuntu 23.10–25.04, Fedora 39–42, Arch, and
  others. Check yours with `gnome-shell --version`.
- **python3** with GObject (`python3-gi`).
- **yt-dlp**, a recent version: `pipx install yt-dlp`. Distro packages are often
  too old for YouTube.
- **deno or node**, because yt-dlp needs a JavaScript runtime for YouTube.
- **GStreamer** with the base, good, bad and libav plugins. The good plugins
  include `pulsesrc` and `spectrum`, which the visualiser uses for Spotify and
  other apps.
- A **Chrome-based browser** (Chrome, Chromium, Brave, Edge, Vivaldi) installed
  as a normal package, *not* Snap or Flatpak. Their sandbox blocks the link to
  the pill. You only need it for the YouTube / YouTube Music beat and queue.
  Firefox isn't supported.

| Distro | Command |
| --- | --- |
| Ubuntu / Debian | `sudo apt install python3-gi gir1.2-gstreamer-1.0 gir1.2-gst-plugins-base-1.0 gstreamer1.0-plugins-good gstreamer1.0-plugins-bad gstreamer1.0-libav gstreamer1.0-pulseaudio libglib2.0-bin pipx nodejs && pipx install yt-dlp` |
| Fedora | `sudo dnf install python3-gobject gstreamer1-plugins-base gstreamer1-plugins-good gstreamer1-plugins-bad-free gstreamer1-plugin-libav pipx nodejs && pipx install yt-dlp` |
| Arch | `sudo pacman -S python-gobject gst-plugins-base gst-plugins-good gst-plugins-bad gst-libav python-pipx nodejs && pipx install yt-dlp` |

`./install.sh` checks all of this before it installs anything and tells you
exactly what is missing and which command adds it.

---

## Install

```bash
git clone https://github.com/lnarayanan03/ytmusic-pill
cd ytmusic-pill
./install.sh
```

Then:

1. **Log out and back in.** On Wayland, GNOME loads new extensions only at login.
2. **Add the browser extension** (for YouTube / YouTube Music): open
   `chrome://extensions` (or `brave://extensions`, `edge://extensions`), turn on
   **Developer mode**, click **Load unpacked**, and pick the
   `bridge/chrome-extension` folder inside the clone.
3. Play something on music.youtube.com, YouTube or Spotify.

---

## Keeping it: updates, the cloned folder, uninstalling

**Keep the cloned folder.** The browser loads its extension straight from
`bridge/chrome-extension`, so if you delete or move the folder, the YouTube beat
and queue stop working. The GNOME part is copied into
`~/.local/share/gnome-shell/extensions/` and keeps working anyway.

**To update to a new version:**

```bash
cd ytmusic-pill
git pull
./install.sh
```

Then log out and back in, and click the reload ↻ button for the extension in
`chrome://extensions`. Your settings stay as they were.

**Keep yt-dlp up to date.** YouTube changes often. If videos stop appearing,
run `pipx upgrade yt-dlp` first.

**To turn it off without removing it:** use the Extensions app, or run
`gnome-extensions disable ytmusic-pill@lnarayanan03.github.io`.

**To remove it completely:**

```bash
./install.sh --uninstall
```

Then remove the extension in `chrome://extensions` and delete the cloned folder.
Caches in `~/.cache/ytmusic-pill/` are safe to delete at any time.

---

## Using the pill

| Action | What it does |
| --- | --- |
| Click the pill | Opens the card with seek bar, volume and a big video |
| Right-click the pill | Opens the settings |
| Buttons in the pill | Move video to floating window (down arrow) · previous · play/pause · next |
| Hover the video in the top bar | Lights up the buttons and shows a brightness slider and a red **✕** |
| Top-bar video: drag the bottom-right corner | Resizes the video pill (saved as a custom size) |
| Hover any button on the video | Shows the button's name |
| Red **✕** on the top-bar video | Turns the video off; the music keeps playing (turn it back on with *Show the video*) |
| Pause | After a second, the pill shrinks back to the normal pill |
| Quick settings → **Song video** | Turns the video on or off |
| Floating window: drag | Moves it |
| Floating window: drag an edge or corner | Resizes it |
| Floating window: click | Play / pause |
| Floating window: scroll | Changes the opacity |
| Floating window: **swap** button | Switches between the video alone and the whole video pill |
| Floating window: **up arrow** button (left of the opacity slider) | Sends the video back to the top bar |
| Floating window: **✕** | Closes the video; the music keeps playing (turn it back on with *Show the video*) |
| Lock the screen / sleep | Pauses the music |

---

## Settings explained

Open them by right-clicking the pill, or run
`gnome-extensions prefs ytmusic-pill@lnarayanan03.github.io`.
Most changes apply right away. **Side of the top bar** is the exception: it
needs you to log out and back in.

### Video page

| Setting | Options (default **bold**) | What it does |
| --- | --- | --- |
| **Show the video** | **on** / off | Plays the song's video. Off = the plain music pill. Same as the "Song video" quick setting. |
| **Where it plays** | **In the top bar** / In a floating window | Top bar: the pill becomes the video. Floating window: the pill stays small, and the video gets its own window. |
| **Brightness** | 30–**100**% | How bright the video picture is, in the top bar and the floating window. The glass and controls stay as they are. Also the slider on the top-bar video. |
| **Hide while paused** | **on** / off | On = the video goes away when you pause (the top bar goes back to the small pill, the floating window closes) and comes back when you play. Off = it stays on the paused picture. |
| **Dim title and buttons** | **on** / off | On = the title and buttons fade down a second after the pointer leaves. Off = they always stay bright. The visualiser and progress line are always bright. |

*In the top bar* (shown when the video plays in the top bar):

| Setting | Options (default **bold**) | What it does |
| --- | --- | --- |
| **Size for songs** | Small / **Medium** / Large / Huge | How much taller the top bar gets while a song's video plays. *Huge* is as big as fits before the clock. |
| **Size for youtube.com** | Same as songs / **Large** / Bigger / Biggest | The same, for normal YouTube videos. Windows move down, so nothing is covered. |
| **Beside the video** | **Soft colour glow** / Blurred reflection | How the part of the pill to the right of the video looks. |
| **Ambient light** | **on** / off | A soft light in the video's colours around the pill. |

*Floating window* (shown when the video plays in a floating window):

| Setting | Options (default **bold**) | What it does |
| --- | --- | --- |
| **Style** | **Video alone** / Video pill | Video pill = the whole top-bar video pill (video, rolling title, buttons, visualiser) floating. The swap button on the window switches too. |
| **Opacity** | 20–**100**% | Lower lets you see your work through the video. You can also scroll on the window. |
| **Position and size → Reset** | button | Puts the window back in the bottom-right corner at its normal size. |

### Visualiser page

| Setting | Options (default **bold**) | What it does |
| --- | --- | --- |
| **Style** | **Full** / Compact / Off | Bars in the pill when no video is showing. With a video, small bars sit next to the buttons. |
| **Glow** | **on** / off | The pill's edge lights up in the song's colour on every bass hit. |
| **Vibration** | **on** / off | A light shake on every bass hit. |
| **Size pulse** | on / **off** | The pill grows a little and springs back on every bass hit. |
| **Strength** | Soft / **Medium** / Strong | How hard all of the beat effects hit. |
| **Follow any app's sound** | **on** / off | Needed for Spotify and other apps. Reads the levels of the sound going to your speakers or headphones (never the microphone), only while music plays. YouTube and YouTube Music use the browser link instead. |

### Panel page

| Setting | Options (default **bold**) | What it does |
| --- | --- | --- |
| **Song name** | **on** / off | Title and artist next to the buttons. |
| **Buttons** | **on** / off | Previous, play/pause and next in the pill. |
| **Longest title** | 10–100, **60** | How many characters show before the title is cut. |
| **Side of the top bar** | **Left (next to the clock)** / Right | Where the pill sits. Applies after you log out and back in. |

*Look* (applies to the pill, the top-bar video and the floating window alike):

| Setting | Options (default **bold**) | What it does |
| --- | --- | --- |
| **Glass** | **on** / off | Glass finish: thin bright rim, soft sheen, frosted edges and a gentle glow on hover. |
| **Condensation** | **on** / off | Mist and water drops on the glass, with drops now and then running down. |
| **Rain over a song** | Stays light / **A bit stronger** / Stronger | Every song starts with barely any rain; this sets how much it builds. A change applies from the next song. |

---

## Troubleshooting

| Problem | What to do |
| --- | --- |
| No pill after installing | Log out and back in. Then check that `gnome-extensions info ytmusic-pill@lnarayanan03.github.io` says *ENABLED* / *ACTIVE*. |
| "Extension is not compatible" | Your GNOME is outside 45–48 (`gnome-shell --version`). |
| Pill shows, but no video | Update yt-dlp (`pipx upgrade yt-dlp`) and make sure `deno` or `node` is installed. The first video of a song takes a few seconds. |
| No visualiser on YouTube | Load the browser extension (Install, step 2), use a browser that isn't Snap or Flatpak, and run `./install.sh` again after installing the browser. |
| No visualiser on Spotify | Turn on **Follow any app's sound**, and make sure the GStreamer good plugins (and, on Debian/Ubuntu, `gstreamer1.0-pulseaudio`) are installed. |
| Floating window disappeared | You closed it with ✕. Turn **Show the video** back on. Use **Reset** if it went off-screen. |
| Video in the top bar disappeared | You may have clicked the red ✕ that appears on hover. Turn **Show the video** (or the *Song video* quick setting) back on. |
| Video is choppy or the CPU is busy | Pick a smaller size, or switch **Song video** off in quick settings. |
| See what went wrong | `journalctl --user -b -o cat /usr/bin/gnome-shell \| grep -i ytmusic` |

---

## How it works

```
music.youtube.com tab ──(browser extension: beat levels, video id, queue)──┐
                                                                           ▼
media player (MPRIS) ──► gnome/player.js ──► gnome/indicator.js ◄── bridge socket
                                               │
                         videoinfo.py ◄────────┤  finds the song's video (yt-dlp)
                         videoplay.py ◄────────┤  plays its picture (GStreamer)
                         audiotap.py  ◄────────┘  sound levels for other apps
```

| Path | What it is |
| --- | --- |
| `gnome/extension.js` | entry point, quick settings switch, panel placement |
| `gnome/player.js` | finds media players on D-Bus (MPRIS) and follows the active one |
| `gnome/indicator.js` | the pill, its layouts, the visualiser and the dropdown card |
| `gnome/float.js` | the floating video window |
| `gnome/video.js` | video feed, the video and glow/reflection shaders |
| `gnome/beat.js` | beat detection and auto-ranged bars |
| `gnome/sound.js`, `gnome/audiotap.py` | sound levels from the speakers/headphones output (Spotify and other apps) |
| `gnome/glass.js` | glass rim, frosted edges and the condensation / rain shader |
| `gnome/strip.js` | ambient light around the pill |
| `gnome/bridge.js` | socket for the browser extension (beat levels, frames, queue) |
| `gnome/videoinfo.py` | looks up a song's YouTube video |
| `gnome/videoplay.py` | plays the video's picture, muted, and sends frames to the pill |
| `bridge/chrome-extension/` | browser extension in the YouTube Music / YouTube tab |
| `bridge/host/` | native messaging host that passes the tab's data to the pill |

## Privacy

Everything runs on your computer. The browser extension sends only numbers
(beat levels), the video id and small video frames, and only to a local socket.
For other apps, the pill reads only sound *levels* from the output and never
from the microphone. It doesn't record or save any audio, and it has no
accounts and no telemetry.

## What's new in 2.2.0

- **Floating video pill**: the floating window can now be the whole top-bar
  video pill (video, rolling title, buttons, visualiser, glass and rain), not
  only the video. Switch with the new swap button or *Floating window → Style*.
  The top bar keeps the small music pill while it floats.
- **Resize the top-bar video by dragging**: hover it and drag the curved grip in
  the bottom-right corner.
- **Hover labels** on the buttons of the video pill and the floating window.
- **Dim title and buttons** setting: turn it off to keep them always bright. The
  mist stays, drawn as a soft glow round the letters so they stay sharp.
- **Brightness** applies to the floating window too, and is also in Settings.
  The floating window's opacity now fades only the video; the glass rim and the
  rain stay.
- **Hide while paused** moved to *Song video* and now applies to the top-bar
  video too.
- Fixed: text and buttons spilling into the rounded corners at small sizes.

## What's new in 2.1.0

- **Black bars** are cut about a second after a video starts (was up to 10
  seconds, or never). Each side is judged on its own, so a dark picture at the
  bottom no longer hides a clear bar at the top. Videos without bars are left
  alone.
- **Controls under the glass**: on the top-bar video and the floating window the
  controls now sit under the glass, so drops bend and light them and the mist
  veils them, softly enough to stay readable.
- **Glass finish on the plain pill**: the buttons, the title box and the cover
  get glass panes (no rain on the plain pill).
- **Video brightness**: hover the top-bar video and use the new slider next to
  the close button to dim only the video (30–100%). The glass and rain stay as
  they are.
- Fixed: a scrolling title didn't dim with the other controls when the pointer
  left the pill.

## What's new in 2.0.0

- **Glass finish** and **condensation / rain** on the pill, the top-bar video and
  the floating window, with a *Rain over a song* setting.
- Floating window: **hide while paused**, the glass and rain fade with the
  opacity slider, the *back to the top bar* button now sits left of the opacity
  slider, and the corners no longer show a dark frame or a sliver of video.
- Top-bar video: no video showing past the white rim, the title and artist sit a
  little further from the rounded corner, and the dimmed controls fade faster
  (about a second) after the pointer leaves.
- When a tab shows the browser's logo instead of a cover, the song's YouTube
  thumbnail is used.
- **Black bars** are found in about 2 seconds (was 7 or more), each side on its own, even
  with a watermark or subtitles on the bar, and they are now really cut in the
  wide top-bar pill and the floating window.
- Fixed: the video could stop playing on a song change.

## Credits

The idea of a YouTube Music panel controller was inspired by
[ytmusic-gnome-extension](https://github.com/v-Woody/ytmusic-gnome-extension)
by Jamie Woodruff.

## License

GPL-3.0. See [LICENSE](LICENSE).
