'use strict';

// Glass finish for the video (floating window and the top-bar pill):
//  - FrostEdge: on hover the picture's edges go soft and frosted, like
//    Apple's glass (a blurred copy of the same frame, shown only in a band
//    along the rounded outline; nothing extra is decoded).
//  - GlassRim: a thin glass edge on the floating window: a dark hairline so
//    it reads on light desktops, a specular line brighter at the top-left
//    and bottom-right, a faint sheen along the top.
//  - FloatAmbient: ambient light round the floating window in the colours
//    of the video's own edges (each side lights in the colour next to it),
//    plus a soft drop shadow. Click-through.
// Shapes match the video's (continuous n = 4 corners, see shape.js).

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GdkPixbuf from 'gi://GdkPixbuf';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';
import Cairo from 'cairo';

import { squirclePath } from './shape.js';

const f = x => {
    const v = Number(x) || 0;
    return Number.isInteger(v) ? v + 1e-4 : v;
};

// superellipse corner distance helpers, shared by both shaders
const SD_FN = `
float n4(vec2 q) { q = q * q; return sqrt(sqrt(q.x * q.x + q.y * q.y)); }
`;

// tex = the blurred frame. Shows it only near the outline: distance inward
// from the edge (corners included) under band. Right edge can melt (fadeR)
// into the pill's tail, as the video itself does.
const FROST_SHADER = `
uniform sampler2D tex;
uniform float w;
uniform float h;
uniform float rTL;
uniform float rTR;
uniform float rBR;
uniform float rBL;
uniform float fadeR;
uniform float fadeL;
uniform float band;
uniform float alpha;
uniform float glow;     // > 0: a soft light along the inside of the edge
uniform float gw;       // its reach (units)
uniform float gr;
uniform float gg;
uniform float gb;
uniform float pad;      // 1: Clutter padded the offscreen buffer (2 units top/left, 1 bottom/right)
${SD_FN}
// distance inward from a continuous corner: the superellipse's own outline
// (as the video's shader draws it), measured along its normal so the band
// keeps the same width all round the curve
float cdist(vec2 p, vec2 c, float r, vec2 dir, float d0) {
    if (r < 0.5) return d0;     // 0 arrives as 0.0001 (see f())
    vec2 d = (p - c) * dir;
    if (d.x <= 0.0 || d.y <= 0.0) return d0;
    vec2 q = d / r;
    float n = n4(q);
    // gradient of the n4 norm: (q^3) / n^3; its length rescales the gap
    vec2 g = q * q * q / max(1e-4, n * n * n);
    // inside a corner's square the curve IS the edge (min() with the
    // straight sides would square the corner off)
    return (1.0 - n) * r / max(0.35, length(g));
}

vec2 buf(vec2 s) {
    if (pad < 0.5) return s;
    return (s * vec2(w, h) + 2.0) / vec2(w + 3.0, h + 3.0);
}

void main() {
    vec2 uv = cogl_tex_coord_in[0].st;
    vec2 p = pad > 0.5 ? uv * vec2(w + 3.0, h + 3.0) - 2.0 : uv * vec2(w, h);
    float d = min(p.y, h - p.y);
    if (fadeL < 0.5) d = min(d, p.x);
    if (fadeR < 0.5) d = min(d, w - p.x);
    d = cdist(p, vec2(rTL, rTL), rTL, vec2(-1.0, -1.0), d);
    d = cdist(p, vec2(w - rTR, rTR), rTR, vec2(1.0, -1.0), d);
    d = cdist(p, vec2(w - rBR, h - rBR), rBR, vec2(1.0, 1.0), d);
    d = cdist(p, vec2(rBL, h - rBL), rBL, vec2(-1.0, 1.0), d);
    // the same antialiased outline as the video: nothing outside it
    float aa = clamp(d / 1.4 + 0.5, 0.0, 1.0);
    float side = 1.0;
    if (fadeR >= 0.5) side *= smoothstep(w, w - fadeR, p.x);
    if (fadeL >= 0.5) side *= smoothstep(0.0, fadeL, p.x);
    // frost: strongest at the edge, melting smoothly into the picture
    // (no step anywhere: x^2 of a smoothstep)
    float t = 1.0 - smoothstep(0.0, band, d);
    float a = t * t * 0.75 * aa * alpha * side;
    // the light: a gentle glow just inside the edge, the video's own colour
    float gl = 0.0;
    if (glow > 0.0) {
        float x = max(d, 0.0) / max(1.0, gw);
        gl = glow * (0.6 * exp(-x * 3.0) + 0.4 * exp(-x)) * aa * alpha * side;
    }
    if (a <= 0.002 && gl <= 0.002) { cogl_color_out = vec4(0.0); return; }
    // same crop as the video's shader, so the blur lines up with it
    vec4 c = texture2D(tex, buf(vec2(0.012, 0.022) + clamp(p / vec2(w, h), 0.0, 1.0) * vec2(0.976, 0.956)));
    if (c.a > 0.001) c.rgb /= c.a;
    // light added over the picture (premultiplied: rgb may exceed alpha)
    cogl_color_out = vec4(c.rgb * a + vec3(gr, gg, gb) * gl, a);
}`;

function blurEffect(radius) {
    const fx = new Shell.BlurEffect({ mode: Shell.BlurMode.ACTOR, brightness: 0.97 });
    try { fx.radius = radius; } catch (_e) { try { fx.sigma = radius / 2; } catch (_e2) {} }
    return fx;
}

export class FrostEdge {
    // stage: the BinLayout box the view sits in; view: a VideoView
    constructor(stage, view) {
        this._view = view;
        this._k = -1;
        // outer: masks the band; inner: the same frame (shared image), blurred
        // clipped to its box: the blur pads the child's paint area, which
        // stretched the mask's coordinates off the video's outline
        this.actor = new Clutter.Actor({
            reactive: false, visible: false, layout_manager: new Clutter.BinLayout(), clip_to_allocation: true,
            x_expand: true, y_expand: true, x_align: Clutter.ActorAlign.FILL, y_align: Clutter.ActorAlign.FILL,
        });
        this._inner = new Clutter.Actor({
            content: view.image, reactive: false,
            x_expand: true, y_expand: true, x_align: Clutter.ActorAlign.FILL, y_align: Clutter.ActorAlign.FILL,
        });
        this._inner.set_content_scaling_filters(Clutter.ScalingFilter.LINEAR, Clutter.ScalingFilter.LINEAR);
        this.ok = true;
        try {
            this._blur = blurEffect(10);
            this._inner.add_effect(this._blur);
            this._fx = new Clutter.ShaderEffect({ shader_type: Clutter.ShaderType.FRAGMENT_SHADER });
            this._fx.set_shader_source(FROST_SHADER);
            this._fx.set_uniform_value('tex', 0);
            this.actor.add_effect(this._fx);
        } catch (e) {
            console.warn('ytmusic: frosted edge unavailable:', e.message);
            this.ok = false;
        }
        this.actor.add_child(this._inner);
        stage.insert_child_above(this.actor, view.actor);
    }

