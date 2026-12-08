'use strict';

// The computer's own sound as band levels, for the visualiser when the beat
// cannot come from the YouTube tab (Spotify app or web, any other player).
// Runs audiotap.py, which reads the speakers' monitor (what is already being
// played, to speakers or headphones alike, never the microphone) and prints
// 8 band levels ~30 times a second. Only numbers come back, never audio.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const HELPER = GLib.build_filenamev([GLib.path_get_dirname(import.meta.url.replace(/^file:\/\//, '')), 'audiotap.py']);

export class SoundTap {
    constructor() {
        this.onFrame = null;          // ({b: [8], r}) per frame
        this.lastFrameTime = 0;
        this._proc = null;
        this._failAt = 0;
        this._fails = 0;
    }

    get running() { return !!this._proc; }

    // live = a frame arrived in the last second
    get live() {
        return this.lastFrameTime > 0 && GLib.get_monotonic_time() - this.lastFrameTime < 1e6;
    }

    start() {
        if (this._proc) return;
        // a helper that keeps dying (no GStreamer, no sound server) is not
        // restarted in a loop: waits longer after every failure
        const now = GLib.get_monotonic_time();
        if (this._failAt && now - this._failAt < Math.min(300, 5 * 2 ** this._fails) * 1e6) return;
        let proc;
        try {
            proc = Gio.Subprocess.new(['python3', '-I', HELPER],
                Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        } catch (e) {
            console.warn('ytmusic: sound visualiser unavailable:', e.message);
            this._failed();
            return;
        }
        this._proc = proc;
        this._startedAt = now;
        const cancel = new Gio.Cancellable();
        this._cancel = cancel;
        const input = new Gio.DataInputStream({ base_stream: proc.get_stdout_pipe() });
        const next = () => {
            input.read_line_async(GLib.PRIORITY_DEFAULT, cancel, (s, res) => {
                let line = null;
                try { [line] = s.read_line_finish_utf8(res); } catch (_e) { line = null; }
                if (line === null) {
                    if (this._proc === proc) this._ended(proc);
                    return;
                }
                if (this._proc !== proc) return;
                try {
                    const f = JSON.parse(line);
                    if (Array.isArray(f?.b)) {
                        this.lastFrameTime = GLib.get_monotonic_time();
                        this._fails = 0;
                        this.onFrame?.(f);
                    }
                } catch (_e) {}
                next();
            });
        };
        next();
    }

    _ended(proc) {
        // died young = it does not work here
        if (GLib.get_monotonic_time() - this._startedAt < 3e6) this._failed();
        this._drop(proc);
    }

    _failed() {
        this._failAt = GLib.get_monotonic_time();
        this._fails++;
    }

    _drop(proc) {
        if (this._proc !== proc) return;
        this._proc = null;
        this._cancel?.cancel();
        this._cancel = null;
        try { proc.force_exit(); } catch (_e) {}
    }

    stop() {
        const proc = this._proc;
        if (!proc) return;
        try {
            const out = proc.get_stdin_pipe();
            out.write_all(new TextEncoder().encode('quit\n'), null);
            out.close(null);
        } catch (_e) {}
        this._drop(proc);
        this.lastFrameTime = 0;
    }

    destroy() {
        this.stop();
        this.onFrame = null;
    }
}
