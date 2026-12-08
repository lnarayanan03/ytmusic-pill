'use strict';

// Receives live beat numbers (for the visualiser) and video frames from the YouTube Music tab.
//
// Chrome extension (in the YT Music tab) -> native host script -> this socket.
// Small numbers arrive here (band levels + loudness, ~30 per second) and
// small JPEG frames of the playing video (~12 per second); no audio. The socket lives in $XDG_RUNTIME_DIR, which only this user can
// open.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export const SOCKET_NAME = 'ytmusic-pill.sock';

// The tab's 8 band levels (one frame: {b: [8 bands], r: loudness}), each
// scaled by its own recent peak so the bars use their full height (0..1).
export class Bands {
    constructor() {
        this.v = new Array(8).fill(0);
        this._peak = new Array(8).fill(0.2);
    }

    push(frame, dt) {
        const b = Array.isArray(frame?.b) ? frame.b : [];
        for (let i = 0; i < 8; i++) {
            const x = Math.max(0, Math.min(1, Number(b[i]) || 0));
            this._peak[i] = Math.max(x, this._peak[i] * Math.pow(0.97, dt), 0.08);
            this.v[i] = Math.max(0, Math.min(1, x / this._peak[i]));
        }
    }

    // new song: bars start from rest (the loudness calibration stays)
    reset() { this.v.fill(0); }
}

export class BeatBridge {
    constructor() {
        this.onFrame = null;
        this.onQueue = null;
        this.onVideo = null;
        this.lastFrameTime = 0;      // monotonic µs of the last frame
        this._conns = new Set();
        this._cancel = new Gio.Cancellable();
        this._path = GLib.build_filenamev([GLib.get_user_runtime_dir(), SOCKET_NAME]);
        try {
            GLib.unlink(this._path);
            this._service = new Gio.SocketService();
            this._service.add_address(
                Gio.UnixSocketAddress.new(this._path),
                Gio.SocketType.STREAM, Gio.SocketProtocol.DEFAULT, null);
            this._incomingId = this._service.connect('incoming', (_s, conn) => {
                this._serve(conn);
                return true;
            });
            this._service.start();
        } catch (e) {
            console.warn('ytmusic: beat bridge could not listen:', e.message);
            this._service = null;
        }
    }

    // live = a frame arrived in the last second
    get live() {
        return this.lastFrameTime > 0 && GLib.get_monotonic_time() - this.lastFrameTime < 1e6;
    }

    _serve(conn) {
        if (this._conns.size >= 4) { conn.close(null); return; }
        this._conns.add(conn);
        const input = new Gio.DataInputStream({ base_stream: conn.get_input_stream() });
        const readNext = () => {
            input.read_line_async(GLib.PRIORITY_DEFAULT, this._cancel, (stream, res) => {
                let line;
                try {
                    [line] = stream.read_line_finish_utf8(res);
                } catch (_e) {
                    line = null;
                }
                if (line === null) {             // closed or cancelled
                    this._conns.delete(conn);
                    try { conn.close(null); } catch (_e) {}
                    return;
                }
                // beat/queue lines are tiny; video frames are small JPEGs (base64)
                if (line.length < 2000 || (line.length < 400000 && line.startsWith('{"vf"'))) this._handle(line);
                readNext();
            });
        };
        readNext();
    }

    _handle(line) {
        let m;
        try { m = JSON.parse(line); } catch (_e) { return; }
        if (!m || typeof m !== 'object') return;
        if (typeof m.vf === 'string') {           // a frame of the playing video
            this.onVideo?.(m.vf, typeof m.vt === 'number' ? m.vt : null);
            return;
        }
        if (Array.isArray(m.q)) {                 // YT Music's "up next" list
            const clean = x => ({
                title: String(x?.t ?? '').slice(0, 200),
                artist: String(x?.a ?? '').slice(0, 200),
                vid: /^[A-Za-z0-9_-]{11}$/.test(String(x?.v ?? '')) ? String(x.v) : '',
                site: x?.s === 'yt' ? 'yt' : 'ytm',     // youtube.com or YT Music
                // the song's cover: only Google's own image hosts
                art: /^https:\/\/(lh\d\.googleusercontent\.com|i\d?\.ytimg\.com|yt\d\.ggpht\.com)\/[^\s"'<>]{1,600}$/
                    .test(String(x?.art ?? '')) ? String(x.art) : '',
            });
            this.onQueue?.({ now: m.now ? clean(m.now) : null, next: m.q.slice(0, 2).map(clean).filter(x => x.title) });
            return;
        }
        if (!Array.isArray(m.b)) return;
        const frame = {
            b: m.b.slice(0, 8).map(v => Math.max(0, Math.min(1, Number(v) || 0))),
            r: Math.max(0, Math.min(1, Number(m.r) || 0)),
            playing: m.p !== false,
        };
        this.lastFrameTime = GLib.get_monotonic_time();
        this.onFrame?.(frame);
    }

    destroy() {
        this.onFrame = this.onQueue = this.onVideo = null;
        this._cancel.cancel();
        for (const c of this._conns) {
            try { c.close(null); } catch (_e) {}
        }
        this._conns.clear();
        if (this._service) {
            this._service.stop();
            this._service.close();
            if (this._incomingId) this._service.disconnect(this._incomingId);
            this._service = null;
        }
        GLib.unlink(this._path);
    }
}