    // k 0..1 = how frosted (hover); g = {r:[tl,tr,br,bl] extents, fadeR,
    // band, blur} in actor units. Follows the view's own margins.
    update(k, g) {
        const on = this.ok && k > 0.01 && this._view.actor.visible;
        if (this.actor.visible !== on) this.actor.visible = on;
        if (!on) { this._key = null; return; }
        const va = this._view.actor;
        if (this.actor.margin_left !== va.margin_left) this.actor.margin_left = va.margin_left;
        if (this.actor.margin_right !== va.margin_right) this.actor.margin_right = va.margin_right;
        const box = va.get_allocation_box();
        const w = Math.round(box.get_width()), h = Math.round(box.get_height());
        if (w < 4 || h < 4) return;
        const a = Math.round(k * (this._view.alpha ?? 1) * 50) / 50;
        const gc = g.glowColour ?? [0, 0, 0];
        const gs = Math.round((g.glow ?? 0) * 100) / 100;
        const key = `${w}x${h}|${a}|${g.r}|${g.fadeR}|${g.fadeL}|${g.band}|${g.blur}|${gs}|${g.glowW}|${gc.map(v => v.toFixed(2))}|${g.pad ? 1 : 0}`;
        if (key === this._key) return;
        this._key = key;
        if (g.blur && g.blur !== this._blurR) {
            this._blurR = g.blur;
            try { this._blur.radius = g.blur; } catch (_e) {}
        }
        const u = (n, v) => this._fx.set_uniform_value(n, f(v));
        u('w', w); u('h', h);
        u('rTL', g.r[0]); u('rTR', g.r[1]); u('rBR', g.r[2]); u('rBL', g.r[3]);
        u('fadeR', g.fadeR ?? 0);
        u('fadeL', g.fadeL ?? 0);
        u('band', Math.max(2, g.band));
        u('alpha', a);
        u('glow', gs);
        u('gw', g.glowW ?? 6);
        u('gr', gc[0]); u('gg', gc[1]); u('gb', gc[2]);
        u('pad', g.pad ? 1 : 0);
        this._fx.queue_repaint();
    }

    destroy() {
        this.actor.destroy();
    }
}

// the floating window's glass edge (Cairo, redrawn on resize / hover)
export class GlassRim {
    // feed: the VideoFeed, for the inner glow's colour (the video's own)
    constructor(feed) {
        this._feed = feed;
        this._k = 0;
        this._col = [0.85, 0.85, 0.9];
        this._colAt = 0;
        this.actor = new St.DrawingArea({
            reactive: false, x_expand: true, y_expand: true,
            x_align: Clutter.ActorAlign.FILL, y_align: Clutter.ActorAlign.FILL,
        });
        this.actor.connect('repaint', a => this._paint(a));
    }

    get colour() { return this._col; }

    // hover 0..1; vis 0..1 = how solid the picture behind the glass is
    // (a dimmed picture leaves the pane itself showing: faintly frosted)
    update(hover, vis = 1) {
        const k = Math.round(hover * 10) / 10;
        const fr = Math.round((1 - vis) * 20) / 20;
        this._sampleColour();
        const box = this.actor.get_allocation_box();
        const key = `${Math.round(box.get_width())}x${Math.round(box.get_height())}|${k}|${fr}|${this._col.map(v => v.toFixed(2))}`;
        if (key === this._key) return;
        this._key = key;
        this._k = k;
        this._frostK = fr;
        this.actor.queue_repaint();
    }

    // the picture's average colour, lightened like the pill's (twice a
    // second, eased toward it: never flickers)
    _sampleColour() {
        const now = GLib.get_monotonic_time();
        if (now - this._colAt < 500000) return;
        this._colAt = now;
        const pix = this._feed?.pixbuf;
        if (!pix) return;
        try {
            const t = pix.scale_simple(16, 9, GdkPixbuf.InterpType.TILES);
            const d = t.get_pixels(), rs = t.get_rowstride(), n = t.get_n_channels();
            const sum = [0, 0, 0];
            for (let y = 0; y < 9; y++)
                for (let x = 0; x < 16; x++)
                    for (let c = 0; c < 3; c++) sum[c] += d[y * rs + x * n + c];
            const tgt = sum.map(v => { v /= 144; return (v + (255 - v) * 0.55) / 255; });
            this._col = this._col.map((v, i) => v + (tgt[i] - v) * 0.5);
        } catch (_e) {}
    }

