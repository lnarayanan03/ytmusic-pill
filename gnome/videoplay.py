#!/usr/bin/python3 -I
"""Play a YouTube video (picture only, no sound) for the YT Music pill.

The pill runs this with the video id. yt-dlp downloads the video's picture
track (480p, no sound) and GStreamer plays it WHILE it downloads: once the
first BUFFER_S seconds are in, frames start (the pill holds the song until
then, so song and video begin together). Every frame goes to stdout as raw
RGB when the song's clock reaches it:

    b"YTVF" + u32 width + u32 height + u32 position_ms + u32 stride + stride*height bytes

Frames come out at exactly the size the pill shows them (cut to its shape,
letterbox bars trimmed), so the pill puts them on screen as they are:
    size <w> <h>           the size wanted now (device pixels); h 0 = keep aspect
Status "aspect" tells the picture's own shape (without bars).
    b"YTVS" + u32 length + JSON          (status: ready / error / eos)

Commands come on stdin, one per line:
    pos <seconds> <rate>   where the video should be now (seeks if it is off)
    play | pause | quit

A livestream has no file and no position: yt-dlp names its HLS address and
GStreamer plays it in real time from its live point ("ready" says live: true;
pos is ignored, pause / play hold and go on).

The file lives only as long as this process: it is deleted when the pill
stops the video (song over / skipped / video switched off). Files left by a
killed helper are removed by the next one.
"""

import argparse
import atexit
import glob
import json
import os
import shutil
import signal
import struct
import subprocess
import sys
import threading
import time

import gi

gi.require_version("Gst", "1.0")
from gi.repository import GLib, Gst  # noqa: E402

BASE = os.path.join(os.environ.get("XDG_CACHE_HOME") or os.path.expanduser("~/.cache"), "ytmusic-pill")
VIDEOS = os.path.join(BASE, "videos")
# the pill shows it ~200-400 px wide: 360p is plenty (less to download and decode)
FORMAT = ("bv*[height<=360][vcodec^=avc1]/bv*[height<=480][vcodec^=avc1]/"
          "bv*[height<=720][vcodec^=avc1]/bv*[height<=480][ext=mp4]")


def format_for(h):
    """The source quality follows the size it is shown at (device px): the
    smallest of 360/480/720p that is >= 1.6x that height, so the lanczos
    downscale stays sharp without downloading or decoding more than needed
    (H.264 is decoded on the GPU by vah264dec)."""
    want = max(1, h) * 1.6
    top = next((L for L in (360, 480, 720) if L >= want), 720)
    return (f"bv*[height<={top}][vcodec^=avc1]/bv*[height<=720][vcodec^=avc1]/"
            f"bv*[height<={top}][ext=mp4]/bv*[height<=720][ext=mp4]")


def live_format_for(h):
    """A livestream comes as HLS: its video-only (else muxed) variant at the
    same quality rule as above."""
    want = max(1, h) * 1.6
    top = next((L for L in (360, 480, 720) if L >= want), 720)
    return (f"bv*[height<={top}][protocol^=m3u8]/b[height<={top}][protocol^=m3u8]/"
            f"bv*[height<=720][protocol^=m3u8]/b[protocol^=m3u8]")


LIVE_FORMAT = live_format_for(0)
DRIFT_S = 1.0          # off by more than this: jump; less: eased back in
BUFFER_S = 12.0        # seconds of video downloaded before the first frame
BUFFER_MIN_S = 5.0     # ...or this much, if the download is slow (after BUFFER_WAIT_S)
BUFFER_WAIT_S = 5.0
FEED_MAX = 2 << 20     # bytes queued into GStreamer at most (RAM stays small)
AHEAD_S = 300.0        # windowed download: keep this much ahead of the play position...
BEHIND_S = 300.0       # ...and this much behind it; everything else is deleted
REQ_MAX = 2 << 20      # bytes per HTTP request (neighbouring pieces fetched together)


out_lock = threading.Lock()


def emit(kind, payload):
    with out_lock:
        try:
            sys.stdout.buffer.write(kind + payload)
            sys.stdout.buffer.flush()
        except (BrokenPipeError, ValueError):
            cleanup()
            os._exit(0)


def status(**d):
    b = json.dumps(d).encode()
    emit(b"YTVS", struct.pack("<I", len(b)) + b)


def find_ytdlp():
    home = os.path.expanduser("~")
    extra = [f"{home}/.local/bin", f"{home}/.local/share/pipx/venvs/yt-dlp/bin",
             "/usr/local/bin", "/usr/bin", "/snap/bin"]
    path = os.pathsep.join([os.environ.get("PATH", "")] + extra)
    return shutil.which("yt-dlp", path=path)


def find_node():
    for name in ("deno", "node"):
        p = shutil.which(name)
        if p:
            return name, p
    nodes = sorted(glob.glob(os.path.expanduser("~/.nvm/versions/node/*/bin/node")))
    if nodes:
        return "node", nodes[-1]
    return None, None


def probe_live(vid):
    """The HLS address of this video if it is a livestream now, else None.
    (The visionos client the windowed download uses refuses livestreams, so
    this asks with yt-dlp's default client.)"""
    ytdlp = find_ytdlp()
    if not ytdlp:
        return None
    argv = [ytdlp, "-q", "--no-warnings", "--no-playlist", "-j", "-f", LIVE_FORMAT]
    rt, rp = find_node()
    if rt:
        argv += ["--js-runtimes", f"{rt}:{rp}"]
    argv.append("https://www.youtube.com/watch?v=" + vid)
    try:
        r = subprocess.run(argv, stdin=subprocess.DEVNULL, capture_output=True, timeout=60)
        j = json.loads(r.stdout) if r.returncode == 0 else {}
    except (OSError, subprocess.TimeoutExpired, ValueError):
        return None
    url = j.get("url") or ""
    if j.get("is_live") and url.startswith("https://"):
        return url
    return None


