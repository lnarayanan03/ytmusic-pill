'use strict';

// The beat ("boom") from the song's 8 band levels: a kick envelope that
// jumps on every bass hit and falls back fast, plus smoothed bars for the
// full visualiser. Pure numbers, no drawing (indicator.js draws).

const clamp01 = v => Math.min(1, Math.max(0, v));

// how hard the effects hit, per the "Beat strength" setting
export const STRENGTH = { soft: 0.6, medium: 1.0, strong: 1.45 };

// The bass hits in the Chrome tab's levels, found the way the sound reader
// (audiotap.py) finds them: on the bass energy in dB, when it jumps above its
// own recent swing. The tab's levels are dB already (byte 0..1 = -90..-20 dB)
// and the bass sits near the top of that range in most songs, so looking for
// a jump in the 0..1 numbers (as Beat used to) almost never fired.
export class TabKick {
    constructor() { this._avg = null; this._prev = 0; this._dev = 3; this._since = 1; this._warm = 0; }

    // bands = the tab's 8 raw levels, dt = time since its last frame;
    // returns the hit's strength 0..1, or 0
    push(bands, dt) {
        // frames came back after a pause/new song: settle first (no burst of flashes)
        if (dt > 0.25 || this._avg === null) { this._avg = null; this._warm = 0.4; }
        dt = Math.min(dt, 0.1);
        let p = 0;
        for (const j of [0, 1])     // 40..180 Hz
            p += Math.pow(10, ((Number(bands?.[j]) || 0) * 70 - 90) / 10);
        const e = 10 * Math.log10(Math.max(p, 1e-12));
        if (this._avg === null) this._avg = this._prev = e;
        const rise = e - this._prev;
        this._prev = e;
        this._since += dt;
        const above = e - this._avg;
        this._avg += (e - this._avg) * Math.min(1, dt / 0.4);
        this._dev += (Math.abs(above) - this._dev) * Math.min(1, dt / 1.5);
        const thr = Math.max(2.0, 0.9 * this._dev);
        if (this._warm > 0) { this._warm -= dt; return 0; }
        if (e > -70 && this._since > 0.14 && rise > 1.0 && above > thr) {
            this._since = 0;
            return Math.min(1, 0.45 + (above - thr) / 10);
        }
        return 0;
    }
}

export class Beat {
    constructor() {
        this.kick = 0;        // 0..1, 1 right on a bass hit
        this.hits = 0;        // counts the bass hits (a new one = the number went up)
        this.energy = 0;      // 0..1, how loud the song is now (slow)
        this.lv = [];         // full visualiser bars, 0..1
        this.pk = [];         // their peak caps
        this._hold = [];
        this._avg = 0.3;      // the bass's running level
        this._prev = 0;
        this._since = 1;
        this._hi = new Array(8).fill(0.3);
        this._lo = new Array(8).fill(0);
        this._t = 0;
        this._wasPlaying = false;
        this._warm = 0;
    }

    reset() {
        this.kick = 0;
        this.lv.fill(0);
        this.pk.fill(0);
    }

    // bands = 8 levels 0..1 (Bands.v), n = how many bars to make, playing = the song moves
    // hit = a bass hit found by the sound reader itself (0 = none this frame),
    // or null: find them here from the bands (the Chrome tab's levels)
    step(dt, bands, n, playing, hit = null) {
        this._t += dt;
        this._since += dt;
        // auto range per band (a loud song does not pin every bar to the top,
        // a quiet one still moves): each band shows where it is between its
        // own recent loudest and quietest level
        const b = [];
        for (let i = 0; i < 8; i++) {
            const x = playing ? bands[i] ?? 0 : 0;
            if (playing) {
                const hi = this._hi[i], lo = this._lo[i];
                this._hi[i] = x > hi ? hi + (x - hi) * Math.min(1, dt * 12) : hi - (hi - x) * Math.min(1, dt * 0.25);
                this._lo[i] = x < lo ? lo + (x - lo) * Math.min(1, dt * 8) : lo + (x - lo) * Math.min(1, dt * 0.3);
            }
            const span = Math.max(0.12, this._hi[i] - this._lo[i]);
            b.push(clamp01((x - this._lo[i]) / (span * 1.08)));
        }

        // the boom: the bass jumps well above where it has been lately
        const bass = playing ? Math.max(bands[0] ?? 0, bands[1] ?? 0) * 0.65 + (bands[2] ?? 0) * 0.35 : 0;
        // the song (re)starts: let the averages settle first, else its first
        // frames all look like hits (a burst of flashes on every play)
        if (playing && !this._wasPlaying) { this._warm = 0.4; this._avg = bass; this._prev = bass; }
        this._wasPlaying = playing;
        if (this._warm > 0) { this._warm -= dt; this._prev = bass; this._avg = bass; }
        const rise = bass - this._prev;
        this._prev = bass;
        this._avg += (bass - this._avg) * Math.min(1, dt * 2.2);
        if (hit !== null) {
            if (playing && hit > 0) { this._since = 0; this.hits++; this.kick = Math.max(this.kick, clamp01(hit)); }
        } else if (playing && this._warm <= 0 && this._since > 0.17 && bass > 0.3 && bass > this._avg * 1.18 + 0.04 && rise > 0.03) {
            this._since = 0;
            this.hits++;
            this.kick = Math.max(this.kick, clamp01(0.55 + (bass - this._avg) * 2.2));
        }
        this.kick *= Math.exp(-dt * 7.5);
        if (this.kick < 0.003) this.kick = 0;
        const loud = playing ? b.reduce((s, v) => s + v, 0) / 8 : 0;
        this.energy += (loud - this.energy) * Math.min(1, dt * 1.5);

        // bars: lows get more of them (log spread), eased between bands
        if (this.lv.length !== n) {
            this.lv = new Array(n).fill(0);
            this.pk = new Array(n).fill(0);
            this._hold = new Array(n).fill(0);
        }
        const band = x => {
            const p = Math.pow(x, 0.8) * 7, i = Math.floor(p), f = p - i;
            const k = (1 - Math.cos(f * Math.PI)) / 2;
            return (b[i] ?? 0) * (1 - k) + (b[Math.min(7, i + 1)] ?? 0) * k;
        };
        for (let i = 0; i < n; i++) {
            const x = n > 1 ? i / (n - 1) : 0;
            let v = playing ? band(x) : 0;
            // neighbours differ a little (no flat steps), the kick lifts the lows most
            v *= 0.8 + 0.2 * Math.sin(i * 2.3 + this._t * (3 + (i % 4)));
            v += this.kick * 0.35 * (1 - x * 0.7);
            v = clamp01(v);
            const cur = this.lv[i];
            this.lv[i] = cur + (v - cur) * Math.min(1, dt * (v > cur ? 32 : 6.5));
            if (this.lv[i] >= this.pk[i]) { this.pk[i] = this.lv[i]; this._hold[i] = 0.35; }
            else if ((this._hold[i] -= dt) < 0) this.pk[i] = Math.max(this.lv[i], this.pk[i] - dt * 0.7);
        }
    }

    // anything still moving (the loop may sleep when not)
    get busy() {
        return this.kick > 0 || this.lv.some(v => v > 0.004) || this.pk.some(v => v > 0.004);
    }
}