    _paint(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        try {
            if (w < 8 || h < 8) return;
            const r = Math.min(16, h * 0.1);          // the video's own corner (video.js, plain)
            const ring = i => squirclePath(cr, i, i, w - 2 * i, h - 2 * i, Math.max(0, r - i / 1.9));
            // the rim itself stays put on hover (a brightening line looked
            // stuck on): the hover light is the frost's soft glow
            const k = 1;
            // sheen along the top, inside the glass
            cr.save();
            ring(1);
            cr.clip();
            // the pane itself, seen once the picture is dimmed: a cool,
            // faint frosting, a little lighter towards the top
            const fk = this._frostK ?? 0;
            if (fk > 0) {
                const fg = new Cairo.LinearGradient(0, 0, 0, h);
                fg.addColorStopRGBA(0, 0.92, 0.95, 1, 0.11 * fk);
                fg.addColorStopRGBA(1, 0.85, 0.9, 0.96, 0.06 * fk);
                cr.setSource(fg);
                cr.paint();
            }
            const sh = new Cairo.LinearGradient(0, 0, 0, h);
            sh.addColorStopRGBA(0, 1, 1, 1, 0.07 * k);
            sh.addColorStopRGBA(0.22, 1, 1, 1, 0.015 * k);
            sh.addColorStopRGBA(0.4, 1, 1, 1, 0);
            cr.setSource(sh);
            cr.paint();
            cr.restore();
            // inner glow in the video's colour, as on the pill: two soft
            // strokes just inside the edge, and the edge itself
            const [cR, cG, cB] = this._col;
            const kc = 1;
            for (const [inset, lw, a] of [[2.75, 4.5, 0.03], [1.9, 2.75, 0.045]]) {
                ring(inset);
                cr.setSourceRGBA(cR, cG, cB, a * kc);
                cr.setLineWidth(lw);
                cr.stroke();
            }
            ring(0.5);
            cr.setSourceRGBA(cR, cG, cB, 0.12 * kc);
            cr.setLineWidth(1);
            cr.stroke();
            // the outer hairline: keeps the outline on a white desktop
            ring(0.4);
            cr.setSourceRGBA(0, 0, 0, 0.2);
            cr.setLineWidth(1);
            cr.stroke();
            // specular line: light from the top-left, a softer catch bottom-right
            ring(1.0);
            const sp = new Cairo.LinearGradient(0, 0, w, h);
            sp.addColorStopRGBA(0, 1, 1, 1, Math.min(0.85, 0.3 * k));
            sp.addColorStopRGBA(0.28, 1, 1, 1, 0.12 * k);
            sp.addColorStopRGBA(0.72, 1, 1, 1, 0.08 * k);
            sp.addColorStopRGBA(1, 1, 1, 1, Math.min(0.7, 0.2 * k));
            cr.setSource(sp);
            cr.setLineWidth(1.4);
            cr.stroke();
        } finally {
            cr.$dispose();
        }
    }
}

// Ambient light round the floating window: each point outside it takes the
// colour of the nearest part of the picture (a tiny copy of the frame,
// smoothly stretched), fading with the distance; a soft shadow under it.
const AMB_SHADER = `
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
uniform float shadow;
uniform float sdy;
uniform float alpha;
${SD_FN}
float sdBox(vec2 p, vec2 c, vec2 hs) {
    vec2 qd = abs(p - c) - (hs - vec2(R));
    return n4(max(qd, 0.0)) + min(max(qd.x, qd.y), 0.0) - R;
}

void main() {
    // (Clutter pads the offscreen buffer: 2 units top/left, 1 bottom/right)
    vec2 p = cogl_tex_coord_in[0].st * vec2(w + 3.0, h + 3.0) - 2.0;
    vec2 hs = vec2(vw, vh) * 0.5;
    vec2 c0 = vec2(vx, vy) + hs;
    float sd = sdBox(p, c0, hs);
    if (sd <= 0.0) { cogl_color_out = vec4(0.0); return; }
    // the colour of the picture where this point faces it (6x4 texels,
    // sampled between texel centres: a smooth gradient, no blocks)
    vec2 q = clamp((p - vec2(vx, vy)) / vec2(vw, vh), 0.0, 1.0);
    vec3 c = texture2D(tex, mix(vec2(1.0 / 12.0, 1.0 / 8.0), vec2(11.0 / 12.0, 7.0 / 8.0), q)).rgb;
    float lum = dot(c, vec3(0.299, 0.587, 0.114));
    c = clamp(mix(vec3(lum), c, 1.1), 0.0, 1.0);
    float x = sd / max(1.0, spread);
    float fo = 1.0 - smoothstep(0.0, 1.0, x);
    // the light rises a little away from the edge (right at it a soft dark
    // seam, so the picture ends cleanly and the light never reads as more video)
    float lift = 0.6 + 0.4 * smoothstep(0.0, spread * 0.35, sd);
    float ag = glow * fo * fo * lift * (0.55 + 0.45 * smoothstep(0.0, 0.25, lum + 0.1));
    // shadow: the same shape, a little lower, darker close in
    float s2 = sdBox(p, c0 + vec2(0.0, sdy), hs);
    float so = 1.0 - smoothstep(0.0, spread * 0.8, s2);
    float as = shadow * so * so;
    float a = (ag + as * (1.0 - ag)) * alpha;
    cogl_color_out = vec4(c * ag * alpha, a);
}`;

export class FloatAmbient {
    constructor(feed) {
        this._feed = feed;
        this._image = new Clutter.Image();
        this.actor = new St.Widget({ reactive: false, visible: false, layout_manager: new Clutter.BinLayout() });
        this._amb = new Clutter.Actor({ content: this._image, x_expand: true, y_expand: true });
        this._amb.set_content_scaling_filters(Clutter.ScalingFilter.LINEAR, Clutter.ScalingFilter.LINEAR);
        this.actor.add_child(this._amb);
        try {
            this._fx = new Clutter.ShaderEffect({ shader_type: Clutter.ShaderType.FRAGMENT_SHADER });
            this._fx.set_shader_source(AMB_SHADER);
            this._fx.set_uniform_value('tex', 0);
            this._amb.add_effect(this._fx);
        } catch (e) {
            console.warn('ytmusic: float ambient unavailable:', e.message);
            this._fx = null;
        }
        // start dark until the first colours come
        this._image.set_bytes(new GLib.Bytes(new Uint8Array(6 * 4 * 3)), Cogl.PixelFormat.RGB_888, 6, 4, 18);
        this._at = 0;
        this._up = 0;
    }