def pid_alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def sweep():
    """Remove videos nobody is playing (older cache files, killed helpers)."""
    os.makedirs(VIDEOS, mode=0o700, exist_ok=True)
    for f in os.listdir(VIDEOS):
        parts = f.split(".")
        if len(parts) >= 3 and parts[-2].isdigit() and pid_alive(int(parts[-2])):
            continue          # <vid>.<pid>.<ext> of a helper still running
        full = os.path.join(VIDEOS, f)
        if os.path.isdir(full):
            shutil.rmtree(full, ignore_errors=True)
            continue
        try:
            os.unlink(full)
        except OSError:
            pass
    old = os.path.join(BASE, "streams")           # stream-address cache of an older version
    if os.path.isdir(old):
        shutil.rmtree(old, ignore_errors=True)


class Download:
    """yt-dlp writes the picture track into our file as it arrives."""

    def __init__(self, vid):
        ytdlp = find_ytdlp()
        if not ytdlp:
            raise RuntimeError("yt-dlp is not installed")
        tag = f"{vid}.{os.getpid()}"
        self.path = os.path.join(VIDEOS, tag + ".mp4")
        self.info = os.path.join(VIDEOS, tag + ".info")
        self.cond = threading.Condition()
        self.bytes = 0
        self.total = 0
        self.duration = 0.0
        self.done = False
        self.error = None
        self.t0 = time.monotonic()
        argv = [ytdlp, "-q", "--no-warnings", "--no-playlist", "--no-part", "--no-simulate",
                "--print-to-file", "before_dl:%(filesize,filesize_approx|0)s %(duration|0)s", self.info,
                "-f", FORMAT, "-o", "-"]
        rt, rp = find_node()
        if rt:
            argv += ["--js-runtimes", f"{rt}:{rp}"]
        argv.append("https://www.youtube.com/watch?v=" + vid)
        self.proc = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                     stderr=subprocess.PIPE)
        self.file = open(self.path, "wb")
        threading.Thread(target=self._read, daemon=True).start()

    def _read_info(self):
        try:
            with open(self.info) as f:
                a = f.read().split()
            self.total = int(float(a[0])) if a and a[0] not in ("NA", "None") else 0
            self.duration = float(a[1]) if len(a) > 1 and a[1] not in ("NA", "None") else 0.0
        except (OSError, ValueError, IndexError):
            pass

    def _read(self):
        out = self.proc.stdout
        while True:
            chunk = out.read1(256 << 10)
            if not chunk:
                break
            self.file.write(chunk)
            self.file.flush()
            with self.cond:
                if not self.total:
                    self._read_info()
                self.bytes += len(chunk)
                self.cond.notify_all()
        rc = self.proc.wait()
        err = self.proc.stderr.read().decode(errors="ignore").strip().splitlines()
        self.file.close()
        with self.cond:
            if rc == 0 and self.bytes > 0:
                self.done = True
                self.total = self.bytes
            else:
                self.error = "yt-dlp: " + ((err or ["no video"])[-1][:200])
            self.cond.notify_all()

    def seconds(self):
        """How many seconds of video are downloaded (about)."""
        if self.done:
            return float("inf")
        if self.total > 0 and self.duration > 0:
            return self.bytes / self.total * self.duration
        return self.bytes / 110000.0          # ~0.9 Mbit/s, a 480p track

    def stop(self):
        try:
            self.proc.kill()
        except OSError:
            pass



def _boxes(buf, start=0):
    """(type, offset, size) of the MP4 boxes in buf from start (stops at a cut-off one)."""
    i = start
    while i + 8 <= len(buf):
        size = struct.unpack(">I", buf[i:i + 4])[0]
        typ = buf[i + 4:i + 8].decode("latin-1")
        hdr = 8
        if size == 1:
            if i + 16 > len(buf):
                return
            size = struct.unpack(">Q", buf[i + 8:i + 16])[0]
            hdr = 16
        if size < hdr:
            return
        yield typ, i, size
        i += size


def _parse_sidx(b, off):
    """sidx box at off: (timescale, [(start_s, end_s, byte_off, byte_size), ...])."""
    ver = b[off + 8]
    p = off + 12
    _ref, scale = struct.unpack(">II", b[p:p + 8])
    p += 8
    if ver == 0:
        ept, first = struct.unpack(">II", b[p:p + 8])
        p += 8
    else:
        ept, first = struct.unpack(">QQ", b[p:p + 16])
        p += 16
    p += 2
    count = struct.unpack(">H", b[p:p + 2])[0]
    p += 2
    size = struct.unpack(">I", b[off:off + 4])[0]
    at = off + size + first
    t = ept
    out = []
    for _ in range(count):
        ref, dur, _sap = struct.unpack(">III", b[p:p + 12])
        p += 12
        if ref & 0x80000000:
            raise ValueError("nested sidx")
        n = ref & 0x7FFFFFFF
        out.append((t / scale, (t + dur) / scale, at, n))
        at += n
        t += dur
    return out


