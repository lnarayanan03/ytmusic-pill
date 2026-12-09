#!/usr/bin/python3 -I
"""Listen to what the computer is playing, for the YT Music pill's visualiser.

Used when the beat cannot come from the Chrome tab (Spotify app or web,
any other player). Reads the speakers' monitor (the sound already going out,
never the microphone), cuts it into 8 bands ~50 times a second and prints one
JSON line per frame on stdout:

    {"b": [8 levels 0..1], "r": loudness 0..1, "k": bass hit 0..1 (only on a hit)}

The bass hit ("boom") is found here, on the raw bass energy, the moment it
jumps: the shell only has to show it (finding it there, from the smoothed
bars, came late and caught the wrong hits).

No audio leaves this process: only these numbers. The stream says it is GNOME's
volume control, so the top bar does not show the microphone-in-use icon (it
skips that app because it only reads levels, which is all this does too).
Quits when stdin closes (the pill went away) or on "quit".
"""

import json
import math
import sys
import threading
import warnings

warnings.simplefilter("ignore", DeprecationWarning)

import gi
gi.require_version('Gst', '1.0')
from gi.repository import Gst, GLib  # noqa: E402

RATE = 48000          # the sound server's own rate: nothing to resample
NBANDS = 512          # spectrum bins (0 .. RATE/2), ~47 Hz each: a short window, quick to react
INTERVAL_MS = 20      # one frame every 20 ms
KICK_LO, KICK_HI = 35, 170     # the kick drum / bass hit (Hz)
FLOOR_DB = -80.0
# 8 bands (Hz): sub, bass, low-mid, mid, upper-mid, presence, brilliance, air
EDGES = [20, 60, 150, 400, 1000, 2500, 5000, 10000, 18000]


def main():
    Gst.init(None)
    pipe = Gst.parse_launch(
        # a small capture buffer: the default (200 ms) put the bars that far
        # behind the sound
        'pulsesrc name=src device=@DEFAULT_MONITOR@ buffer-time=40000 latency-time=10000 '
        'client-name="YT Music Pill visualiser" '
        f'! audioconvert ! audioresample ! audio/x-raw,channels=1,rate={RATE} '
        f'! spectrum bands={NBANDS} threshold={int(FLOOR_DB)} interval={INTERVAL_MS * 1000000} '
        'post-messages=true message-magnitude=true ! fakesink sync=false')
    props = Gst.Structure.new_from_string(
        'props, application.id=(string)org.gnome.VolumeControl, '
        'application.name=(string)"YT Music Pill", media.role=(string)music')
    pipe.get_by_name('src').set_property('stream-properties', props)
    bin_hz = (RATE / 2) / NBANDS
    groups = []
    for lo, hi in zip(EDGES, EDGES[1:]):
        a = max(0, int(lo / bin_hz))
        b = max(a + 1, int(math.ceil(hi / bin_hz)))
        groups.append((a, min(NBANDS, b)))
    kick_bins = (max(1, int(KICK_LO / bin_hz)), max(2, int(math.ceil(KICK_HI / bin_hz)) + 1))
    loop = GLib.MainLoop()
    out = sys.stdout
    # bass energy (dB): its slow average and the last frame, for the hits
    # 'warm': frames still to wait after starting, while the averages settle
    # (they started far below the song, so its first frames all looked like
    # big hits: a burst of 4 flashes every time a song started or resumed)
    kk = {'avg': None, 'prev': 0.0, 'since': 1.0, 'dev': 3.0, 'warm': int(0.5 / (INTERVAL_MS / 1000.0))}
    dt = INTERVAL_MS / 1000.0

    def bass_hit(vals):
        """Strength 0..1 when the bass jumps well above where it has been."""
        a, b = kick_bins
        p = sum(10 ** (v / 10.0) for v in vals[a:b])
        e = 10.0 * math.log10(max(p, 1e-12))
        if kk['avg'] is None:
            kk['avg'] = kk['prev'] = e
        rise = e - kk['prev']
        kk['prev'] = e
        kk['since'] += dt
        above = e - kk['avg']
        # the average follows over ~0.4 s, the usual swing over ~1.5 s
        kk['avg'] += (e - kk['avg']) * min(1.0, dt / 0.4)
        kk['dev'] += (abs(above) - kk['dev']) * min(1.0, dt / 1.5)
        thr = max(2.5, 0.9 * kk['dev'])
        if kk['warm'] > 0:
            kk['warm'] -= 1
            return 0.0
        if e > -55 and kk['since'] > 0.14 and rise > 1.2 and above > thr:
            kk['since'] = 0.0
            return round(min(1.0, 0.45 + (above - thr) / 10.0), 3)
        return 0.0

    def on_msg(_bus, msg):
        if msg.type == Gst.MessageType.ELEMENT:
            st = msg.get_structure()
            if st and st.get_name() == 'spectrum':
                # magnitudes come as a GstValueList: read them via the string form
                ok, mags = st.get_list('magnitude') if hasattr(st, 'get_list') else (False, None)
                vals = None
                if ok and mags is not None:
                    vals = [mags.get_nth(i) for i in range(mags.n_values)]
                else:
                    s = st.to_string()
                    i = s.find('magnitude=(float){')
                    if i >= 0:
                        j = s.find('}', i)
                        vals = [float(x) for x in s[i + 18:j].split(',')]
                if not vals:
                    return
                bands = []
                for a, b in groups:
                    # loudest bin in the band (dB) -> 0..1
                    db = max(vals[a:b])
                    bands.append(round(max(0.0, (db - FLOOR_DB) / -FLOOR_DB) ** 1.6, 4))
                loud = sum(bands) / len(bands)
                frame = {'b': bands, 'r': round(loud, 4)}
                k = bass_hit(vals)
                if k > 0:
                    frame['k'] = k
                try:
                    out.write(json.dumps(frame) + '\n')
                    out.flush()
                except (BrokenPipeError, OSError):
                    loop.quit()
        elif msg.type in (Gst.MessageType.ERROR, Gst.MessageType.EOS):
            if msg.type == Gst.MessageType.ERROR:
                err, _dbg = msg.parse_error()
                sys.stderr.write(f'audiotap: {err.message}\n')
            loop.quit()

    bus = pipe.get_bus()
    bus.add_signal_watch()
    bus.connect('message', on_msg)

    def read_stdin():
        for line in sys.stdin:
            if line.strip() == 'quit':
                break
        GLib.idle_add(loop.quit)

    threading.Thread(target=read_stdin, daemon=True).start()
    pipe.set_state(Gst.State.PLAYING)
    try:
        loop.run()
    finally:
        pipe.set_state(Gst.State.NULL)


if __name__ == '__main__':
    main()