    // win: the float actor; alpha 0..1 = how much of it shows; glowOn =
    // the ambient setting; hover 0..1 lights it up (the hover glow, even
    // with ambient off); vis 0..1 = how solid the picture is (its light dims with it);
    // rExt = the window's corner extent (null: the plain video's)
    update(win, alpha, glowOn, hover = 0, vis = 1, rExt = null) {
        const on = !!this._fx && alpha > 0.004 && win.visible;
        if (this.actor.visible !== on) this.actor.visible = on;
        if (!on) return;
        const sf = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
        const W0 = Math.round(win.width), H0 = Math.round(win.height);
        if (W0 < 8 || H0 < 8) return;
        // light reaches further from a bigger window
        const M = Math.round(Math.max(10 * sf, Math.min(18 * sf, Math.min(W0, H0) * 0.05)) * (1 + 0.8 * hover));
        const x = Math.round(win.x - M), y = Math.round(win.y - M), W = W0 + 2 * M, H = H0 + 2 * M;
        if (this.actor.x !== x || this.actor.y !== y) this.actor.set_position(x, y);
        if (this.actor.width !== W || this.actor.height !== H) this.actor.set_size(W, H);
        const R = rExt ?? Math.max(0, Math.min(Math.min(16, H0 * 0.1) * 1.9, H0 / 2, W0 / 2));
        const glow = ((glowOn ? 0.3 : 0) + 0.5 * hover) * vis;
        const a = Math.round(alpha * 100) / 100;
        const key = `${W}x${H}|${M}|${R}|${glow.toFixed(2)}|${a}|${vis.toFixed(2)}`;
        if (key !== this._key) {
            this._key = key;
            const u = { w: W, h: H, vx: M, vy: M, vw: W0, vh: H0, R, spread: M, glow, shadow: 0.2 * vis, sdy: 2 * sf, alpha: a };
            for (const [k, v] of Object.entries(u)) this._fx.set_uniform_value(k, f(v));
            this._fx.queue_repaint();
        }
        if (glow <= 0) return;
        // the picture's colours, 12 times a second, eased (never flickers)
        const now = GLib.get_monotonic_time();
        if (now - this._at > 80000) {
            this._at = now;
            const pix = this._feed.pixbuf;
            if (pix) {
                try {
                    // average down in two steps (one big bilinear step skips pixels)
                    const t = pix.scale_simple(24, 16, GdkPixbuf.InterpType.TILES)
                        .scale_simple(6, 4, GdkPixbuf.InterpType.BILINEAR);
                    const d = t.get_pixels(), rs = t.get_rowstride(), n = t.get_n_channels();
                    const tgt = new Float32Array(72);
                    for (let yy = 0; yy < 4; yy++)
                        for (let xx = 0; xx < 6; xx++)
                            for (let k = 0; k < 3; k++) tgt[(yy * 6 + xx) * 3 + k] = d[yy * rs + xx * n + k];
                    if (!this._cur) this._cur = Float32Array.from(tgt);
                    this._tgt = tgt;
                } catch (_e) {}
            }
        }
        if (this._tgt && now - this._up > 40000) {
            const dt = this._up ? Math.min(0.2, (now - this._up) / 1e6) : 1;
            this._up = now;
            const upK = 1 - Math.exp(-dt * 6.0), downK = 1 - Math.exp(-dt * 2.2);
            const out = new Uint8Array(72);
            let moved = false;
            for (let i = 0; i < 72; i++) {
                const dd = this._tgt[i] - this._cur[i];
                this._cur[i] += dd * (dd > 0 ? upK : downK);
                out[i] = Math.round(this._cur[i]);
                if (out[i] !== this._last?.[i]) moved = true;
            }
            if (moved) {
                this._last = out;
                this._image.set_bytes(new GLib.Bytes(out), Cogl.PixelFormat.RGB_888, 6, 4, 18);
                this._fx.queue_repaint();
            }
        }
    }

    destroy() {
        this.actor.destroy();
    }
}

