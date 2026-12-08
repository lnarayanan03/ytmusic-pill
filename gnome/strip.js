// Ambient light for the video playing in the pill: a thin edge of light
// round the pill in the colours of the video's edges. Click-through (never
// blocks the mouse), drawn only outside the pill, 4-7 pixels wide.
// No separate player window: the video stays in the pill.
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GdkPixbuf from 'gi://GdkPixbuf';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import { cornerExt } from './shape.js';

const f = x => {
    const v = Number(x) || 0;
    return Number.isInteger(v) ? v + 1e-4 : v;
};

// Each point outside the pill's rounded rectangle gets a soft light in the
// video's overall colours (no detail of the picture), fading with the
// distance. Inside the pill: nothing. tex = 3 averaged colours.
const AMBIENT_SHADER = `
uniform sampler2D tex;
uniform float w;
uniform float h;
uniform float vx;
uniform float vy;
uniform float vw;
uniform float vh;
uniform float R;
uniform float spread;
uniform float glow;

void main() {
    vec2 p = cogl_tex_coord_in[0].st * vec2(w, h);
    vec2 hs = vec2(vw, vh) * 0.5;
    vec2 l = p - (vec2(vx, vy) + hs);
    vec2 qd = abs(l) - (hs - vec2(R));
    // continuous (n = 4) corners, like the pill itself
    vec2 qp = max(qd, 0.0);
    qp = qp * qp;
    float sd = sqrt(sqrt(qp.x * qp.x + qp.y * qp.y)) + min(max(qd.x, qd.y), 0.0) - R;
    if (sd <= 0.0) { cogl_color_out = vec4(0.0); return; }
    // afterglow, not a picture: tex is 3x1 (the frame's left / middle / right
    // colour, each averaged over the full height), stretched along the pill
    // as one smooth gradient; same colour above, below and at the ends
    float q = clamp((clamp(l.x, -hs.x, hs.x) + hs.x) / (2.0 * hs.x), 1.0 / 6.0, 5.0 / 6.0);
    float x = sd / max(1.0, spread);
    vec3 c = texture2D(tex, vec2(q, 0.5)).rgb;
    float lum = dot(c, vec3(0.299, 0.587, 0.114));
    c = clamp(mix(vec3(lum), c, 1.2), 0.0, 1.0);
    // starts right at the pill's edge (no dark ring), then dies away gently
    float fo = 1.0 - smoothstep(0.0, 1.0, x);
    float a = glow * fo * fo * smoothstep(0.0, 0.8, sd);
    cogl_color_out = vec4(c * a, a);
}`;

export const PillAmbient = GObject.registerClass(
class PillAmbient extends St.Widget {
    _init(feed) {
        super._init({ reactive: false, visible: false, opacity: 0 });
        this._feed = feed;
        this.on = false;
        this._image = new Clutter.Image();
        this._amb = new Clutter.Actor({ content: this._image, x_expand: true, y_expand: true });
        this._amb.set_content_scaling_filters(Clutter.ScalingFilter.LINEAR, Clutter.ScalingFilter.LINEAR);
        this.layout_manager = new Clutter.BinLayout();
        this.add_child(this._amb);
        try {
            this._fx = new Clutter.ShaderEffect({ shader_type: Clutter.ShaderType.FRAGMENT_SHADER });
            this._fx.set_shader_source(AMBIENT_SHADER);
            this._fx.set_uniform_value('tex', 0);
            this._amb.add_effect(this._fx);
        } catch (_e) {
            this._fx = null;
        }
        this._at = 0;
        this._hasFrame = false;
    }

    // pill: the pill actor; R: its corner radius. Called every tick.
    update(pill, R, want) {
        want = want && !!this._fx;
        if (want !== this.on) {
            this.on = want;
            this.remove_all_transitions();
            if (want) {
                this._key = null;
                this.show();
                this.ease({ opacity: 255, duration: 400, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
            } else {
                this.ease({
                    opacity: 0, duration: 250, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    onComplete: () => { if (!this.on) this.hide(); },
                });
            }
        }
        if (!this.on) return;
        const [px, py] = pill.get_transformed_position();
        const [pw, ph] = pill.get_transformed_size();
        if (!(pw > 4 && ph > 4)) return;
        // a thin edge of light, a few pixels: barely there
        const M = Math.round(Math.max(5, Math.min(9, ph * 0.07)));
        // all the way round (also above), so the glow never ends in a straight cut
        const x = Math.round(px - M), y = Math.round(py - M), W = Math.round(pw + 2 * M), H = Math.round(ph + 2 * M);
        const key = `${x},${y},${W},${H},${Math.round(R)}`;
        if (key !== this._key) {
            this._key = key;
            this.set_position(x, y);
            this.set_size(W, H);
            const u = { w: W, h: H, vx: M, vy: M, vw: Math.round(pw), vh: Math.round(ph), R: cornerExt(R, ph, pw), spread: M, glow: 0.46 };
            for (const [k, v] of Object.entries(u)) this._fx.set_uniform_value(k, f(v));
            this._fx.queue_repaint();
        }
        // the video's colours, 10 times a second (cheap)
        const now = GLib.get_monotonic_time();
        if (now - this._at > 100000) {
            this._at = now;
            const pix = this._feed.pixbuf;
            if (pix) {
                try {
                    const t = pix.scale_simple(8, 5, GdkPixbuf.InterpType.BILINEAR);
                    const d = t.get_pixels(), rs = t.get_rowstride(), n = t.get_n_channels();
                    // 3 colours: left / middle / right columns over every row, as
                    // root-mean-square (the scene's lights count more than its
                    // shadows, as with a real glow), pulled 15% toward the mean
                    const groups = [[0, 3], [3, 5], [5, 8]];
                    const tgt = new Float32Array(9), mean = [0, 0, 0];
                    groups.forEach(([a, b], g) => {
                        const cnt = (b - a) * 5;
                        for (let y = 0; y < 5; y++)
                            for (let x = a; x < b; x++)
                                for (let k = 0; k < 3; k++) {
                                    const v = d[y * rs + x * n + k];
                                    tgt[g * 3 + k] += v * v / cnt;
                                    mean[k] += v * v / 40;
                                }
                    });
                    for (let i = 0; i < 9; i++) tgt[i] = Math.sqrt(tgt[i] * 0.85 + mean[i % 3] * 0.15);
                    if (!this._cur) this._cur = tgt;
                    this._tgt = tgt;
                } catch (_e) {}
            }
        }
        if (this._tgt && now - (this._up || 0) > 50000) {
            // eased so the light drifts with the scene, never flickers
            const dt = this._up ? Math.min(0.2, (now - this._up) / 1e6) : 1;
            this._up = now;
            // afterglow: brightens quickly (~0.15 s), fades a little slower (~0.7 s)
            const up = 1 - Math.exp(-dt * 7.0), down = 1 - Math.exp(-dt * 1.6);
            const out = new Uint8Array(9);
            let moved = false;
            for (let i = 0; i < 9; i++) {
                const d = this._tgt[i] - this._cur[i];
                this._cur[i] += d * (d > 0 ? up : down);
                out[i] = Math.round(this._cur[i]);
                if (out[i] !== this._last?.[i]) moved = true;
            }
            if (moved) {
                this._last = out;
                this._image.set_bytes(new GLib.Bytes(out), Cogl.PixelFormat.RGB_888, 3, 1, 9);
                this._fx.queue_repaint();
            }
        }
    }
});