class Window:
    """Windowed download for long videos: yt-dlp only finds the stream's
    address; the video's own index (its sidx box: time -> bytes) tells which
    bytes hold which seconds, and only the pieces around the play position
    are fetched: AHEAD_S ahead of it, BEHIND_S kept behind it, the rest
    deleted. A jump anywhere starts fetching there. Pieces live as small
    files next to each other in a folder of this process (deleted on quit)."""

    windowed = True

    def __init__(self, vid):
        ytdlp = find_ytdlp()
        if not ytdlp:
            raise RuntimeError("yt-dlp is not installed")
        self.vid = vid
        self.ytdlp = ytdlp
        self.dir = os.path.join(VIDEOS, f"{vid}.{os.getpid()}.d")
        os.makedirs(self.dir, mode=0o700, exist_ok=True)
        self.path = self.dir
        self.info = os.path.join(VIDEOS, f"{vid}.{os.getpid()}.info")
        self.cond = threading.Condition()
        self.duration = 0.0
        self.frags = []          # (start_s, end_s, byte_off, byte_size)
        self.init = b""          # ftyp + moov: what the decoder needs before any piece
        self.have = set()        # pieces on disk
        self.pos = 0.0           # where playback is (set by the player)
        self.done = False        # never "complete": seeks are always by rebuild
        self.error = None
        self.ok = None           # None = still finding out, True = windowed works, False = fall back
        self.t0 = time.monotonic()
        self.url = None
        self.headers = {}
        self.quitting = False
        self.use_param = False   # googlevideo wants &range= instead of a Range header
        self._proc = None
        self._ydl = None         # yt-dlp's own web client: googlevideo refuses plain requests
        threading.Thread(target=self._run, daemon=True).start()

    # ---- address and index ----------------------------------------------------

    def _resolve(self):
        # the visionOS client's addresses can be read in parts (the TV
        # client's answer 403 to that); it needs no JavaScript either
        argv = [self.ytdlp, "-q", "--no-warnings", "--no-playlist", "-j", "-f", FORMAT,
                "--extractor-args", "youtube:player_client=visionos"]
        argv.append("https://www.youtube.com/watch?v=" + self.vid)
        self._proc = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                      stderr=subprocess.PIPE)
        out, err = self._proc.communicate(timeout=60)
        if self._proc.returncode != 0:
            raise RuntimeError("yt-dlp: " + (err.decode(errors="ignore").strip().splitlines() or ["no video"])[-1][:200])
        j = json.loads(out)
        url = j.get("url")
        if not url or j.get("protocol", "https") not in ("https", "http"):
            raise ValueError("no plain https stream")
        self.url = url
        self.headers = {k: v for k, v in (j.get("http_headers") or {}).items() if isinstance(v, str)}
        self.duration = float(j.get("duration") or 0)

    def _client(self):
        if self._ydl is None:
            # yt-dlp is a zip of Python modules: its request code is used as is
            if self.ytdlp not in sys.path:
                sys.path.insert(0, self.ytdlp)
            import yt_dlp  # noqa: E402
            from yt_dlp.networking import Request
            self._Request = Request
            self._ydl = yt_dlp.YoutubeDL({"quiet": True, "no_warnings": True})
        return self._ydl

    def _get(self, a, b):
        """Bytes a..b (inclusive) of the stream."""
        ydl = self._client()
        last = None
        for attempt in range(4):
            if self.quitting:
                raise RuntimeError("quit")
            url, hdr = self.url, dict(self.headers)
            if self.use_param:
                url += ("&" if "?" in url else "?") + f"range={a}-{b}"
            else:
                hdr["Range"] = f"bytes={a}-{b}"
            try:
                r = ydl.urlopen(self._Request(url, headers=hdr))
                try:
                    data = r.read()
                finally:
                    r.close()
                if len(data) != b - a + 1:
                    if len(data) > b - a + 1 and not self.use_param:
                        # server ignored Range: ask with the url parameter instead
                        self.use_param = True
                        continue
                    raise ValueError(f"short read {len(data)}/{b - a + 1}")
                return data
            except Exception as e:
                last = e
                code = getattr(getattr(e, "response", None), "status", None) or getattr(e, "status", None)
                if code not in (403, 410):
                    time.sleep(0.5 + attempt)
                    continue
                if not self.use_param and attempt == 0:
                    self.use_param = True
                else:
                    # the address ran out (they last a few hours): ask again
                    self._resolve()
        raise RuntimeError(f"fetch failed: {last}")

    def _index(self):
        head = self._get(0, 65535)
        moov_end, sidx = 0, None
        for typ, off, size in _boxes(head):
            if typ == "moov":
                moov_end = off + size
            elif typ == "sidx":
                if off + size > len(head):
                    head += self._get(len(head), off + size + 4095)
                sidx = off
                break
            elif typ in ("moof", "mdat"):
                break
        if not moov_end or sidx is None or moov_end > len(head):
            raise ValueError("no index in this video")
        self.init = bytes(head[:moov_end])
        self.frags = _parse_sidx(head, sidx)
        if not self.frags:
            raise ValueError("empty index")
        if not self.duration:
            self.duration = self.frags[-1][1]

    # ---- the window -------------------------------------------------------------

    def index_at(self, t):
        f = self.frags
        lo, hi = 0, len(f) - 1
        while lo < hi:
            mid = (lo + hi + 1) // 2
            if f[mid][0] <= t:
                lo = mid
            else:
                hi = mid - 1
        return lo

    def frag_file(self, i):
        return os.path.join(self.dir, f"{i}.m4s")

    def seconds(self):
        """Seconds downloaded straight on from the play position."""
        if not self.frags:
            return 0.0
        i = self.index_at(self.pos)
        n = len(self.frags)
        with self.cond:
            while i < n and i in self.have:
                i += 1
        if i >= n:
            return float("inf")
        return max(0.0, self.frags[i][0] - self.pos)

    def _prune(self, pos):
        keep_a, keep_b = pos - BEHIND_S, pos + AHEAD_S + 30
        for i in list(self.have):
            s0, s1 = self.frags[i][0], self.frags[i][1]
            if s1 < keep_a or s0 > keep_b:
                with self.cond:
                    self.have.discard(i)
                try:
                    os.unlink(self.frag_file(i))
                except OSError:
                    pass

    def _run(self):
        try:
            self._resolve()
            self._index()
            self.ok = True
            with open(self.info, "w") as f:
                f.write(f"{sum(x[3] for x in self.frags)} {self.duration}")
        except Exception as e:
            self.ok = False
            self.error = str(e)[:200]
            with self.cond:
                self.cond.notify_all()
            return
        with self.cond:
            self.cond.notify_all()
        n = len(self.frags)
        while not self.quitting:
            pos = self.pos
            self._prune(pos)
            # the first missing piece from the play position on, inside the window
            i = self.index_at(pos)
            with self.cond:
                while i < n and i in self.have:
                    i += 1
            if i >= n or self.frags[i][0] > pos + AHEAD_S:
                with self.cond:
                    self.cond.wait(0.5)
                continue
            # it and its missing neighbours, up to REQ_MAX bytes, in one request
            j, size = i, 0
            while j < n and j not in self.have and self.frags[j][0] <= pos + AHEAD_S and \
                    (size == 0 or size + self.frags[j][3] <= REQ_MAX):
                size += self.frags[j][3]
                j += 1
            a = self.frags[i][2]
            b = self.frags[j - 1][2] + self.frags[j - 1][3] - 1
            try:
                data = self._get(a, b)
            except Exception as e:
                if self.quitting:
                    return
                self.error = str(e)[:200]
                with self.cond:
                    self.cond.notify_all()
                return
            k = 0
            for x in range(i, j):
                part = data[k:k + self.frags[x][3]]
                k += self.frags[x][3]
                tmp = self.frag_file(x) + ".tmp"
                with open(tmp, "wb") as f:
                    f.write(part)
                os.replace(tmp, self.frag_file(x))
                with self.cond:
                    self.have.add(x)
                    self.cond.notify_all()

    def stop(self):
        self.quitting = True
        try:
            if self._proc and self._proc.poll() is None:
                self._proc.kill()
        except OSError:
            pass
        with self.cond:
            self.cond.notify_all()
        shutil.rmtree(self.dir, ignore_errors=True)