// Rain on the glass: a light drizzle that gathers at the left and right ends
// of the pane (the middle stays mostly clear, a run-down now and then).
// Small drops land and dry; bigger ones sit and grow as the small ones run
// into them, then run down in stops and starts, sweeping the small drops up
// and leaving a clear wet trail with a few beads. The glass mists up where
// the rain gathers; trails and drops wipe the mist. Every drop is a tiny
// lens (the picture behind bent, a dark rim, a bright catch). Over the
// plain pill (no picture) only the drops' light and shade and a faint mist.
// One shader, nothing per drop in JS.
const WATER_SHADER = `
uniform sampler2D tex;
uniform float w;
uniform float h;
uniform float rTL;
uniform float rTR;
uniform float rBR;
uniform float rBL;
uniform float fadeR;
uniform float fadeL;
uniform float alpha;
uniform float t;        // seconds
uniform float unit;     // the rain's scale (units)
uniform float hasTex;   // 1: a picture to bend
uniform float amt;      // overall strength
uniform float level;    // 0..1 how wet the glass is (builds up over a song)
uniform float vis;      // 0..1 how solid the picture under the glass is
uniform float pad;      // 1: Clutter padded the offscreen buffer (2 units top/left, 1 bottom/right)
uniform float vx0;      // the picture's span across this actor (units): x start
uniform float vvw;      //   and width (the pill's tail beside it has no picture)
uniform float seed;
uniform float over;     // 1: drawn on a layer of controls (title, buttons) under the glass
uniform float clear;    // 1: the controls stay fully bright; the mist glows softly round them
uniform float cw;       //   that layer's size (units)
uniform float ch;
uniform float ox;       //   and where it sits on the glass (units)
uniform float oy;
${SD_FN}
#define S(a, b, x) smoothstep(a, b, x)
float cdist(vec2 p, vec2 c, float r, vec2 dir, float d0) {
    if (r < 0.5) return d0;
    vec2 d = (p - c) * dir;
    if (d.x <= 0.0 || d.y <= 0.0) return d0;
    vec2 q = d / r;
    float n = n4(q);
    vec2 g = q * q * q / max(1e-4, n * n * n);
    return (1.0 - n) * r / max(0.35, length(g));
}
vec3 N13(float p) {
    vec3 p3 = fract(vec3(p) * vec3(0.1031, 0.11369, 0.13787));
    p3 += dot(p3, p3.yzx + 19.19);
    return fract(vec3((p3.x + p3.y) * p3.z, (p3.x + p3.z) * p3.y, (p3.y + p3.z) * p3.x));
}
float H1(float p) { return N13(p).x; }
float vnoise(vec2 x) {
    vec2 i = floor(x), f = fract(x);
    f = f * f * (3.0 - 2.0 * f);
    float a = H1(i.x * 17.0 + i.y * 131.0), b = H1(i.x * 17.0 + 17.0 + i.y * 131.0);
    float c = H1(i.x * 17.0 + (i.y + 1.0) * 131.0), d = H1(i.x * 17.0 + 17.0 + (i.y + 1.0) * 131.0);
    return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

// where the rain gathers (0..1): the left and right ends of the glass, a
// wandering border; a little along the bottom; the middle mostly dry
float wetAt(vec2 hp) {
    float px = hp.x * unit;
    float span = min(w, h * 2.4);
    float dx = min(px, w - px) / span;
    float wob = (vnoise(vec2(hp.y * 3.0, seed)) - 0.5) * 0.14;
    float m = 1.0 - S(0.07 + wob, 0.36 + wob, dx);
    m = max(m, (1.0 - S(0.0, 0.25 * h / unit, hp.y)) * 0.35);
    return m;
}

// small drops landing on the glass (a drizzle): each lands at once, sits,
// shrinks as it dries; more and bigger where the glass is wet
float beads(vec2 uv, float tt, float sc, float dens, float k) {
    vec2 g = uv * sc;
    vec2 id = floor(g);
    vec2 f = fract(g) - 0.5;
    vec3 n = N13(id.x * 107.45 + id.y * 3543.654 + k);
    float m = wetAt((id + 0.5) / sc);
    if (n.x > dens * mix(0.08, 1.0, m)) return 0.0;
    float ti = fract(tt * mix(0.03, 0.07, n.y) + n.z);
    float r = mix(0.22, 0.38, n.y * n.y) * mix(0.75, 1.0, m) * (1.0 - 0.6 * ti) * S(0.0, 0.015, ti);
    vec2 pp = (N13(n.z * 91.7 + k).xy - 0.5) * 0.5;
    return (1.0 - S(0.0, r, length(f - pp))) * S(1.0, 0.85, ti);
}

// one column's drop over one of its cycles: it sits and grows (the small
// drops round it run into it), then runs down in stops and starts, leaving
// a clear wet trail with a few beads in it. ph > 1 = a past cycle: the drop
// is gone, its trail is drying. Returns (drop, wet trail, mist wiped).
vec3 runner(vec2 uv, float cx, float cyc, float ph, float colW, float P, float k, float sz) {
    vec3 n = N13(cx * 71.3 + cyc * 17.77 + k);
    float xc = (cx + 0.5) * colW;
    float top = h / unit;
    float y0 = mix(0.3, 0.95, n.y) * top;
    float m = wetAt(vec2(xc, y0));
    if (n.x > mix(0.05, 0.55, m) * mix(0.15, 1.0, level)) return vec3(0.0);
    float hold = mix(0.35, 0.6, n.z);
    float x0 = xc + (n.z - 0.5) * colW * 0.2;
    float R0 = colW * mix(0.24, 0.34, N13(n.x * 33.1).x) * sz;
    float fall = y0 + 0.15;
    float s = clamp((ph - hold) / (1.0 - hold), 0.0, 2.0);
    float g = min(s, 1.0) * 4.0;
    float fs = (floor(g) + S(0.0, 1.0, fract(g))) / 4.0;
    fs = fs * fs * 0.45 + fs * 0.55;
    float y = y0 - fall * fs;
    float moving = S(0.0, 0.05, s);
    float r = R0 * mix(0.45, 1.0, S(0.0, hold, ph)) * (1.0 - 0.25 * min(s, 1.0));
    float wig = colW * 0.1;
    float xw = x0 + sin(uv.y * 9.0 + n.x * 6.28) * wig + sin(uv.y * 23.0 + n.y * 6.0) * wig * 0.35;
    float xd = x0 + sin(y * 9.0 + n.x * 6.28) * wig + sin(y * 23.0 + n.y * 6.0) * wig * 0.35;
    float drop = 0.0;
    if (s < 1.0) {
        vec2 d = uv - vec2(xd, y);
        if (d.y > 0.0) d.y *= mix(1.0, 0.7, moving);
        drop = 1.0 - S(0.0, r, length(d));
    }
    // the trail: from where it started down to where it is now
    float td = abs(uv.x - xw);
    float tw = R0 * 0.5;
    float inT = S(y - r * 0.2, y + r * 0.6, uv.y) * S(y0 + r * 0.6, y0 - r * 0.2, uv.y);
    // seconds since the drop passed this height (as if it fell steadily)
    float fp = clamp((y0 - uv.y) / fall, 0.0, 1.0);
    float age = max(0.0, (s - fp)) * (1.0 - hold) * P;
    float trail = (1.0 - S(tw * 0.4, tw, td)) * inT * exp(-age / 3.0) * moving;
    float clr = (1.0 - S(tw * 0.5, tw * 1.25, td)) * inT * (1.0 - S(3.0, 10.0, age)) * moving * 0.8;
    // beads left along the trail, drying slower than the trail
    float by = uv.y * 26.0 / colW * 0.07 + n.x * 3.0;
    float bi = floor(by);
    float on = step(0.45, H1(bi * 7.3 + cx * 3.1 + cyc));
    vec2 bd = vec2(uv.x - xw, (fract(by) - 0.5) / (26.0 / colW * 0.07));
    float bead = (1.0 - S(0.0, R0 * mix(0.2, 0.32, H1(bi + cx)), length(bd))) * inT * on * exp(-age / 10.0) * moving;
    return vec3(drop + bead, trail, clr);
}

vec3 runLayer(vec2 uv, float tt, float colW, float k, float sz) {
    vec3 acc = vec3(0.0);
    float cx0 = floor(uv.x / colW);
    float side = fract(uv.x / colW) < 0.5 ? -1.0 : 1.0;
    for (int i = 0; i < 2; i++) {
        float cx = cx0 + (i == 0 ? 0.0 : side);
        vec3 n0 = N13(cx * 13.1 + k);
        float P = mix(6.0, 14.0, n0.x);
        float c = tt / P + n0.y;
        float cyc = floor(c), ph = fract(c);
        vec3 a = runner(uv, cx, cyc, ph, colW, P, k, sz);
        vec3 b = runner(uv, cx, cyc - 1.0, ph + 1.0, colW, P, k, sz);
        acc.x += a.x + b.x;
        acc.y = max(acc.y, max(a.y, b.y));
        acc.z = max(acc.z, max(a.z, b.z));
    }
    return acc;
}

// x: the water's height (lenses), y: a fresh trail, z: mist wiped
vec3 water(vec2 uv) {
    vec3 r1 = runLayer(uv, t, 0.085, seed, 1.0);
    vec3 r2 = runLayer(uv, t * 1.3, 0.05, seed + 41.0, 0.8);
    float clr = max(r1.z, r2.z);
    float lv = mix(0.1, 1.0, level);
    float b = beads(uv, t, 34.0, 0.55 * lv, seed) + beads(uv + 0.37, t, 46.0, 0.45 * lv, seed + 9.0) * 0.9;
    b *= 1.0 - clr;     // a running drop sweeps the small ones up
    float c = S(0.3, 1.0, b + r1.x + r2.x);
    return vec3(c, max(r1.y, r2.y), clr);
}

// actor box (0..1) -> the buffer
vec2 buf(vec2 s) {
    if (pad < 0.5) return s;
    return (s * vec2(w, h) + 2.0) / vec2(w + 3.0, h + 3.0);
}
// the picture at a point of the actor (units); past it (the pill's tail):
// its edge, dimmer, like the glow there
vec3 pic(vec2 p) {
    float qx = (p.x - vx0) / max(1.0, vvw);
    float out_ = max(-qx, qx - 1.0) * vvw;
    vec2 q = clamp(vec2(qx, p.y / h), 0.0, 1.0);
    vec4 c = texture2D(tex, buf(vec2(0.012, 0.022) + q * vec2(0.976, 0.956)));
    vec3 rgb = c.rgb / max(c.a, 0.001);
    return out_ > 0.0 ? rgb * mix(0.8, 0.45, S(0.0, 0.6 * h, out_)) : rgb;
}

// the controls' layer at a point of it (units), premultiplied
vec4 ctl(vec2 q) {
    vec2 s = pad > 0.5 ? (q + 2.0) / vec2(cw + 3.0, ch + 3.0) : q / vec2(cw, ch);
    return texture2D(tex, clamp(s, 0.0, 1.0));
}

void main() {
    vec2 uv = cogl_tex_coord_in[0].st;
    vec2 p, pc = vec2(0.0);
    vec4 base = vec4(0.0);
    if (over > 0.5) {
        // a layer of controls: the same glass, so the same drops at the
        // same places; the controls are seen THROUGH them
        pc = pad > 0.5 ? uv * vec2(cw + 3.0, ch + 3.0) - 2.0 : uv * vec2(cw, ch);
        base = texture2D(tex, uv);
        p = pc + vec2(ox, oy);
        if (base.a <= 0.002 && texture2D(tex, clamp(uv + vec2(0.0, 0.02), 0.0, 1.0)).a <= 0.002
                && texture2D(tex, clamp(uv - vec2(0.0, 0.02), 0.0, 1.0)).a <= 0.002) {
            cogl_color_out = base * cogl_color_in.a;    // nothing near to bend
            return;
        }
        if (p.x < 0.0 || p.y < 0.0 || p.x > w || p.y > h) { cogl_color_out = base * cogl_color_in.a; return; }
    } else {
        p = pad > 0.5 ? uv * vec2(w + 3.0, h + 3.0) - 2.0 : uv * vec2(w, h);
    }
    float e = min(p.y, h - p.y);
    if (fadeL < 0.5) e = min(e, p.x);
    if (fadeR < 0.5) e = min(e, w - p.x);
    e = cdist(p, vec2(rTL, rTL), rTL, vec2(-1.0, -1.0), e);
    e = cdist(p, vec2(w - rTR, rTR), rTR, vec2(1.0, -1.0), e);
    e = cdist(p, vec2(w - rBR, h - rBR), rBR, vec2(1.0, 1.0), e);
    e = cdist(p, vec2(rBL, h - rBL), rBL, vec2(-1.0, 1.0), e);
    float aa = clamp(e / 1.4 + 0.5, 0.0, 1.0);
    if (fadeR >= 0.5) aa *= S(w, w - fadeR, p.x);
    if (fadeL >= 0.5) aa *= S(0.0, fadeL, p.x);
    aa *= alpha * amt * mix(0.6, 1.0, level);   // a barely-there start
    if (aa <= 0.002) { cogl_color_out = over > 0.5 ? base * cogl_color_in.a : vec4(0.0); return; }

    vec2 hv = vec2(p.x, h - p.y) / unit;
    vec3 c = water(hv);
    float ex = 0.0015;
    float cx = water(hv + vec2(ex, 0.0)).x;
    float cy = water(hv + vec2(0.0, ex)).x;
    vec2 ns = vec2(cx - c.x, -(cy - c.x)) * (0.001 / ex);
    float drop = c.x;
    float wet = c.y;
    float clr = c.z;

    // condensation: the glass mists up where the rain gathers (and a
    // little everywhere), patchy, heavier as the song goes on; drops and
    // the trails of running drops wipe it clear
    float inPic = 1.0 - S(0.0, 4.0, max(vx0 - p.x, p.x - vx0 - vvw));
    float wm = wetAt(hv);
    float patch_ = 0.65 + 0.35 * vnoise(hv * 6.0 + seed) + 0.15 * (vnoise(hv * 17.0 - seed) - 0.5);
    float fog = (0.06 + 0.3 * S(0.0, 1.0, wm)) * mix(0.1, 1.0, level) * patch_;
    fog *= (1.0 - clr) * (1.0 - drop) * (1.0 - 0.7 * wet) * mix(0.4, 1.0, inPic);
    if (over > 0.5) {
        // the controls under the glass: the mist in front softens and veils
        // them, a drop bends them like a lens and its light plays on them
        // (bright where it catches the light, darker round its rim), a
        // fresh trail leaves them clear with a faint wet sheen
        vec4 o = base;
        if (fog > 0.003) {
            vec4 bl = (ctl(pc + vec2(1.5, 0.0)) + ctl(pc - vec2(1.5, 0.0)) + ctl(pc + vec2(0.0, 1.5)) + ctl(pc - vec2(0.0, 1.5))) * 0.25;
            if (clear > 0.5) {
                // dimming off (setting): the mist is still there, as a soft
                // misty glow spreading round them (light through fog), but
                // the title and buttons themselves stay fully bright
                vec4 gl = (bl + (ctl(pc + vec2(3.0, 0.0)) + ctl(pc - vec2(3.0, 0.0)) + ctl(pc + vec2(0.0, 3.0)) + ctl(pc - vec2(0.0, 3.0))) * 0.25) * 0.5;
                o = max(o, gl * clamp(fog * 2.4, 0.0, 0.75));
            } else {
                o = mix(o, bl, clamp(fog * 1.4, 0.0, 0.5));
                o *= 1.0 - clamp(fog * 0.55, 0.0, 0.22);
            }
        }
        if (drop > 0.002) {
            float sl = clamp(length(ns) * 28.0, 0.0, 1.0);
            vec2 dir = length(ns) > 1e-5 ? normalize(ns) : vec2(0.0);
            float spec = pow(max(0.0, dot(dir, vec2(0.7071, 0.7071))), 4.0) * S(0.15, 0.7, sl);
            float rim = S(0.45, 1.0, sl);
            vec4 rf = ctl(pc + ns * unit * 1.2);
            rf.rgb = rf.rgb * (1.0 - 0.35 * rim) * (1.0 + 0.2 * (1.0 - sl)) + vec3(0.9) * spec * rf.a;
            rf.rgb = min(rf.rgb, vec3(rf.a));
            o = mix(o, rf, clamp(drop * 1.15, 0.0, 1.0));
        }
        if (wet > 0.01) o.rgb = min(o.rgb + o.a * wet * 0.1, vec3(o.a));
        cogl_color_out = mix(base, o, clamp(aa, 0.0, 1.0)) * cogl_color_in.a;
        return;
    }
    vec3 col = vec3(0.0);
    float a = 0.0;
    if (fog > 0.003) {
        vec3 b;
        if (hasTex > 0.5) {
            vec2 r = vec2(4.0);
            b = (pic(p + vec2(r.x, 0.0)) + pic(p - vec2(r.x, 0.0)) + pic(p + vec2(0.0, r.y)) + pic(p - vec2(0.0, r.y))
                + pic(p + r) + pic(p - r) + pic(p + vec2(r.x, -r.y)) + pic(p + vec2(-r.x, r.y))) * 0.08
                + (pic(p + vec2(10.0, 0.0)) + pic(p - vec2(10.0, 0.0)) + pic(p + vec2(0.0, 9.0)) + pic(p - vec2(0.0, 9.0))) * 0.09;
            b = mix(b, vec3(0.82, 0.87, 0.92), 0.4);
        } else {
            b = vec3(0.85, 0.9, 0.95);
            fog *= 0.4;
        }
        col = b * fog;
        a = fog;
    }
    // a fresh trail: the clear glass is still wet, a faint sheen on it
    // 1 over the picture, 0 over the pill's tail (its light is drawn by
    // another layer: only the water's own light and shade there)
    if (wet > 0.01 && hasTex > 0.5 && inPic > 0.01) {
        float wa = wet * 0.25 * inPic;
        col = col * (1.0 - wa) + pic(p + vec2(0.0, 1.5)) * 1.06 * wa;
        a = a * (1.0 - wa) + wa;
    }
    if (drop > 0.002) {
        float sl = clamp(length(ns) * 28.0, 0.0, 1.0);
        vec2 dir = length(ns) > 1e-5 ? normalize(ns) : vec2(0.0);
        float spec = pow(max(0.0, dot(dir, vec2(0.7071, 0.7071))), 4.0) * S(0.15, 0.7, sl);
        float rim = S(0.45, 1.0, sl);
        vec3 dc;
        float da;
        if (hasTex > 0.5) {
            dc = pic(p + ns * unit * 1.2) * (1.0 - 0.32 * rim) + vec3(0.75) * spec;
            da = drop * mix(0.35, 0.97, vis) * mix(0.3, 1.0, inPic);
            da = max(da, drop * clamp(0.5 * spec + 0.35 * rim, 0.0, 1.0));
        } else {
            dc = vec3(0.9, 0.94, 1.0) * spec;
            da = drop * clamp(0.1 + 0.6 * spec + 0.15 * rim, 0.0, 1.0);
        }
        col = col * (1.0 - da) + dc * da;
        a = a * (1.0 - da) + da;
    }
    cogl_color_out = vec4(col * aa, a * aa);
}`;

// the rain's level (0..1): where every song starts, and per choice how
// high it builds and over how many seconds
const RAIN_START = 0.25;
const RAIN_GROW = { same: [RAIN_START, 1], more: [0.7, 40], most: [1.0, 35] };

export class WaterDrops {
    // stage: the BinLayout box to draw in; view: a VideoView (its picture is
    // bent by the drops) or null (the plain pill: light and shade only);
    // above: the actor to sit just above (null = on top)
    constructor(stage, view = null, above = null) {
        this._view = view;
        this._t0 = GLib.get_monotonic_time();
        let content = view?.image ?? null;
        if (!content) {
            content = new Clutter.Image();
            content.set_bytes(new GLib.Bytes(new Uint8Array(4)), Cogl.PixelFormat.RGBA_8888, 1, 1, 4);
        }
        this.actor = new Clutter.Actor({
            content, reactive: false, visible: false, clip_to_allocation: true,
            x_expand: true, y_expand: true, x_align: Clutter.ActorAlign.FILL, y_align: Clutter.ActorAlign.FILL,
        });
        this.actor.set_content_scaling_filters(Clutter.ScalingFilter.LINEAR, Clutter.ScalingFilter.LINEAR);
        this.ok = true;
        try {
            this._fx = new Clutter.ShaderEffect({ shader_type: Clutter.ShaderType.FRAGMENT_SHADER });
            this._fx.set_shader_source(WATER_SHADER);
            this._fx.set_uniform_value('tex', 0);
            this.actor.add_effect(this._fx);
        } catch (e) {
            console.warn('ytmusic: condensation unavailable:', e.message);
            this.ok = false;
        }
        if (above) stage.insert_child_above(this.actor, above);
        else stage.add_child(this.actor);
    }