SINK = ("videocrop name=crop ! videoscale method=lanczos sharpen=0.0 sharpness=0.85 ! videoconvert ! capsfilter name=caps caps={caps} ! "
        "appsink name=sink sync=false max-buffers=4 drop=false emit-signals=false")


# letterbox check: a look every BAR_EVERY frames (~0.25 s at 24 fps) from
# BAR_FIRST on, until a side has BAR_NEED sure looks (picture lit right inside
# its bar) or BAR_LAST is reached; per side, the smallest look wins
BAR_FIRST = 10
BAR_EVERY = 6
BAR_LAST = 2880
BAR_NEED = 4
BAR_DARK = 30          # brightest channel below this = black (bars carry JPEG noise)
BAR_ROW = 0.9          # share of a row that must be black (subtitles/logos on a bar)


def size_caps(w, h):
    return f"video/x-raw,format=RGB,width={w},pixel-aspect-ratio=1/1" + (f",height={h}" if h else "")


class Player:
    """Decodes ahead and puts each frame out when the song's clock reaches it.
    The clock is the song position the pill sends: small differences are
    eased in (no seek, no freeze), a big one jumps.

    While downloading, the bytes are fed to GStreamer as a stream (plays from
    the top, a jump ahead is skipped to). Once the file is complete, a jump
    that needs a real seek rebuilds the pipeline on the (seekable) file."""

    def __init__(self, dl, width, height=0):
        self.dl = dl
        self.width = width
        self.height = height
        self.src = None             # the decoded picture's size (before crop/scale)
        self.bars = (0, 0)          # letterbox bars, source rows: (top, bottom)
        self.bars_fixed = False     # bars measured (looks agreed): kept for the song
        self.reshape = False        # size changed: crop/caps to set again
        self.sent = 0               # frames put out (bar checks at a few points)
        self.crop = self.caps = None
        self.lock = threading.Lock()
        self.want_play = False
        self.rate = 1.0
        self.clock = None           # (media seconds, monotonic) at the last sync
        self.last_pts = -1.0        # newest decoded frame
        self.shown_pts = -1.0
        self.shown_at = 0.0
        self.gen = 0                # bumped by each seek: older frames are dropped
        self.eos_sent = False
        self.seek_to = None
        self.need_seek = None       # a seek back while still downloading: done when complete
        self.ready = False          # enough is downloaded: frames may go out
        self.need_show = False      # the clock was just set: show its frame even when paused
        self.quitting = False
        self.pipe = None
        self.sink = None
        self.mode = None            # 'stream' | 'file' | 'window' | 'live'
        self.pts_off = 0.0          # window: added to decoded times (pieces may restart at 0)
        self.base_t = 0.0
        if not getattr(dl, "windowed", False):
            self._build_stream()
        threading.Thread(target=self.pace, daemon=True).start()

    @property
    def length(self):
        return self.dl.duration

    # ---- pipelines ------------------------------------------------------------

    def _watch(self, pipe):
        bus = pipe.get_bus()
        bus.add_signal_watch()
        bus.connect("message", self.on_message, pipe)

    def _drop_pipe(self):
        if self.pipe:
            self.pipe.set_state(Gst.State.NULL)
            self.pipe.get_bus().remove_signal_watch()
        self.pipe = self.sink = None

    def _build_stream(self):
        self.pipe = Gst.parse_launch(
            "appsrc name=src format=bytes stream-type=stream max-bytes=0 block=false ! "
            "decodebin ! " + SINK.format(caps=size_caps(self.width, self.height)))
        self.sink = self.pipe.get_by_name("sink")
        self.crop = self.pipe.get_by_name("crop")
        self.caps = self.pipe.get_by_name("caps")
        self.src = None
        self.appsrc = self.pipe.get_by_name("src")
        self.mode = "stream"
        self._watch(self.pipe)
        self.pipe.set_state(Gst.State.PLAYING)       # decoding runs ahead; pacing is ours
        threading.Thread(target=self._feed, args=(self.pipe, self.appsrc), daemon=True).start()

    def _feed(self, pipe, src):
        """Downloaded bytes into the stream pipeline, a little at a time."""
        dl = self.dl
        with open(dl.path, "rb") as f:
            pos = 0
            while pipe is self.pipe and not self.quitting:
                if src.get_property("current-level-bytes") > FEED_MAX:
                    time.sleep(0.02)
                    continue
                with dl.cond:
                    while dl.bytes <= pos and not dl.done and not dl.error and pipe is self.pipe:
                        dl.cond.wait(0.2)
                    have, done = dl.bytes, dl.done
                if pipe is not self.pipe or dl.error:
                    return
                if have <= pos and done:
                    src.emit("end-of-stream")
                    return
                data = f.read(min(have - pos, 256 << 10))
                if not data:
                    time.sleep(0.02)
                    continue
                pos += len(data)
                src.emit("push-buffer", Gst.Buffer.new_wrapped(data))

    def _build_window(self, sec):
        """Windowed: a fresh stream pipeline from the piece holding sec."""
        self._drop_pipe()
        dl = self.dl
        k = dl.index_at(sec)
        dl.pos = sec
        with dl.cond:
            dl.cond.notify_all()
        self.base_t = dl.frags[k][0]
        self.pts_off = None
        self.pipe = Gst.parse_launch(
            "appsrc name=src format=bytes stream-type=stream max-bytes=0 block=false ! "
            "decodebin ! " + SINK.format(caps=size_caps(self.width, self.height)))
        self.sink = self.pipe.get_by_name("sink")
        self.crop = self.pipe.get_by_name("crop")
        self.caps = self.pipe.get_by_name("caps")
        self.src = None
        self.appsrc = self.pipe.get_by_name("src")
        self.mode = "window"
        self._watch(self.pipe)
        self.pipe.set_state(Gst.State.PLAYING)
        threading.Thread(target=self._feed_window, args=(self.pipe, self.appsrc, k), daemon=True).start()

    def _feed_window(self, pipe, src, k):
        """The init part, then the pieces one after another from k (each
        waited for until it is downloaded)."""
        dl = self.dl
        src.emit("push-buffer", Gst.Buffer.new_wrapped(dl.init))
        n = len(dl.frags)
        i = k
        while i < n and pipe is self.pipe and not self.quitting:
            if src.get_property("current-level-bytes") > FEED_MAX:
                time.sleep(0.02)
                continue
            with dl.cond:
                while i not in dl.have and pipe is self.pipe and not self.quitting and not dl.error:
                    dl.cond.wait(0.2)
            if pipe is not self.pipe or self.quitting or dl.error:
                return
            try:
                with open(dl.frag_file(i), "rb") as f:
                    data = f.read()
            except OSError:
                time.sleep(0.05)          # pruned meanwhile: it comes again
                continue
            src.emit("push-buffer", Gst.Buffer.new_wrapped(data))
            i += 1
        if pipe is self.pipe and i >= n:
            src.emit("end-of-stream")

    def _fallback(self):
        """This video has no index (or the address cannot be read in parts):
        a livestream plays from its live point; anything else is downloaded
        whole, the old way."""
        global dl
        old = self.dl
        old.stop()
        try:
            os.unlink(old.info)
        except OSError:
            pass
        url = probe_live(old.vid)
        if self.quitting:
            return
        if url:
            self._build_live(url)
            return
        self.dl = dl = Download(old.vid)
        self.mode = None
        self._build_stream()

    # ---- livestream ---------------------------------------------------------------

    def _build_live(self, url):
        """A livestream: GStreamer fetches the HLS stream itself and the sink
        keeps real time (sync=true), so frames go out as they come."""
        self._drop_pipe()
        pipe = Gst.ElementFactory.make("playbin", None)
        pipe.set_property("uri", url)
        pipe.set_property("flags", 0x1)              # video only
        vs = Gst.parse_bin_from_description(
            SINK.format(caps=size_caps(self.width, self.height)).replace("sync=false", "sync=true"), True)
        pipe.set_property("video-sink", vs)
        self.sink = vs.get_by_name("sink")
        self.crop = vs.get_by_name("crop")
        self.caps = vs.get_by_name("caps")
        self.src = None
        self.pipe = pipe
        self.mode = "live"
        self.live_playing = None
        self._watch(pipe)
        pipe.set_state(Gst.State.PAUSED)             # fetches ahead; plays on "play"

    def _live_step(self):
        """One turn of the pacing loop for a livestream: follow play / pause,
        put out the next frame (the sink hands it over on time)."""
        if self.want_play != self.live_playing:
            self.live_playing = self.want_play
            self.pipe.set_state(Gst.State.PLAYING if self.want_play else Gst.State.PAUSED)
        if not self.want_play:
            time.sleep(0.05)
            return
        s = self.sink.emit("try-pull-sample", 50 * Gst.MSECOND)
        if s is None:
            return
        if self.src is None and self._learn_src():
            self._apply_shape()
        if self.reshape and self.src:
            self._apply_shape()
        self.emit_frame(s)
        if not self.ready:
            self.ready = True
            status(state="ready", length=0, live=True)

    def _pts(self, buf):
        pts = buf.pts / Gst.SECOND if buf.pts != Gst.CLOCK_TIME_NONE else 0.0
        if self.mode != "window":
            return pts
        if self.pts_off is None:
            # the decoder may count from the piece we started at, or keep the video's own time
            self.pts_off = 0.0 if abs(pts - self.base_t) < 2.5 else self.base_t - pts
        return pts + self.pts_off

    def _build_file(self, sec):
        """The download is complete: a seekable pipeline, at sec."""
        self._drop_pipe()
        pipe = Gst.ElementFactory.make("playbin", None)
        pipe.set_property("uri", Gst.filename_to_uri(self.dl.path))
        pipe.set_property("flags", 0x1)              # video only
        vs = Gst.parse_bin_from_description(SINK.format(caps=size_caps(self.width, self.height)), True)
        pipe.set_property("video-sink", vs)
        self.sink = vs.get_by_name("sink")
        self.crop = vs.get_by_name("crop")
        self.caps = vs.get_by_name("caps")
        self.src = None
        self.pipe = pipe
        self.mode = "file"
        self._watch(pipe)
        pipe.set_state(Gst.State.PAUSED)
        pipe.get_state(3 * Gst.SECOND)
        self._seek_pipe(sec)
        pipe.set_state(Gst.State.PLAYING)

    def _seek_pipe(self, sec):
        # to the key frame before: frames up to sec are skipped quickly
        self.pipe.seek_simple(Gst.Format.TIME,
                              Gst.SeekFlags.FLUSH | Gst.SeekFlags.KEY_UNIT | Gst.SeekFlags.SNAP_BEFORE,
                              int(max(0.0, sec) * Gst.SECOND))

    # ---- clock ----------------------------------------------------------------

    def now(self):
        with self.lock:
            if not self.clock:
                return None
            t, at = self.clock
            return t + ((time.monotonic() - at) * self.rate if self.want_play else 0.0)

    def seek(self, sec):
        # done by the pacing thread between pulls (a flushing seek from another
        # thread while it waits in try-pull-sample deadlocks: no GstApp here,
        # so that wait holds Python's lock)
        with self.lock:
            self.seek_to = sec

    def _do_seek(self, sec):
        with self.lock:
            self.gen += 1
            self.last_pts = -1.0
            self.eos_sent = False
        if self.mode == "window":
            self._build_window(sec)
        elif self.mode == "file":
            self._seek_pipe(sec)
        else:
            self._build_file(sec)

    def on_message(self, bus, m, pipe):
        if pipe is not self.pipe:
            return
        if m.type == Gst.MessageType.ERROR:
            err, _dbg = m.parse_error()
            status(state="error", error=str(err.message)[:200])
            loop.quit()
        elif m.type == Gst.MessageType.EOS and not self.eos_sent:
            self.eos_sent = True
            status(state="eos")

    # ---- size and shape ---------------------------------------------------------

    def set_size(self, w, h):
        w = max(16, min(1280, int(w)))
        h = max(0, min(720, int(h)))
        if (w, h) != (self.width, self.height):
            self.width, self.height = w, h
            self.reshape = True

    def _learn_src(self):
        try:
            c = self.crop.get_static_pad("sink").get_current_caps()
            st = c.get_structure(0)
            self.src = (st.get_value("width"), st.get_value("height"))
            return True
        except Exception:
            return False

    def _apply_shape(self):
        """Crop the source to the wanted shape (cover: fills it, nothing
        squashed), bars cut off first, then scale to the wanted size."""
        self.reshape = False
        if not self.src or not self.crop:
            return
        sw, sh = self.src
        bt, bb = (min(x, sh // 4) for x in self.bars)
        ah = max(1, sh - bt - bb)
        l = r = 0
        t, b = bt, bb
        if self.height:
            A = self.width / self.height
            if sw / ah > A:
                keep = int(round(ah * A))
                l = (sw - keep) // 2
                r = sw - keep - l
            else:
                keep = int(round(sw / A))
                extra = ah - keep
                t += extra // 2
                b += extra - extra // 2
        self.crop.set_property("left", l)
        self.crop.set_property("right", r)
        self.crop.set_property("top", t)
        self.crop.set_property("bottom", b)
        self.caps.set_property("caps", Gst.Caps.from_string(size_caps(self.width, self.height)))
        self.cut = (t, sh - t - b)            # rows kept: first, count
        status(state="aspect", aspect=round(sw / max(1, ah), 4))

    def _check_bars(self, data, w, h, stride):
        """Black rows at the top and bottom of the frame put out = letterbox
        bars still in it: cut them off at the source, each side on its own
        (some videos have a bar only at the top, or subtitles on one bar).

        The frame put out may already be cut from the middle (a wide pill):
        then the bar seen is only what is left of it, and the real bar is
        what was cut already plus that (counting only what was seen left the
        crop where it was: the bars stayed).

        Real bars are there in every frame; a dark scene only sometimes. So
        a few looks are taken over the first seconds, a look must have lit
        picture right inside its bar, and per side the SMALLEST look counts.
        Decided once, then kept (no jumps)."""
        if not self.src or h < 8 or self.bars_fixed:
            return
        step = max(1, w // 64)
        idx = range(0, w * 3 - 2, 3 * step)
        n = len(idx)
        if not n:
            return

        def lit_share(y):
            row = data[y * stride:y * stride + w * 3]
            return sum(1 for i in idx if max(row[i], row[i + 1], row[i + 2]) >= BAR_DARK) / n

        def dark(y):
            return lit_share(y) <= 1 - BAR_ROW
        top = 0
        while top < h // 3 and dark(top):
            top += 1
        bot = 0
        while bot < h // 3 and dark(h - 1 - bot):
            bot += 1
        # a black (or nearly black) frame says nothing about bars: skip it
        if top >= h // 3 or bot >= h // 3:
            return
        small = max(2, h * 0.02)
        top = 0 if top < small else top
        bot = 0 if bot < small else bot
        # a real bar ends where the picture starts, and the picture fills the
        # width; a logo on a black screen lights only the middle. Looked at a
        # few rows inside the picture (the first row after a bar is a soft,
        # half-dark edge from the video's compression)
        inset = max(2, h // 40)
        # each side judged on its own: a dark lower half must not throw away
        # a clear top bar (that left the bars in for many seconds, or for good)
        sure_t = not top or lit_share(min(h - 1, top + inset)) >= 0.45
        sure_b = not bot or lit_share(max(0, h - 1 - bot - inset)) >= 0.45
        cut0, kept = self.cut if hasattr(self, "cut") else (0, self.src[1])
        cutb = self.src[1] - cut0 - kept
        k = kept / h

        # a side with no black seen: its bar (if any) is already cut away
        def side(rows, already, cur):
            return already + int(rows * k) if rows else cur
        look = (side(top, cut0, self.bars[0]), side(bot, cutb, self.bars[1]))
        looks = self.__dict__.setdefault("bar_looks", [])
        looks.append((look, sure_t, sure_b))
        st = [v[0][0] for v in looks if v[1]]
        sb = [v[0][1] for v in looks if v[2]]
        late = self.sent + BAR_EVERY > BAR_LAST
        if len(st) < BAR_NEED and len(sb) < BAR_NEED and not (late and len(looks) >= 2):
            return
        self.bars_fixed = True
        raw_t = min(v[0][0] for v in looks)
        raw_b = min(v[0][1] for v in looks)
        want_t = min(st) if len(st) >= 2 else None
        want_b = min(sb) if len(sb) >= 2 else None
        # a side never sure (a dark picture beside it): a letterbox is the same
        # top and bottom, so when that side was dark at least as deep as the
        # sure side's bar in every look, it gets the same bar (only black is
        # cut); else that side is left as it is
        def match(a, b):
            return b is not None and a > 0 and a >= b - max(2, b * 0.15)
        if want_t is None:
            want_t = min(raw_t, want_b) if match(raw_t, want_b) else self.bars[0]
        if want_b is None:
            want_b = min(raw_b, want_t) if match(raw_b, want_t) else self.bars[1]
        if want_t > self.bars[0] or want_b > self.bars[1]:
            self.bars = (max(want_t, self.bars[0]), max(want_b, self.bars[1]))
            self.reshape = True

    def emit_frame(self, s):
        caps = s.get_caps().get_structure(0)
        w, h = caps.get_value("width"), caps.get_value("height")
        buf = s.get_buffer()
        pts = self._pts(buf)
        ok, info = buf.map(Gst.MapFlags.READ)
        if not ok:
            return
        try:
            data = info.data
            stride = len(data) // h if h else w * 3       # GStreamer pads rows to 4 bytes
            emit(b"YTVF", struct.pack("<IIII", w, h, int(pts * 1000), stride) + bytes(data[:stride * h]))
            self.sent += 1
            if (not self.bars_fixed and BAR_FIRST <= self.sent <= BAR_LAST
                    and (self.sent - BAR_FIRST) % BAR_EVERY == 0):
                self._check_bars(data, w, h, stride)
        finally:
            buf.unmap(info)
        self.shown_pts = pts
        self.shown_at = time.monotonic()

    def _check_ready(self):
        """Enough of the video is in to start without stalling."""
        dl = self.dl
        if self.ready:
            return True
        if dl.error:
            return False
        if getattr(dl, "windowed", False) and not dl.ok:
            return False
        have = dl.seconds()
        want = min(BUFFER_S, max(1.0, dl.duration - 0.5)) if dl.duration > 0 else BUFFER_S
        if have >= want or (time.monotonic() - dl.t0 > BUFFER_WAIT_S and have >= BUFFER_MIN_S):
            self.ready = True
            status(state="ready", length=dl.duration)
        return self.ready

    def pace(self):
        held, held_gen = None, -1          # a decoded frame waiting for its time
        while not self.quitting:
            if self.mode == "live":
                self._live_step()
                continue
            with self.lock:
                to, self.seek_to = self.seek_to, None
                if to is None and self.need_seek is not None and self.dl.done:
                    to, self.need_seek = self.need_seek, None
            if to is not None:
                self._do_seek(to)
                held = None
            dl = self.dl
            if getattr(dl, "windowed", False):
                if dl.ok is False:
                    self._fallback()
                    continue
                if dl.ok and self.mode is None:
                    cur = self.now()
                    self._build_window(cur if cur is not None else 0.0)
                cur = self.now()
                if cur is not None:
                    dl.pos = cur
            gen = self.gen
            if held is not None and held_gen != gen:
                held = None
            if not self._check_ready():
                if self.dl.error:
                    status(state="error", error=self.dl.error)
                    GLib.idle_add(loop.quit)
                    return
                time.sleep(0.05)
                continue
            if held is None:
                if self.sink is None:
                    time.sleep(0.05)
                    continue
                s = self.sink.emit("try-pull-sample", 30 * Gst.MSECOND)
                if s is None:
                    continue
                if gen != self.gen:        # from before a seek
                    continue
                held, held_gen = s, gen
                if self.src is None and self._learn_src():
                    self._apply_shape()
            if self.reshape and self.src:
                self._apply_shape()
            pts = self._pts(held.get_buffer())
            with self.lock:
                if held_gen == self.gen:
                    self.last_pts = max(self.last_pts, pts)
            now = self.now()
            if now is None:              # no clock yet: show the first frame, wait
                if self.shown_pts < 0:
                    self.emit_frame(held)
                time.sleep(0.03)
                continue
            if pts < now - 0.12:
                # late (just after a jump): skip it, unless the picture would
                # stand still too long
                if time.monotonic() - self.shown_at > 0.4:
                    self.emit_frame(held)
                held = None
                continue
            wait = (pts - now) / max(0.25, self.rate)
            if not self.want_play:
                # paused: after a jump, show the frame where it stopped
                if wait < 0.1 and (self.shown_pts < 0 or self.need_show or abs(self.shown_pts - now) > 0.3):
                    self.need_show = False
                    self.emit_frame(held)
                    held = None
                time.sleep(0.03)
                continue
            if wait > 0.004:
                time.sleep(min(wait, 0.05))
                continue
            self.emit_frame(held)
            held = None

    def sync(self, sec, rate):
        if self.mode == "live":
            return                   # a livestream plays at its live point
        cur = self.now()
        with self.lock:
            self.rate = rate
            jump = cur is None or abs(cur - sec) > DRIFT_S
            if jump:
                self.clock = (sec, time.monotonic())
                self.need_show = True
            else:
                self.clock = (cur + (sec - cur) * 0.2, time.monotonic())
            last = self.last_pts
            mode, done = self.mode, self.dl.done
        if not jump:
            return
        # frames already coming from a little before it are just skipped up to it
        if 0 <= last - 0.3 <= sec <= last + 4 or (last < 0 and cur is None and sec < 1):
            return
        if mode in ("file", "window") or done:
            self.seek(sec)
        elif sec > last:
            pass                     # still downloading: decode on up to it (skipping)
        else:
            with self.lock:
                self.need_seek = sec     # back: once the file is complete

    def play(self, on):
        cur = self.now()
        with self.lock:
            if cur is not None:
                self.clock = (cur, time.monotonic())
            self.want_play = on

    def stop(self):
        self.quitting = True
        self._drop_pipe()


_inbuf = b""


def on_stdin(src, cond):
    global _inbuf
    try:
        chunk = os.read(sys.stdin.fileno(), 4096) if cond & GLib.IO_IN else b""
    except OSError:
        chunk = b""
    if not chunk:
        loop.quit()
        return False
    _inbuf += chunk
    while b"\n" in _inbuf:
        line, _inbuf = _inbuf.split(b"\n", 1)
        if command(line.decode(errors="ignore").split()) is False:
            loop.quit()
            return False
    return True


def command(p):
    if not p or not player:
        return True
    try:
        if p[0] == "pos" and len(p) >= 2:
            player.sync(float(p[1]), float(p[2]) if len(p) > 2 else 1.0)
        elif p[0] == "size" and len(p) >= 3:
            player.set_size(float(p[1]), float(p[2]))
        elif p[0] in ("play", "pause"):
            player.play(p[0] == "play")
        elif p[0] == "quit":
            return False
    except ValueError:
        pass
    return True


player = None
dl = None
VID = ""
loop = GLib.MainLoop()
_cleaned = False


def cleanup():
    """The video is of no more use: stop everything and delete its file."""
    global _cleaned
    if _cleaned:
        return
    _cleaned = True
    try:
        if player:
            player.stop()
    except Exception:
        pass
    if dl:
        dl.stop()
        for p in (dl.path, dl.info):
            try:
                os.unlink(p)
            except OSError:
                pass


def main():
    global player, dl, VID
    ap = argparse.ArgumentParser()
    ap.add_argument("--vid", required=True)
    ap.add_argument("--width", type=int, default=512)
    ap.add_argument("--height", type=int, default=0)
    ap.add_argument("--whole", action="store_true", help="download the whole video (no window)")
    a = ap.parse_args()
    if not (len(a.vid) == 11 and all(c.isalnum() or c in "-_" for c in a.vid)):
        status(state="error", error="bad video id")
        return
    VID = a.vid
    width = max(16, min(1280, a.width))
    global FORMAT
    FORMAT = format_for(a.height)
    atexit.register(cleanup)
    for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        GLib.unix_signal_add(GLib.PRIORITY_HIGH, sig, lambda *_: (loop.quit(), False)[1])
    Gst.init(None)
    try:
        sweep()
    except OSError:
        pass
    GLib.io_add_watch(sys.stdin.fileno(), GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, on_stdin)
    try:
        dl = Window(a.vid) if not a.whole else Download(a.vid)
        player = Player(dl, width, max(0, min(720, a.height)))
    except Exception as e:
        status(state="error", error=str(e)[:200])
        cleanup()
        return
    try:
        loop.run()
    finally:
        cleanup()


if __name__ == "__main__":
    main()