    get visible() { return this.actor.visible; }

    // Controls (a title, buttons) drawn over the glass: put them UNDER it.
    // Each gets the same rain, at the same places, drawn on the controls
    // themselves (bent by the drops, veiled by the mist). The actor may be
    // any size and place inside the glass's own box.
    addOver(actor) {
        if (!this.ok) return;
        try {
            const fx = new Clutter.ShaderEffect({ shader_type: Clutter.ShaderType.FRAGMENT_SHADER });
            fx.set_shader_source(WATER_SHADER);
            fx.set_uniform_value('tex', 0);
            fx.set_uniform_value('over', f(1));
            fx.enabled = false;
            actor.add_effect(fx);
            (this._over ??= []).push({ actor, fx });
        } catch (e) {
            console.warn('ytmusic: controls under the glass unavailable:', e.message);
        }
    }

    _offOver() {
        for (const o of this._over ?? []) if (o.fx.enabled) o.fx.enabled = false;
    }

    // the same rain on the controls' layers (vals: the glass's own uniforms)
    _stepOver(vals) {
        if (!this._over) return;
        const [gx, gy] = this.actor.get_transformed_position();
        // stage pixels -> the glass's units (1 unless it is being scaled)
        const k = this.actor.width / Math.max(1, this.actor.get_transformed_size()[0]) || 1;
        for (const o of this._over) {
            const a = o.actor;
            const box = a.get_allocation_box();
            const cw = Math.round(box.get_width()), ch = Math.round(box.get_height());
            if (!a.visible || cw < 2 || ch < 2) { if (o.fx.enabled) o.fx.enabled = false; continue; }
            if (!o.fx.enabled) o.fx.enabled = true;
            const [ax, ay] = a.get_transformed_position();
            for (const [n, v] of vals) o.fx.set_uniform_value(n, f(v));
            o.fx.set_uniform_value('clear', f(this.overClear ? 1 : 0));
            o.fx.set_uniform_value('cw', f(cw));
            o.fx.set_uniform_value('ch', f(ch));
            o.fx.set_uniform_value('ox', f((ax - gx) * k));
            o.fx.set_uniform_value('oy', f((ay - gy) * k));
            o.fx.queue_repaint();
        }
    }

    // a new song: the glass is wiped and the rain builds up again
    restart() {
        this._wipe = { at: GLib.get_monotonic_time(), lv: this._lv ?? 0 };
        this._nextSeed = Math.floor(Math.random() * 997) + 0.5;
        this._songAt = this._wipe.at;
        this._grow = undefined;
    }

    // on: show it; g = {r:[tl,tr,br,bl] extents, fadeR, fadeL, alpha,
    // amount, unit (the rain's scale), vis (how solid the picture is), pad,
    // grow: 'same' | 'more' | 'most' (how the rain builds over a song)}.
    // Moves on every call (call it once a frame).
    update(on, g) {
        on = this.ok && on && !!g && (!this._view || this._view.actor.visible);
        if (this.actor.visible !== on) this.actor.visible = on;
        if (!on) { this._offOver(); return; }
        const va = this._view?.actor;
        if (va && g.full) {
            // the whole pill, the tail beside the video included
            if (this.actor.margin_left !== 0) this.actor.margin_left = 0;
            if (this.actor.margin_right !== 0) this.actor.margin_right = 0;
        } else if (va) {
            if (this.actor.margin_left !== va.margin_left) this.actor.margin_left = va.margin_left;
            if (this.actor.margin_right !== va.margin_right) this.actor.margin_right = va.margin_right;
        }
        const box = (va && !g.full ? va : this.actor).get_allocation_box();
        const w = Math.round(box.get_width()), h = Math.round(box.get_height());
        if (w < 4 || h < 4) { this._offOver(); return; }
        const sf = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
        // the rain's size: as the original on a window, kept from getting
        // huge on a big one or microscopic on the top bar
        const unit = g.unit ?? Math.max(200 * sf, Math.min(340 * sf, h));
        const t = ((GLib.get_monotonic_time() - this._t0) / 1e6) % 3600;
        const a = (g.alpha ?? 1) * (this._view?.alpha ?? 1);
        const vals = [];
        const u = (n, v) => { this._fx.set_uniform_value(n, f(v)); vals.push([n, v]); };
        u('w', w); u('h', h);
        u('rTL', g.r[0]); u('rTR', g.r[1]); u('rBR', g.r[2]); u('rBL', g.r[3]);
        u('fadeR', g.fadeR ?? 0); u('fadeL', g.fadeL ?? 0);
        u('alpha', Math.max(0, Math.min(1, a)));
        u('t', t); u('unit', unit);
        u('hasTex', this._view ? 1 : 0);
        u('amt', g.amount ?? 0.9);
        u('vis', g.vis ?? 1);
        u('pad', g.pad ? 1 : 0);
        u('vx0', g.full ? g.vx0 ?? 0 : 0);
        u('vvw', g.full ? g.vw ?? w : w);
        u('seed', this._seed ?? 0);
        // every song starts with barely any rain; then, by the user's
        // choice (g.grow): it stays that light, gets a bit stronger, or
        // builds to a proper shower. A new song wipes the glass (over
        // about a second) and it starts again
        const now = GLib.get_monotonic_time();
        const age = (now - (this._songAt ?? this._t0)) / 1e6;
        const ss = (a0, a1, x) => { const v = Math.max(0, Math.min(1, (x - a0) / (a1 - a0))); return v * v * (3 - 2 * v); };
        // the strength is taken once per song: changing it applies from the next song
        if (this._grow === undefined) this._grow = g.grow;
        const [top, secs] = RAIN_GROW[this._grow] ?? RAIN_GROW.more;
        // fast at first (visible within seconds), easing off toward the top
        const gx = Math.max(0, Math.min(1, age / secs));
        let lv = RAIN_START + (top - RAIN_START) * (1 - (1 - gx) * (1 - gx) * (1 - gx));
        let wipe = 1;
        if (this._wipe) {
            const k = Math.max(0, 1 - (now - this._wipe.at) / 1.1e6);
            // the new song's rain falls somewhere else on the glass
            if (k < 0.5 && this._nextSeed !== undefined) { this._seed = this._nextSeed; this._nextSeed = undefined; }
            else { lv = Math.max(lv, this._wipe.lv * k); wipe = 1 - Math.sin(k * Math.PI) * 0.8; }
            if (k <= 0) this._wipe = null;
        }
        // the first moment of a song: the drops come in, not pop in
        wipe *= ss(0, 0.6, age) * 0.85 + 0.15;
        this._lv = lv;
        u('level', lv);
        if (wipe < 0.999) u('alpha', Math.max(0, Math.min(1, a * wipe)));
        this._fx.queue_repaint();
        // the controls: the glass's own fade (the picture fading out under
        // the see-through slider is not theirs to follow)
        const ao = Math.max(0, Math.min(1, (g.alpha ?? 1) * wipe));
        this._stepOver(vals.filter(([n]) => n !== 'alpha').concat([['alpha', ao]]));
    }

    destroy() {
        for (const o of this._over ?? []) {
            try { o.actor.remove_effect(o.fx); } catch (_e) {}
        }
        this._over = null;
        this.actor.destroy();
    }
}
