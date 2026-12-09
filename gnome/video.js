'use strict';

// The song's own video, played inside the pill.
//
// The real thing: once the song's video is known (videoinfo.py looks it up),
// videoplay.py streams it (picture only, via yt-dlp + GStreamer) at its own
// frame rate, kept in time with the song; a livestream plays at its live
// point. Until that stream is up, the YT Music tab's own frames (small JPEGs
// of its <video>, bridge.js -> onVideo) are shown if they come steadily.
// Each view (pill, popup) shows the picture through a GPU shader that crops
// it to fill its place and rounds / fades its edges like the pill.

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GdkPixbuf from 'gi://GdkPixbuf';
import St from 'gi://St';

import { pillRadius, cornerExt } from './shape.js';

Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');
Gio._promisify(Gio.BufferedInputStream.prototype, 'fill_async');

// title + first artist name, lower-case: YT Music's queue ("A & B • Album")
// and the player ("A, B") then give the same key.
export const songKey = (title, artist) => {
    const t = (title ?? '').trim().toLowerCase();
    const a = (artist ?? '').split(/\s*(?:•|,|&|\bfeat\.?|\bft\.?|\band\b)\s*/i)[0].trim().toLowerCase();
    return `${t}|${a}`;
};

const PLAYER = GLib.build_filenamev([GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]), 'videoplay.py']);
const STREAM_WIDTH = 512;
const STREAM_SYNC_US = 1000000;     // tell the player where the song is, this often
const STREAM_IDLE_US = 5 * 60e6;    // paused this long: the player (and its file) goes; play starts it again

// which video belongs to a song (found by videoinfo.py), cached a week
const LOOKUP_DIR = GLib.build_filenamev([GLib.get_user_cache_dir(), 'ytmusic-pill', 'lookup']);
const HELPER = GLib.build_filenamev([GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]), 'videoinfo.py']);
const LOOKUP_TIMEOUT_S = 60;    // slow wifi: search + watch page can take ~30 s
const LOOKUP_MAX_AGE_S = 7 * 24 * 3600;
const LOOKUP_MISS_AGE_S = 3600;     // "no video" is retried after an hour
const LOOKUP_ERR_AGE_S = 120;       // ...but a lookup that failed on the network after 2 min
const LOOKUP_LIVE_AGE_S = 600;      // a livestream is looked at again after 10 min (it may have ended)

const STALE_US = 700000;   // no new frame for this long: the video is gone (audio-only song, hidden tab)
// When the tab is on another screen / behind other windows, Chrome throttles it
// and frames come in bursts or about once a second. While the real stream is
// on its way, such frames are not shown: only steady ones count.
const SMOOTH_GAP_US = 220000;   // frames closer than this are "steady"
const SMOOTH_IN = 8;            // this many steady frames in a row to switch to live
const SPARSE_STALE_US = 3000000; // no stream coming: hold the last tab frame this long
// Frames carry their video time. They are played back by that time, a little
// behind, so frames that arrive unevenly (or in bursts) still show evenly.
const BUF_MIN_US = 60000, BUF_MAX_US = 400000;
const BUF_FRAMES = 48;

// ShaderEffect uniforms: a JS number that happens to be whole is sent as an
// int, which a float uniform rejects. Nudge it off the integer.
const f = x => {
    const v = Number(x) || 0;
    return Number.isInteger(v) ? v + 1e-4 : v;
};

const SHADER = `
uniform sampler2D tex;
uniform float w;        // stage size (actor units)
uniform float h;
uniform float rTL;      // corner radii (0 = square)
uniform float rTR;
uniform float rBR;
uniform float rBL;
uniform float fadeR;    // fade out over this many units at the right edge (into the pill)
uniform float fadeL;    // fade in over this many units at the left edge (out of the glow)
uniform float fadeT;    // fade in over this many units at the top (out of the card)
uniform float alpha;    // fade in / out
uniform float scrim;    // > 0: a soft dark shade rising from the bottom (under the title and buttons)
uniform float prog;     // >= 0: the song's progress, drawn as a thin line along the bottom
uniform float progH;    // its thickness (units)
uniform float pr;       // its colour
uniform float pg;
uniform float pb;
uniform float vib;      // > 0: more colour (saturation boost)
uniform float con;      // 0..1: a gentle S-curve (punchier contrast)
uniform float blurB;    // > 0: this fraction at the bottom goes soft (blurred, a little darker)
uniform float pad;      // 1: the offscreen buffer is padded (2 units top/left, 1 bottom/right,
                        // Clutter's enlarge_for_effects): map to the actor's own box

float hash(vec2 p) {
    return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453);
}

// continuous (superellipse, n = 4) corner, the same outline as shape.js
// squirclePath; r = the corner's extent. Edge antialiased over ~1.4 px.
float corner(vec2 p, vec2 c, float r, vec2 dir) {
    if (r <= 0.0) return 1.0;
    vec2 d = (p - c) * dir;
    if (d.x <= 0.0 || d.y <= 0.0) return 1.0;
    vec2 q = d / r;
    q = q * q;
    float n = sqrt(sqrt(q.x * q.x + q.y * q.y)) * r;
    return clamp((r - n) / 1.4 + 0.5, 0.0, 1.0);
}

// actor box (0..1) -> where that is in the (maybe padded) buffer
vec2 buf(vec2 s) {
    if (pad < 0.5) return s;
    return (s * vec2(w, h) + 2.0) / vec2(w + 3.0, h + 3.0);
}

void main() {
    vec2 uv = cogl_tex_coord_in[0].st;
    float inside = 1.0;
    if (pad > 0.5) {
        vec2 P = uv * vec2(w + 3.0, h + 3.0) - 2.0;
        inside = clamp(P.x / 1.4 + 0.5, 0.0, 1.0) * clamp((w - P.x) / 1.4 + 0.5, 0.0, 1.0)
            * clamp(P.y / 1.4 + 0.5, 0.0, 1.0) * clamp((h - P.y) / 1.4 + 0.5, 0.0, 1.0);
        if (inside <= 0.0) { cogl_color_out = vec4(0.0); return; }
        uv = P / vec2(w, h);
    }
    vec2 p = uv * vec2(w, h);
    // the frame's outermost rows/columns are often dark (encoder edge, a
    // sliver of letterbox): zoom in a hair so they never show as a black line
    vec2 st = vec2(0.012, 0.022) + clamp(uv, 0.0, 1.0) * vec2(0.976, 0.956);
    vec4 c = texture2D(tex, buf(st));
    if (blurB > 0.0) {
        float k = smoothstep(1.0 - blurB, 1.0, uv.y);
        if (k > 0.0) {
            vec2 r = vec2(3.0 / w, 3.0 / h) * k;
            vec3 b = vec3(0.0);
            float ws = 0.0;
            for (int i = -2; i <= 2; i++)
                for (int j = -2; j <= 2; j++) {
                    float wt = exp(-0.25 * float(i * i + j * j));
                    b += wt * texture2D(tex, buf(clamp(st + vec2(float(i), float(j)) * r, vec2(0.015), vec2(0.985)))).rgb;
                    ws += wt;
                }
            c.rgb = mix(c.rgb, b / ws, k) * (1.0 - 0.3 * k * k);
        }
    }
    if (vib > 0.0 || con > 0.0) {
        float l = dot(c.rgb, vec3(0.299, 0.587, 0.114));
        c.rgb = clamp(mix(vec3(l), c.rgb, 1.0 + vib), 0.0, 1.0);
        c.rgb = mix(c.rgb, c.rgb * c.rgb * (3.0 - 2.0 * c.rgb), con);
    }
    // the shade a video player puts under its controls: nothing in the top
    // half, then smoothly darker towards the bottom edge
    if (scrim > 0.0) {
        float k = smoothstep(0.38, 1.0, uv.y);
        c.rgb *= 1.0 - scrim * k * k * (3.0 - 2.0 * k);
    }
    if (prog >= 0.0 && progH > 0.0) {
        float band = smoothstep(h - progH - 0.6, h - progH + 0.4, p.y);
        float done = 1.0 - smoothstep(prog * w - 0.6, prog * w + 0.6, p.x);
        vec3 track = mix(c.rgb, vec3(1.0), 0.22);
        vec3 col = mix(track, vec3(pr, pg, pb), done);
        c.rgb = mix(c.rgb, col, band);
    }

    float m = 1.0;
    m *= corner(p, vec2(rTL, rTL), rTL, vec2(-1.0, -1.0));
    m *= corner(p, vec2(w - rTR, rTR), rTR, vec2(1.0, -1.0));
    m *= corner(p, vec2(w - rBR, h - rBR), rBR, vec2(1.0, 1.0));
    m *= corner(p, vec2(rBL, h - rBL), rBL, vec2(-1.0, 1.0));
    if (fadeR > 0.0) m *= smoothstep(w, w - fadeR, p.x);
    if (fadeL > 0.0) m *= smoothstep(0.0, fadeL, p.x);
    if (fadeT > 0.0) m *= smoothstep(0.0, fadeT, p.y);
    m *= alpha * inside;
    c.rgb += (hash(gl_FragCoord.xy) - 0.5) / 255.0;      // dither: smooth dark gradients (scrim, fades)
    cogl_color_out = vec4(c.rgb * m, m);
}
`;

// The pill's tail beside the video (canvas mode), like a music app's
// ambient light: the video's own right-hand side mirrored outwards and
// blurred more the further it goes, more colourful, sinking into the song's
// colour and darker towards the right and the bottom (where the visualiser
// stands). It shares the video's picture, so it changes live with it.
const GLOW_SHADER = `
uniform sampler2D tex;
uniform float w;
uniform float h;
uniform float R;        // corner radius (both ends)
uniform float L;        // the video starts this far from the pill's left end
uniform float vw;       // the video's width (units)
uniform float fR;       // the video's soft right edge (units)
uniform float fL;       // the video's soft left edge (units)
uniform float alpha;
uniform float lift;     // 0..1 the bass: the light breathes with it
uniform float tr;
uniform float tg;
uniform float tb;
// ambient colours (0..1): the video's right / left side, top-mid-bottom,
// averaged over a wide area and smoothed over time on the CPU. Past the seam
// the tail is lit by THESE, not by a mirrored copy of the picture, so a face
// or a caption reaching the edge never shows up in the light.
uniform float a0;
uniform float a1;
uniform float a2;
uniform float a3;
uniform float a4;
uniform float a5;
uniform float a6;
uniform float a7;
uniform float a8;
uniform float a9;
uniform float a10;
uniform float a11;
uniform float a12;
uniform float a13;
uniform float a14;
uniform float a15;
uniform float a16;
uniform float a17;
// 1 = the right tail is a blurred REFLECTION of the video (setting
// tailStyle 'reflection'); 0 = the soft ambient colours above (default)
uniform float refl;
uniform float pad;      // 1: the offscreen buffer is padded (2 units top/left, 1 bottom/right)

// folds a coordinate back into [lo, hi] (mirror, not clamp): a clamp piles
// the frame's dark outermost column/row into the blur as a black line
float fold(float x, float lo, float hi) {
    float s = hi - lo;
    float t = mod(x - lo, 2.0 * s);
    return lo + (t > s ? 2.0 * s - t : t);
}

vec3 grad3(vec3 a, vec3 b, vec3 c, float y) {
    float t = smoothstep(0.0, 1.0, y);
    return t < 0.5 ? mix(a, b, smoothstep(0.0, 1.0, t * 2.0)) : mix(b, c, smoothstep(0.0, 1.0, t * 2.0 - 1.0));
}

float hash(vec2 p) {
    return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453);
}

// continuous (superellipse, n = 4) corner, the same outline as shape.js
// squirclePath; r = the corner's extent. Edge antialiased over ~1.4 px.
float corner(vec2 p, vec2 c, float r, vec2 dir) {
    if (r <= 0.0) return 1.0;
    vec2 d = (p - c) * dir;
    if (d.x <= 0.0 || d.y <= 0.0) return 1.0;
    vec2 q = d / r;
    q = q * q;
    float n = sqrt(sqrt(q.x * q.x + q.y * q.y)) * r;
    return clamp((r - n) / 1.4 + 0.5, 0.0, 1.0);
}

// actor box (0..1) -> where that is in the (maybe padded) buffer
vec2 buf(vec2 s) {
    if (pad < 0.5) return s;
    return (s * vec2(w, h) + 2.0) / vec2(w + 3.0, h + 3.0);
}

void main() {
    vec2 uv = cogl_tex_coord_in[0].st;
    if (pad > 0.5) {
        // Clutter padded the buffer: map back to the actor's own box, and
        // nothing outside it (it showed past the pill's rim)
        vec2 P = uv * vec2(w + 3.0, h + 3.0) - 2.0;
        if (P.x < 0.0 || P.y < 0.0 || P.x > w || P.y > h) { cogl_color_out = vec4(0.0); return; }
        uv = P / vec2(w, h);
    }
    vec2 p = uv * vec2(w, h);
    // under the fully opaque part of the video nothing of this layer can be
    // seen: skip the 77-tap blur there (about half the pill in Maximum)
    if (L > 0.5 && alpha > 0.999 && p.x > L + fL + 2.0 && p.x < L + vw - fR - 2.0) {
        cogl_color_out = vec4(0.0);
        return;
    }
    // this actor spans the whole pill, under the video. Under the video's
    // soft edges: the very same picture (no seam); past them, on BOTH sides,
    // the picture mirrored outwards, blurring as it goes.
    float vx = (p.x - L) / max(1.0, vw);
    float tr_ = clamp((p.x - L - vw) / max(1.0, w - L - vw), 0.0, 1.0);
    // the left blur starts inside the video's soft left edge, so the seam
    // there is already soft (a sharp copy showed the frame's dark edge
    // column as a black line)
    float tl_ = L > 0.5 ? clamp((L * 1.6 - p.x) / (L * 1.6), 0.0, 1.0) : 0.0;
    // the left lead is short: it blurs and darkens only part of the way
    // the blur starts already inside the video's soft right edge and rises
    // fast (ease-out): text or a silhouette touching the edge no longer shows
    // as a crisp mirrored copy / streak at the seam - it melts into the light
    float s0 = L + vw - fR;
    // smoothstep needs its two edges apart (undefined, can give garbage
    // pixels, when they meet: fR = 0 on youtube.com)
    float s1 = max(L + vw, s0 + 1.0);
    float rb = clamp((p.x - s0) / max(1.0, w - s0), 0.0, 1.0);
    // reflection: the blur grows slowly (the picture carries on almost sharp
    // past the seam); glow: rises fast (ease-out)
    if (refl > 0.5) {
        // reflection: half the blur arrives across the video's soft edge, so
        // the mirror line (where the picture folds back) is already melted
        // when the video has faded out; the rest grows slowly further out
        float sf = smoothstep(s0, max(L + vw + 0.15 * fR, s0 + 1.0), p.x);
        float g = clamp((p.x - L - vw) / max(1.0, w - L - vw), 0.0, 1.0);
        rb = 0.5 * sf + 0.5 * g * (0.4 + 0.6 * g);
    } else {
        // glow: ONE long S-curve of blur that begins far inside the video,
        // under the still-opaque picture where nobody sees it. Where the
        // video starts to fade the glow is already a little soft and only
        // softens gently from there on (no steep step = no visible start),
        // and by the fold at the video's edge it is blurred enough that the
        // mirror can't show as a line.
        float b0 = L + vw - 2.5 * max(fR, 8.0);
        float b1 = max(L + vw + 0.6 * max(1.0, w - L - vw), b0 + 1.0);
        rb = smoothstep(b0, b1, p.x);
    }
    float t = max(rb, tl_ * 0.9);
    // left lead: same as the right glow - the mirror is blurred well already
    // where the video starts to fade in (still opaque there), so its fold at
    // the video's left edge can't show as a line
    if (L > 0.5 && vx < 0.5) {
        float fl = max(1.0, fL);
        t = max(t, 0.6 * (1.0 - smoothstep(L, L + fl, p.x)));
    }
    float u0 = vx < 0.0 ? min(-vx, 0.55) : (vx > 1.0 ? max(2.0 - vx, 0.45) : vx);
    // right tail (both styles): the tail mirrors the video's right part
    // smoothly, squeezed to fit (a clamped u0 stretched one column into
    // streaks), and the taps fold off the frame's edges instead of clamping
    bool rt = vx > 0.5;
    bool rf = refl > 0.5 && rt;
    if (rt && vx > 1.0) {
        // 1:1 scale at the seam (the mirror continues the picture at its own
        // size, no jump), compressing gently further out so the whole tail
        // still fits in the video's right 60%
        float tlen = max(0.05, (w - L - vw) / max(1.0, vw));
        float d = vx - 1.0;
        float k = tlen > 0.6 ? (tlen - 0.6) / (0.6 * tlen) : 0.0;
        u0 = 1.0 - d / (1.0 + k * d);
    }
    // keep off the frame's outermost columns (often dark or a bar's edge)
    if (!rt) u0 = clamp(u0, 0.05, 0.95);
    // a dense, gaussian-weighted blur (a few far-apart copies of the picture
    // showed as stripes), each pixel's taps nudged by a fixed noise so what
    // is left of any structure turns into fine grain instead of lines
    float sx = 0.0015 + (rf ? 0.022 : 0.055) * t;
    float sy = 0.003 + (rf ? 0.014 : 0.04) * t;
    float n1 = hash(gl_FragCoord.xy) - 0.5;
    float n2 = hash(gl_FragCoord.yx + 17.0) - 0.5;
    vec3 acc = vec3(0.0);
    float wsum = 0.0;
    for (int i = -3; i <= 3; i++) {
        for (int j = -5; j <= 5; j++) {
            float fi = float(i) + n1, fj = float(j) + n2;
            float wt = exp(-0.11 * fi * fi - 0.05 * fj * fj);
            // same slight zoom as the video itself, so the two meet without a seam
            vec2 q = vec2(0.012 + 0.976 * (u0 + fi * sx), 0.022 + 0.956 * (uv.y + fj * sy));
            // fold exactly at the edge the video itself shows (st inset 1.2% / 2.2%):
            // folding further in mirrored a thin strip twice = a bulge line at the seam
            q = rt ? vec2(fold(q.x, 0.012, 0.988), fold(q.y, 0.022, 0.978))
                   : clamp(q, vec2(0.02, 0.03), vec2(0.98, 0.97));
            acc += wt * texture2D(tex, buf(q)).rgb;
            wsum += wt;
        }
    }
    vec3 c = acc / wsum;
    // hand over from the (blurred) picture to the soft ambient colour: still
    // the picture under the video's own fade (no seam), all colour soon after
    // glow: the colour takes over only once the picture is already blurred
    // (from the middle of the video's fade), over a longer, softer stretch
    // glow: a long quintic ramp from inside the video's fade to 3/4 of the
    // tail - it starts imperceptibly (flat 1st + 2nd derivative), so the
    // colour seeps in instead of beginning at a visible line
    float kx = clamp((p.x - s0) / max(1.0, L + vw + 0.75 * max(1.0, w - L - vw) - s0), 0.0, 1.0);
    float kR = rf ? smoothstep(s0, s0 + fR + 0.22 * max(1.0, w - s0), p.x)
                  : kx * kx * kx * (kx * (kx * 6.0 - 15.0) + 10.0);
    float kL = L > 0.5 ? 1.0 - smoothstep(L * 0.15, L + 0.35 * L, p.x) : 0.0;
    vec3 amb = vx > 0.5 ? grad3(vec3(a0, a1, a2), vec3(a3, a4, a5), vec3(a6, a7, a8), uv.y)
                         : grad3(vec3(a9, a10, a11), vec3(a12, a13, a14), vec3(a15, a16, a17), uv.y);
    // reflection: the blurred mirror stays, only a breath of ambient colour
    // so a busy picture settles a little towards the far end
    c = mix(c, amb, vx > 0.5 ? (rf ? 0.08 * kR * kR : kR) : kL);
    float l = dot(c, vec3(0.299, 0.587, 0.114));
    // colour/darkening: full on the right tail, gentle on the short left lead
    float e = smoothstep(0.0, 1.0, max(tr_, tl_ * 0.45));
    // glow, right tail: tint / saturation / dimming creep in the same
    // gradual way (quintic, reaching full a little before the far end)
    if (!rf && rt) {
        float er = clamp(tr_ / 0.85, 0.0, 1.0);
        e = er * er * er * (er * (er * 6.0 - 15.0) + 10.0);
    }
    // reflection keeps the video's own colour (vib 0.3) all the way out
    c = clamp(mix(vec3(l), c, rf ? 1.3 : mix(1.3, 1.5, e)), 0.0, 1.0);
    c = mix(c, c * c * (3.0 - 2.0 * c), rf ? 0.14 : 0.14 * (1.0 - e));     // the video's own contrast (reflection: all the way)
    c = mix(c, vec3(tr, tg, tb), (rf ? 0.06 : 0.32) * e);
    // a real ambient light: stays bright and colourful, breathing with the bass
    // (reflection: barely darker than the video, so it reads as more video)
    c *= rf ? mix(1.0, 0.86, e) * (1.0 + 0.1 * lift * e)
            : mix(vx > 0.5 ? 1.0 : 0.95, 0.68, e) * (1.0 + 0.25 * lift * e);    // right seam = the video's own brightness
    c *= 1.0 - 0.16 * smoothstep(0.35, 1.0, tr_);    // dims gently towards the far end
    // the same soft, darker bottom as the video at the joint, a little more further out
    float kb = smoothstep(0.82, 1.0, uv.y);    // = the video's blurB 0.18
    c *= mix(1.0 - 0.3 * kb * kb, 1.0 - 0.22 * smoothstep(0.5, 1.0, uv.y), e);
    float m = corner(p, vec2(w - R, R), R, vec2(1.0, -1.0));
    m *= corner(p, vec2(w - R, h - R), R, vec2(1.0, 1.0));
    m *= corner(p, vec2(R, R), R, vec2(-1.0, -1.0));
    m *= corner(p, vec2(R, h - R), R, vec2(-1.0, 1.0));
    m *= alpha;
    c += (hash(gl_FragCoord.xy + 3.1) - 0.5) / 255.0;    // dither: no banding in the dark gradients
    cogl_color_out = vec4(c * m, m);
}
`;

export class VideoFeed {
    constructor() {
        this.aspect = 16 / 9;
        this.lastUs = 0;
        this.frames = 0;
        this._pix = null;            // the frame on show as a pixbuf (made only when needed)
        this._raw = null;            // the streamed frame on show: {bytes, w, h, stride}, already at screen size
        this._needs = new Map();     // view -> {w, h, at}: the size each showing view draws at (device px)
        this._size = null;           // [w, h] the stream was last asked for
        this.trim = [0, 0, 1, 1];    // the picture inside it, without letterbox bars
        this.serial = 0;             // bumps with every new frame
        this.pixbufUs = 0;
        this.onLookup = null;        // (key, info) once the song's video is found (info null: it has none)
        this._views = new Set();
        this._bad = 0;
        this._steady = 0;            // steady live frames in a row
        this._queue = [];            // decoded live frames waiting for their time: {pix, mt}
        this._off = null;            // monotonic us minus video us (fastest arrival seen)
        this._jit = 0;               // how late frames arrive beyond that (us)
        this._lastMt = -1;
        this._info = null;           // VideoInfo of the current song's video
        this._infoKey = null;        // song it is for
        this._infoVid = '';          // video id it was asked with
        this._infoState = 'none';    // 'none' | 'loading' | 'ready' | 'missing'
        this._infoProc = null;
        this._cancel = new Gio.Cancellable();
        this._stream = null;         // Stream playing the real video, if any
        this._streamVid = '';
        this._streamFail = new Map(); // vid -> time it failed (not retried for a while)
        GLib.mkdir_with_parents(LOOKUP_DIR, 0o700);
    }

    // ---- the real video, streamed ------------------------------------------

    // Start playing this video's picture (the song's key it belongs to).
    _startStream(key, vid, bySearch, length) {
        if (!/^[A-Za-z0-9_-]{11}$/.test(vid ?? '')) return;
        this._streamWant = { key, vid, bySearch, length };    // tickStream retries it
        if (this._stream && this._streamVid === vid && !this._stream.dead) {
            // same video, but the song's key changed (Chrome sends the artist a
            // moment after the title): move the running player over to the new
            // key, else every frame is dropped as "another song's" (= only the
            // cover banner shows while the video plays unseen)
            if (this._streamKey !== key) {
                const st = this._stream;
                this._stream = null;          // so _adopt does not stop it
                this._adopt(key, vid, st, bySearch, length);
            }
            return;
        }
        // this song's video is already playing and a later lookup named another
        // upload: keep it only when both are search guesses. The song's own
        // video (named by the tab, not a search) always replaces a guess.
        if (this._stream && !this._stream.dead && this._streamKey === key &&
            (bySearch || !this._stream.bySearch)) return;
        const pre = this._takePrefetch(key, vid);
        if (pre) { this._adopt(key, vid, pre, bySearch, length); return; }
        // a failed video is tried again a few times (the stream address may
        // just have expired, or the network hiccuped), then left for 10 min
        const fail = this._streamFail.get(vid);
        if (fail) {
            const since = GLib.get_monotonic_time() - fail.at;
            if (fail.n >= 3 ? since < 10 * 60e6 : since < 4e6 * fail.n) return;
        }
        this._stream?.stop();
        this._stream = null;
        this._streamVid = vid;
        this._streamKey = key;
        this._adopt(key, vid, this._newStream(vid), bySearch, length);
    }

    // Make st this song's stream (new, or the prefetched one).
    _adopt(key, vid, st, bySearch, length) {
        this._stream?.stop();
        this._streamVid = vid;
        this._streamKey = key;
        this._streamWant = { key, vid, bySearch, length };
        st.bySearch = bySearch;
        st.infoLength = length;
        st.frames = 0;              // counts again from its first frame shown here
        st.playing = null;
        st.syncAt = 0;
        st.onFrame = fr => {
            if (st !== this._stream || key !== this._infoKey) return;
            this._showRaw(fr, st.aspect);
            this.pixbufUs = GLib.get_monotonic_time();
            this.frames++;
        };
        st.onDead = why => {
            if (why) {
                const n = (this._streamFail.get(vid)?.n ?? 0) + 1;
                this._streamFail.set(vid, { at: GLib.get_monotonic_time(), n });
                console.warn(`ytmusic: video stream stopped (${n}): ${why}`);
            }
            if (st === this._stream) this._stream = null;
        };
        st.onFrame0 = () => this._streamFail.delete(vid);
        this._stream = st;
    }

    // a player that starts at the size the pill last drew the video at
    _newStream(vid) {
        const [w, h] = this._size ?? [STREAM_WIDTH, 0];
        return new Stream(vid, w, h);
    }

    // The biggest size a showing view draws the video at (device px): the
    // stream is asked for exactly that, so its frames need no scaling.
    need(view, w, h) {
        this._needs.set(view, { w, h, at: GLib.get_monotonic_time() });
    }

    _sizeWanted() {
        const now = GLib.get_monotonic_time();
        let best = null;
        for (const [v, n] of this._needs) {
            if (now - n.at > 600000) { this._needs.delete(v); continue; }
            if (!best || n.w * n.h > best[0] * best[1]) best = [n.w, n.h];
        }
        return best;
    }

    _stopStream() {
        this._streamWant = null;
        this._stream?.stop();
        this._stream = null;
        this._streamVid = '';
    }

    // ---- the next song's video, got ready before it starts ---------------------

    // Near the end of a song: look up the next one's video and start its
    // player paused, so it has its opening seconds downloaded when it begins.
    // Only one is kept; a prefetch the next song does not use is dropped.
    async prefetch(key, title, artist) {
        if (this._pre?.key === key || key === this._infoKey) return;
        this._dropPrefetch();
        const pre = { key, vid: '', info: null, stream: null, proc: null };
        this._pre = pre;
        const dir = GLib.build_filenamev([LOOKUP_DIR,
            GLib.compute_checksum_for_string(GLib.ChecksumType.SHA1, `v2|t:${key}`, -1)]);
        let info = this._readInfo(dir);
        if (info === undefined) {
            try {
                const py = GLib.find_program_in_path('python3');
                if (!py) return;
                // --name=value: a title or id may start with '-' (read as an option otherwise)
                const proc = Gio.Subprocess.new([py, '-I', HELPER, `--out=${dir}`,
                    `--title=${title ?? ''}`, `--artist=${artist ?? ''}`],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
                pre.proc = proc;
                const timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, LOOKUP_TIMEOUT_S, () => {
                    proc.force_exit();
                    return GLib.SOURCE_REMOVE;
                });
                let out = null;
                try {
                    [out] = await proc.communicate_utf8_async(null, this._cancel);
                } finally {
                    GLib.source_remove(timer);
                    pre.proc = null;
                }
                const d = JSON.parse(out ?? '');
                info = VideoInfo.from(d);
            } catch (_e) {
                return;
            }
        }
        if (pre !== this._pre || !info?.videoId) return;
        const fail = this._streamFail.get(info.videoId);
        if (fail && fail.n >= 3) return;
        pre.info = info;
        pre.vid = info.videoId;
        const st = this._newStream(pre.vid);
        st.onDead = () => { if (pre.stream === st) pre.stream = null; };
        pre.stream = st;
    }

    _dropPrefetch() {
        const pre = this._pre;
        this._pre = null;
        if (!pre) return;
        try { pre.proc?.force_exit(); } catch (_e) {}
        pre.stream?.stop();
    }

    // the prefetched player, if it is this song's (vid '' = any video of it)
    _takePrefetch(key, vid) {
        const pre = this._pre;
        if (!pre?.stream || pre.stream.dead || pre.key !== key || (vid && pre.vid !== vid)) return null;
        const st = pre.stream;
        pre.stream = null;
        this._pre = null;
        return st;
    }

    // A new song started: use its prefetched video straight away, before the
    // lookups for it finish. Else drop the prefetch.
    usePrefetch(key) {
        const pre = this._pre;
        if (!pre || pre.key !== key || !pre.stream || pre.stream.dead) { this._dropPrefetch(); return false; }
        const info = pre.info;
        this._infoProc?.force_exit();
        this._infoProc = null;
        this._infoKey = key;
        this._infoVid = '';
        this._info = info;
        this._infoState = 'ready';
        this._startStream(key, pre.vid, info.bySearch, info.length);
        return true;
    }

    // the streamed video is up (has drawn a frame of this song)
    get streaming() {
        const st = this._stream;
        return !!st && !st.dead && st.frames > 0 && this._streamKey === this._infoKey;
    }

    // The video was switched off: stop the player (the lookup stays known).
    pause() { this.reset(); this._dropPrefetch(); }

    // ...and on again, mid-song: pick up the current song's video.
    resume() {
        const b = this._info;
        if (this._infoState === 'ready' && b?.videoId) this._startStream(this._infoKey, b.videoId, b.bySearch, b.length);
    }

    // For the start-of-song wait: 'ready' (the real video has a frame),
    // 'none' (this song has no video, or it failed), else 'wait'.
    videoReadiness(key) {
        if (key !== this._infoKey) return 'wait';
        if (this.streaming) return 'ready';
        if (this._infoState === 'missing') return 'none';
        if (this._infoState === 'ready' && !this._info?.videoId) return 'none';
        const vid = this._streamWant?.vid;
        if (vid && this._streamFail.has(vid) && (!this._stream || this._stream.dead)) return 'none';
        return 'wait';
    }

    // Per animation tick: keep the stream where the song is. pos / len in s.
    tickStream(pos, len, playing) {
        let st = this._stream;
        if (!st || st.dead) {
            // it died (network / expired address): try again, with a backoff
            const w = this._streamWant;
            if (!w || w.key !== this._infoKey || !playing) return;
            this._startStream(w.key, w.vid, w.bySearch, w.length);
            st = this._stream;
            if (!st || st.dead) return;
        }
        const now = GLib.get_monotonic_time();
        if (playing !== st.playing) { st.playing = playing; st.send(playing ? 'play' : 'pause'); st.syncAt = 0; st.pausedAt = now; }
        if (!playing && st.frames > 0 && now - (st.pausedAt ?? now) > STREAM_IDLE_US) {
            // long pause: let the player and its file go (play starts it again)
            st.stop();
            this._stream = null;
            return;
        }
        // the size the views draw at changed (stage size setting, popup opened): ask
        // for frames at that size, once it has held for a moment
        const want = this._sizeWanted();
        if (want && (want[0] !== st.size[0] || want[1] !== st.size[1])) {
            if (!this._sizeSince || this._sizeKey !== `${want}`) { this._sizeSince = now; this._sizeKey = `${want}`; }
            else if (now - this._sizeSince > 150000) {
                st.size = want;
                this._size = want;
                st.send(`size ${want[0]} ${want[1]}`);
            }
        }
        // a livestream has no song position to follow: it plays at its live point
        if (st.isLive || now - st.syncAt < STREAM_SYNC_US) return;
        st.syncAt = now;
        // a video found by search has its own length: map the song onto it
        let t = pos, rate = 1;
        const vlen = st.length || st.infoLength;
        if (st.bySearch && len > 0 && vlen > 0 && Math.abs(vlen - len) > 2) {
            const r = vlen / len;
            if (r > 0.85 && r < 1.18) { rate = r; t = pos * r; }
        }
        if (vlen > 0) t = Math.min(t, Math.max(0, vlen - 0.5));
        st.send(`pos ${t.toFixed(3)} ${rate.toFixed(4)}`);
    }

    // ---- which video belongs to the song ------------------------------------

    lookupState(key) { return key === this._infoKey ? this._infoState : 'none'; }

    // Find the video behind this song (cached a week), then start playing it.
    lookup(key, title, artist, vid) {
        vid = /^[A-Za-z0-9_-]{11}$/.test(vid ?? '') ? vid : '';
        if (key === this._infoKey && (vid === this._infoVid || (!vid && this._infoState !== 'none'))) return;
        if (key === this._infoKey && this._infoState === 'ready' && !vid) return;
        this._infoProc?.force_exit();
        this._infoProc = null;
        this._infoKey = key;
        this._infoVid = vid;
        this._info = null;
        this._infoState = 'loading';
        // v2: the stricter video match (older title lookups may have named the wrong video)
        const id = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA1, `v2|${vid || `t:${key}`}`, -1);
        const dir = GLib.build_filenamev([LOOKUP_DIR, id]);
        const cached = this._readInfo(dir);
        if (cached !== undefined) { this._infoDone(key, cached); return; }
        this._fetchInfo(key, dir, title, artist, vid).catch(e => {
            console.warn('ytmusic: video lookup failed:', e.message);
            if (key === this._infoKey) this._infoDone(key, null);
        });
    }

    // undefined = not cached; null = cached as "no video"; else a VideoInfo.
    // A livestream is never taken from the cache: it may have ended since.
    _readInfo(dir) {
        try {
            const file = Gio.File.new_for_path(GLib.build_filenamev([dir, 'video.json']));
            const fi = file.query_info('time::modified', Gio.FileQueryInfoFlags.NONE, null);
            const age = Date.now() / 1000 - fi.get_modification_date_time().to_unix();
            if (age > LOOKUP_MAX_AGE_S) return undefined;
            const [, bytes] = file.load_contents(null);
            const d = JSON.parse(new TextDecoder().decode(bytes));
            if ((!d || d.kind === 'none') && age > (d?.error ? LOOKUP_ERR_AGE_S : LOOKUP_MISS_AGE_S)) return undefined;
            if (d?.isLive && age > LOOKUP_LIVE_AGE_S) return undefined;
            return VideoInfo.from(d);
        } catch (_e) {
            return undefined;
        }
    }

    async _fetchInfo(key, dir, title, artist, vid) {
        const py = GLib.find_program_in_path('python3');
        if (!py) { this._infoDone(key, null); return; }
        // --name=value: a title or video id may start with '-' (e.g. -bnfM40qz1g)
        const argv = [py, '-I', HELPER, `--out=${dir}`, `--title=${title ?? ''}`, `--artist=${artist ?? ''}`];
        if (vid) argv.push(`--vid=${vid}`);
        const len = this.lenHint?.(key) ?? 0;
        if (len > 0) argv.push('--length', String(Math.round(len)));
        const proc = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        this._infoProc = proc;
        const timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, LOOKUP_TIMEOUT_S, () => {
            proc.force_exit();
            return GLib.SOURCE_REMOVE;
        });
        let out = null;
        try {
            [out] = await proc.communicate_utf8_async(null, this._cancel);
        } finally {
            GLib.source_remove(timer);
            if (this._infoProc === proc) this._infoProc = null;
        }
        if (key !== this._infoKey || this._cancel.is_cancelled()) return;
        let d = null;
        try { d = JSON.parse(out ?? ''); } catch (_e) {}
        this._infoDone(key, VideoInfo.from(d));
    }

    _infoDone(key, info) {
        if (key !== this._infoKey) return;
        this._info = info;
        this._infoState = info ? 'ready' : 'missing';
        if (info?.videoId) this._startStream(key, info.videoId, info.bySearch, info.length);
        this.onLookup?.(key, info);
    }

    // something to show: the stream, or the tab's frames
    get showing() {
        return this.live;
    }

    // a video is playing or on its way (the pill's loop keeps it in step)
    get busy() {
        return (!!this._stream && !this._stream.dead) || this._infoState === 'loading' || this._queue.length > 0;
    }

    // each view crops this frame for itself (VideoView._render)
    get pixbuf() {
        if (!this._pix && this._raw) {
            const r = this._raw;
            this._pix = GdkPixbuf.Pixbuf.new_from_bytes(r.bytes, GdkPixbuf.Colorspace.RGB, false, 8, r.w, r.h, r.stride);
        }
        return this._pix;
    }

    set pixbuf(p) {
        this._pix = p;
        this._raw = null;
    }

    get hasFrame() { return !!(this._raw || this._pix); }

    // a streamed frame: already cut to the stage's shape, bars trimmed, at its size
    _showRaw(fr, aspect) {
        this._raw = fr;
        this._pix = null;
        this.trim = [0, 0, fr.w, fr.h];
        this.aspect = aspect > 0 ? aspect : fr.w / fr.h;
        this.serial++;
        // straight onto the screen as it arrives: the pill's own loop then
        // never has to run at the full refresh rate just to keep up
        for (const v of this._views) v.pushRaw(fr, this.serial);
    }

    _show(pix) {
        this.pixbuf = pix;
        // Letterbox bars: real bars are in every frame, a dark scene only in
        // some. So looks are taken spread over the first seconds and the
        // SMALLEST bars win; decided once, then kept for the song (a trim
        // measured again and again slid the picture up and down; two looks
        // close together in a dark intro zoomed the whole song).
        const sz = pix.get_width() * 10000 + pix.get_height();
        if (sz !== this._trimSz) { this._trimSz = sz; this._trimLock = false; this._trimLooks = []; this._trimN = 0; this.trim = [0, 0, pix.get_width(), pix.get_height()]; }
        if (!this._trimLock && ++this._trimN >= (this._trimLooks.length ? 20 : 8)) {
            this._trimN = 0;
            const t = barTrim(pix);
            if (t) this._trimLooks.push(t);
            if (this._trimLooks.length >= 4) {
                const L = this._trimLooks;
                // per side, the smallest bar seen
                this.trim = [Math.min(...L.map(v => v[0])), Math.min(...L.map(v => v[1])),
                    Math.max(...L.map(v => v[2])), Math.max(...L.map(v => v[3]))];
                this._trimLock = true;
            }
        }
        this.serial++;
    }

    // New song: forget the last song's picture, and ignore the tab's frames
    // for a moment (it is still switching videos).
    reset() {
        this._stopStream();
        this.pixbuf = null;
        this.lastUs = 0;
        this.pixbufUs = 0;
        this._steady = 0;
        this._clearQueue();
        this.serial++;
        this._trimSz = 0;
        this._trimLock = false;
        this._quietUntil = GLib.get_monotonic_time() + 900000;
    }

    // A new song: nothing of the last one may show, until this song's own
    // video is found.
    newSong() {
        this.reset();
        this._infoProc?.force_exit();
        this._infoProc = null;
        this._info = null;
        this._infoKey = null;
        this._infoVid = '';
        this._infoState = 'none';
    }

    _clearQueue() {
        this._queue = [];
        this._off = null;
        this._jit = 0;
        this._lastMt = -1;
    }

    // a frame (base64 JPEG) from the YT Music tab; mt = its video time (s), if known
    push(b64, mt = null) {
        if (this._bad > 20) return;                  // this machine cannot decode them: stop trying
        if (this._quietUntil && GLib.get_monotonic_time() < this._quietUntil) return;
        if (this.streaming) return;                 // the real video is playing: no need
        try {
            const loader = GdkPixbuf.PixbufLoader.new_with_type('jpeg');
            loader.write_bytes(new GLib.Bytes(GLib.base64_decode(b64)));
            loader.close();
            const pix = loader.get_pixbuf();
            if (!pix) return;
            this._bad = 0;
            const now = GLib.get_monotonic_time();
            if (typeof mt !== 'number' || !isFinite(mt)) {
                // older tab script: no video time, show as it comes
                const gap = this.lastUs ? now - this.lastUs : Infinity;
                this._steady = gap < SMOOTH_GAP_US ? Math.min(this._steady + 1, 1000) : 0;
                this.lastUs = now;
                if (!this.live) return;
                this._showLive(pix, now);
                return;
            }
            // seek / new video / loop: start the clock again
            const mgap = this._lastMt >= 0 ? mt - this._lastMt : Infinity;
            if (mgap < -0.05 || mgap > 2.5) this._clearQueue();
            if (mgap <= 0 && mgap > -0.05) return;      // same / older frame
            // steady = the frames are close together in the VIDEO (arrival may be bursty)
            this._steady = mgap < SMOOTH_GAP_US / 1e6 ? Math.min(this._steady + 1, 1000) : 0;
            this._lastMt = mt;
            this.lastUs = now;
            // clock: video time -> monotonic, by the fastest arrival; it creeps
            // up slowly so one lucky early frame does not stick for ever
            const sample = now - mt * 1e6;
            if (this._off === null || sample < this._off) this._off = sample;
            else this._off += (sample - this._off) * 0.01;
            this._jit = Math.max(sample - this._off, this._jit * 0.96);
            this._queue.push({ pix, mt });
            if (this._queue.length > BUF_FRAMES) this._queue.splice(0, this._queue.length - BUF_FRAMES);
        } catch (e) {
            if (++this._bad === 1) console.warn('ytmusic: video frame not decoded:', e.message);
        }
    }

    // Per animation tick: put up the newest live frame whose time has come.
    tickLive() {
        if (this.streaming) { if (this._queue.length) this._clearQueue(); return; }
        if (!this._queue.length || this._off === null) return;
        const now = GLib.get_monotonic_time();
        const delay = Math.max(BUF_MIN_US, Math.min(BUF_MAX_US, this._jit + 30000));
        const playMt = (now - delay - this._off) / 1e6;
        let k = -1;
        for (let i = 0; i < this._queue.length; i++) if (this._queue[i].mt <= playMt) k = i;
        if (k < 0) return;
        const { pix } = this._queue[k];
        this._queue.splice(0, k + 1);
        // throttled tab while the stream is on its way: not shown
        if (!this.live) return;
        this._showLive(pix, now);
    }

    _showLive(pix, now) {
        this._show(pix);
        this.pixbufUs = now;
        this.frames++;
    }

    // new frames are arriving
    get live() {
        if (this.streaming) return true;
        if (this.lastUs <= 0) return false;
        const age = GLib.get_monotonic_time() - this.lastUs;
        if (this._streamWant) return age < STALE_US && this._steady >= SMOOTH_IN;
        // nothing smoother coming: keep the tab's picture up between sparse frames
        return age < SPARSE_STALE_US;
    }

    // A view of the video laid over a stage actor. mode: 'merge' (inside the
    // pill), 'card' (popup, under the card) or 'plain' (outside stage).
    attach(stage, mode) {
        const view = new VideoView(this, stage, mode);
        this._views.add(view);
        return view;
    }

    destroy() {
        this._cancel.cancel();
        this._stopStream();
        this._dropPrefetch();
        this._infoProc?.force_exit();
        this._info = null;
        for (const v of this._views) v.destroy();
        this._views.clear();
    }
}

// Letterbox / pillarbox bars: the near-black rows and columns at the edges.
// Returns the picture's box [x0, y0, x1, y1]. Each side on its own (a bar
// only at the top, or subtitles / a watermark on one bar: a row counts as
// black when 90% of it is); dark scenes are kept out by the lit-picture check
// here and by the smallest-of-several-looks rule in _show().
function barTrim(pix) {
    const W = pix.get_width(), H = pix.get_height();
    try {
        // look at a tiny copy: get_pixels() copies the whole buffer into the JS
        // heap, and doing that for every big frame kept the garbage collector
        // busy (each collection skips animation frames: the video stuttered)
        const SW = 64, SH = 36;
        const small = pix.scale_simple(SW, SH, GdkPixbuf.InterpType.NEAREST);
        const n = small.get_n_channels(), rs = small.get_rowstride();
        const px = small.get_pixels();
        const dark = (x, y) => {
            const o = y * rs + x * n;
            return Math.max(px[o], px[o + 1], px[o + 2]) < 30;
        };
        const rowLitShare = y => { let on = 0; for (let x = 1; x < SW - 1; x++) if (!dark(x, y)) on++; return on / (SW - 2); };
        const colLitShare = x => { let on = 0; for (let y = 1; y < SH - 1; y++) if (!dark(x, y)) on++; return on / (SH - 2); };
        const capY = Math.floor(SH * 0.3), capX = Math.floor(SW * 0.3);
        let t = 0; while (t < capY && rowLitShare(t) <= 0.1) t++;
        let b = 0; while (b < capY && rowLitShare(SH - 1 - b) <= 0.1) b++;
        let l = 0; while (l < capX && colLitShare(l) <= 0.1) l++;
        let r = 0; while (r < capX && colLitShare(SW - 1 - r) <= 0.1) r++;
        // a whole black frame (fade to black): keep it as it is
        if (t >= capY || b >= capY || l >= capX || r >= capX) return null;
        // a real bar ends where the picture starts, and the picture fills the
        // width (or height); a logo on a black screen lights only the middle
        // (one step inside the picture: the first row after a bar is a soft,
        // half-dark edge)
        if (t && rowLitShare(Math.min(SH - 1, t + 1)) < 0.45) return null;
        if (b && rowLitShare(Math.max(0, SH - 2 - b)) < 0.45) return null;
        if (l && colLitShare(Math.min(SW - 1, l + 1)) < 0.45) return null;
        if (r && colLitShare(Math.max(0, SW - 2 - r)) < 0.45) return null;
        const fy = v => Math.round(v * H / SH), fx = v => Math.round(v * W / SW);
        return [fx(l), fy(t), W - fx(r), H - fy(b)];
    } catch (_e) {
        return null;
    }
}

// videoplay.py running for one video: reads its frames off stdout.
class Stream {
    constructor(vid, width, height = 0) {
        this.vid = vid;
        this.frames = 0;
        this.length = 0;
        this.playing = null;
        this.syncAt = 0;
        this.dead = false;
        this.startedUs = 0;
        this.onFrame = null;
        this.onDead = null;
        this._cancel = new Gio.Cancellable();
        try {
            const py = GLib.file_test('/usr/bin/python3', GLib.FileTest.IS_EXECUTABLE)
                ? '/usr/bin/python3' : GLib.find_program_in_path('python3');
            this.size = [width, height];
            this._proc = Gio.Subprocess.new([py, '-I', PLAYER, `--vid=${vid}`, '--width', String(width), '--height', String(height)],
                Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        } catch (e) {
            this._die(`cannot start the player: ${e.message}`);
            return;
        }
        this._in = this._proc.get_stdin_pipe();
        this._out = new Gio.BufferedInputStream({ base_stream: this._proc.get_stdout_pipe(), buffer_size: 4 << 20 });
        this._read().catch(e => {
            if (!this._cancel.is_cancelled()) this._die(e.message);
        });
    }

    send(line) {
        if (this.dead || !this._in) return;
        try {
            this._in.write_all(new TextEncoder().encode(line + '\n'), null);
        } catch (_e) {}
    }

    // exactly n bytes, as GLib.Bytes (no copying through JS arrays)
    async _take(n) {
        const s = this._out;
        if (n > s.get_buffer_size()) s.set_buffer_size(n + 65536);
        while (s.get_available() < n) {
            const got = await s.fill_async(n - s.get_available(), GLib.PRIORITY_DEFAULT, this._cancel);
            if (got <= 0) throw new Error('player closed');
        }
        return s.read_bytes(n, null);
    }

    async _read() {
        const dv = b => new DataView(b.toArray().buffer);
        for (;;) {
            const head = (await this._take(8)).toArray();
            const magic = String.fromCharCode(head[0], head[1], head[2], head[3]);
            const n0 = new DataView(head.buffer, head.byteOffset, 8).getUint32(4, true);
            if (magic === 'YTVS') {
                const d = JSON.parse(new TextDecoder().decode((await this._take(n0)).toArray()));
                if (d.state === 'ready') {
                    this.length = Number(d.length) || 0;
                    this.isLive = !!d.live;      // a livestream: plays at its live point, no syncing
                    this.startedUs = GLib.get_monotonic_time();
                    this.syncAt = 0;
                }
                else if (d.state === 'error') { this._die(d.error || 'error'); return; }
                else if (d.state === 'eos') this.ended = true;   // last frame stays; a seek back plays again
                else if (d.state === 'aspect') this.aspect = Number(d.aspect) || 0;
            } else if (magic === 'YTVF') {
                const w = n0;
                const rest = dv(await this._take(12));
                const h = rest.getUint32(0, true), stride = rest.getUint32(8, true);
                if (w < 2 || h < 2 || w > 4096 || h > 4096 || stride < w * 3 || stride > w * 3 + 16) throw new Error('bad frame');
                // the frame stays a GLib.Bytes (never copied into JS): it goes
                // to the screen as it is
                const bytes = await this._take(stride * h);
                if (this.dead) return;
                if (++this.frames === 60) this.onFrame0?.();
                this.onFrame?.({ bytes, w, h, stride });
            } else {
                throw new Error('player sent garbage');
            }
        }
    }

    _die(why) {
        if (this.dead) return;
        this.dead = true;
        this._cancel.cancel();
        try { this._proc?.force_exit(); } catch (_e) {}
        this.onDead?.(why);
    }

    // The helper deletes its video file when it quits: ask it to (quit + its
    // stdin closing), and kill it only if it has not gone in a few seconds.
    stop() {
        if (this.dead) return;
        this.send('quit');
        try { this._in?.close(null); } catch (_e) {}
        this.onDead = null;
        this.onFrame = null;
        this.dead = true;
        this._cancel.cancel();
        const proc = this._proc;
        if (proc) {
            GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 3, () => {
                try { proc.force_exit(); } catch (_e) {}
                return GLib.SOURCE_REMOVE;
            });
        }
    }
}

// What the lookup found: the video's id, its length, whether it was found
// by search (the song's own upload has no picture), and whether it is a
// livestream (played at its live point, never seeked).
class VideoInfo {
    static from(d) {
        if (!d || typeof d !== 'object' || d.kind === 'none') return null;
        const v = new VideoInfo();
        v.kind = String(d.kind ?? 'video');
        v.length = Number(d.lengthSeconds) || 0;
        v.bySearch = !!d.bySearch;
        v.isLive = !!d.isLive;
        v.videoId = /^[A-Za-z0-9_-]{11}$/.test(d.videoId ?? '') ? d.videoId : '';
        return v.videoId ? v : null;
    }
}

class VideoView {
    constructor(feed, stage, mode) {
        this.feed = feed;
        this.mode = mode;
        this.alpha = 0;            // 0 = hidden, 1 = the video covers its stage
        this.image = new Clutter.Image();    // this view's own copy of the frame, at its size
        this._serial = -1;
        this._cw = 0; this._ch = 0;
        this._art = null;          // canvas: the song's cover, shown while its video is not there (yet)
        this._artSerial = 0;
        this._artDrawn = -1;
        this.actor = new Clutter.Actor({
            content: this.image, reactive: false, visible: false,
            x_expand: true, y_expand: true, x_align: Clutter.ActorAlign.FILL, y_align: Clutter.ActorAlign.FILL,
        });
        this.actor.set_content_scaling_filters(Clutter.ScalingFilter.TRILINEAR, Clutter.ScalingFilter.LINEAR);
        // stage = a BinLayout box: the video fills it, over the drawn area
        // (a St.DrawingArea does not allocate children: never put it inside one)
        this._stage = stage;
        this._split = null;        // canvas: {vw, fade} the video's width and its soft right edge
        this.glow = null;
        if (mode === 'canvas') {
            this.glow = new Clutter.Actor({
                content: this.image, reactive: false, visible: false,
                x_expand: true, y_expand: true, x_align: Clutter.ActorAlign.FILL, y_align: Clutter.ActorAlign.FILL,
            });
            try {
                this._gfx = new Clutter.ShaderEffect({ shader_type: Clutter.ShaderType.FRAGMENT_SHADER });
                this._gfx.set_shader_source(GLOW_SHADER);
                this._gfx.set_uniform_value('tex', 0);
                this.glow.add_effect(this._gfx);
            } catch (e) {
                console.warn('ytmusic: glow shader unavailable:', e.message);
                this._gfx = null;
                this.glow = null;
            }
            if (this.glow) stage.add_child(this.glow);
        }
        this._fx = null;
        try {
            this._fx = new Clutter.ShaderEffect({ shader_type: Clutter.ShaderType.FRAGMENT_SHADER });
            this._fx.set_shader_source(SHADER);
            this._fx.set_uniform_value('tex', 0);
            this.actor.add_effect(this._fx);
        } catch (e) {
            console.warn('ytmusic: video shader unavailable, showing it plain:', e.message);
            this._fx = null;
        }
        stage.add_child(this.actor);
    }

    // canvas: the cover to show while there is no video frame (null = none)
    setArt(pix) {
        if (pix === this._art) return;
        this._art = pix;
        this._artSerial++;
    }

    // canvas: the video takes the pill's left vw units (its own shape) and
    // the tail beside it glows with its colours. fade = soft right edge.
    // L = a glowing lead-in left of the video (fadeL = its soft left edge),
    // so the pill's left end melts like its right one.
    setSplit(vw, fade, W = 0, L = 0, fadeL = 0) {
        vw = Math.round(vw); fade = Math.round(fade); W = Math.round(W); L = Math.round(L); fadeL = Math.round(fadeL);
        const s0 = this._split;
        if (s0?.vw === vw && s0?.fade === fade && s0?.W === W && s0?.L === L && s0?.fadeL === fadeL) return;
        this._split = { vw, fade, W, L, fadeL };
        // pinned to the pill's left end: it fills the pill minus a right
        // margin (a fixed width + START was laid out centred by the BinLayout)
        this.actor.x_expand = true;
        this.actor.x_align = Clutter.ActorAlign.FILL;
        this.actor.width = -1;
        this.actor.margin_left = L;
        this.actor.margin_right = Math.max(0, W - L - vw);
        if (this.glow) this.glow.margin_left = 0;
        this._uKey = null;
    }

    // canvas: the bass, 0..1, and the song's colour (0..255) for the tail
    setMood(lift, tint) {
        this._lift = lift;
        this._tint = tint;
    }

    // canvas: true = the right tail is a blurred reflection of the video,
    // false = the soft ambient colours (default)
    setReflection(on) {
        this._refl = !!on;
    }

    // the cover is on show instead of a video frame
    get showingArt() { return this._usingArt === true; }

    // Per animation tick. want = show it now. o (canvas): {scrim 0..1,
    // prog 0..1 or -1, progColor [r,g,b] 0..255, progH units}.
    update(dt, want, o = null) {
        const art = this.mode === 'canvas' && !this.feed.hasFrame && this._art;
        // never fade in on an empty (or last song's, already cleared) picture
        if (!this.feed.hasFrame && !art) want = false;
        const target = want ? 1 : 0;
        this.alpha += (target - this.alpha) * Math.min(1, dt * 6);
        if (Math.abs(target - this.alpha) < 0.01) this.alpha = target;
        const show = this.alpha > 0.001;
        if (this.actor.visible !== show) this.actor.visible = show;
        if (this.glow && this.glow.visible !== show) this.glow.visible = show;
        if (!show) return;
        // the stage's last real allocation (its width/height getters read 0 mid-relayout)
        const box = this._stage.get_allocation_box();
        const W = Math.round(box.get_width()), h = Math.round(box.get_height());
        const w = this._split ? Math.min(W - (this._split.L ?? 0), this._split.vw) : W;
        if (w < 2 || h < 2) {
            if (this.actor.visible) this.actor.visible = false;     // nothing to paint into yet
            if (this.glow) this.glow.visible = false;
            return;
        }
        if (this.glow && this._gfx) this._glowUniforms(W, h);
        const sf = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
        // capped at 1280x720 (the player's limit), keeping the shape (a big
        // floating window was cut to another shape and stretched back)
        const cap = Math.min(1, 1280 / (w * sf), 720 / (h * sf));
        const tw = Math.max(2, Math.round(w * sf * cap));
        const th = Math.max(2, Math.round(h * sf * cap));
        this._tw = tw; this._th = th;
        if (art) {
            this._usingArt = true;
            const key = `${this._artSerial}|${tw}x${th}`;
            if (key !== this._artKey) { this._artKey = key; this._renderArt(tw, th); }
        } else {
            if (this._usingArt) { this._usingArt = false; this._artKey = null; this._serial = -1; }
            this.feed.need(this, tw, th);
            const raw = this.feed._raw;
            if (raw && raw.w === tw && raw.h === th) {
                // the stream made this frame for this view (normally pushRaw has
                // already put it up the moment it arrived)
                this._cw = w; this._ch = h;
                this.pushRaw(raw, this.feed.serial);
            } else if (this.feed.serial !== this._serial || w !== this._cw || h !== this._ch) {
                this._render(w, h);
            }
        }
        if (!this._fx) {
            this.actor.opacity = Math.round(255 * this.alpha);
            return;
        }
        const scrim = o?.scrim ?? 0;
        const progH = o?.progH ?? 0;
        // whole device pixels of progress: the shader only gets new numbers when
        // something it draws changes (a new frame redraws it by itself)
        const prog = o && o.prog >= 0 ? Math.round(o.prog * w * sf) / Math.max(1, w * sf) : -1;
        const pc = o?.progColor ?? [255, 255, 255];
        const vib = o?.vib ?? 0.22, con = o?.con ?? 0.12, blurB = o?.blurB ?? 0;
        const uKey = `${w}x${h}|${this.alpha.toFixed(3)}|${scrim.toFixed(2)}|${prog.toFixed(4)}|${progH}|${pc}|${vib}|${con}|${blurB}|${this._split?.fade}|${this._split?.L}|${this._split?.fadeL}|${this._split?.W}`;
        if (uKey === this._uKey) return;
        this._uKey = uKey;
        let r = [0, 0, 0, 0], fadeR = 0, fadeT = 0, fadeL = 0;
        if (this.mode === 'canvas') {
            // the pill's left end: its rounded outline there, and the right
            // edge melting into the glowing tail
            const R = cornerExt(pillRadius(h), h);
            const lead = (this._split?.L ?? 0) > 0;
            // no tail beside the video (youtube.com): round all its corners
            const tail = this._split && this._split.W > this._split.L + this._split.vw + 0.5;
            r = !this._split || !tail ? [lead ? 0 : R, R, R, lead ? 0 : R] : (lead ? [0, 0, 0, 0] : [R, 0, 0, R]);
            fadeR = this._split?.fade ?? 0;
            fadeL = lead ? this._split.fadeL : 0;
        } else if (this.mode === 'card') {
            const c = cornerExt(14, h, w);
            r = [0, 0, c, c];
            fadeT = Math.min(h * 0.2, 34);
        } else {
            const R = cornerExt(Math.min(16, h * 0.1), h, w);
            r = [R, R, R, R];
        }
        const u = (k, v) => this._fx.set_uniform_value(k, f(v));
        u('w', w); u('h', h);
        u('rTL', r[0]); u('rTR', r[1]); u('rBR', r[2]); u('rBL', r[3]);
        u('fadeR', fadeR); u('fadeT', fadeT); u('fadeL', fadeL);
        u('alpha', this.alpha);
        u('scrim', scrim);
        u('prog', prog);
        u('progH', progH);
        u('pr', pc[0] / 255); u('pg', pc[1] / 255); u('pb', pc[2] / 255);
        u('vib', vib); u('con', con); u('blurB', blurB);
        u('pad', this.mode === 'plain' || this.mode === 'canvas' ? 1 : 0);
        this._fx.queue_repaint();
    }

    _glowUniforms(W, h) {
        const gw = Math.max(2, W);
        const lift = Math.round((this._lift ?? 0) * 40) / 40;
        const t = this._tint ?? [20, 20, 30];
        const vw = this._split?.vw ?? W, L = this._split?.L ?? 0;
        const fR = Math.min(this._split?.fade ?? 0, vw * 0.5);
        const amb = this._ambientColours();
        const key = `${gw}x${h}|${this.alpha.toFixed(3)}|${lift}|${t}|${L}|${vw}|${fR}|${this._split?.fadeL}|${amb.key}|${this._refl ? 1 : 0}`;
        if (key === this._gKey) return;
        this._gKey = key;
        const u = (k, v) => this._gfx.set_uniform_value(k, f(v));
        u('w', gw); u('h', h);
        u('R', cornerExt(pillRadius(h), h, gw));
        u('L', L);
        u('vw', vw);
        u('fR', fR);
        u('fL', L > 0 ? (this._split?.fadeL ?? 0) : 0);
        u('refl', this._refl ? 1 : 0);
        u('pad', 1);
        u('alpha', this.alpha);
        u('lift', lift);
        u('tr', t[0] / 255); u('tg', t[1] / 255); u('tb', t[2] / 255);
        for (let i = 0; i < 18; i++) u(`a${i}`, Math.round(amb.c[i] * 255) / 255);
        this._gfx.queue_repaint();
    }

    // The video's light, not its picture: the right and left ~third of the
    // frame shrunk to 1x3 (box-averaged), checked ~6 times a second and eased
    // in slowly, so the tail glows in the scene's colours and never mirrors
    // what moves at the edge.
    _ambientColours() {
        if (!this._amb) this._amb = { c: new Float32Array(18).fill(0.08), tgt: null, at: 0, t: 0, key: '' };
        const a = this._amb;
        const now = GLib.get_monotonic_time();
        if (now - a.at > 160000) {
            a.at = now;
            const pix = this.feed.hasFrame ? this.feed.pixbuf : this._art;
            if (pix) {
                try {
                    const W = pix.get_width(), H = pix.get_height();
                    const sw = Math.max(1, Math.round(W * 0.34)), y0 = Math.round(H * 0.03), sh = Math.max(3, H - 2 * y0);
                    const tgt = new Float32Array(18);
                    [[W - Math.round(W * 0.02) - sw, 0], [Math.round(W * 0.02), 9]].forEach(([x0, o]) => {
                        const t = pix.new_subpixbuf(Math.max(0, x0), y0, Math.min(sw, W), Math.min(sh, H))
                            .scale_simple(1, 3, GdkPixbuf.InterpType.BILINEAR);
                        const d = t.get_pixels(), rs = t.get_rowstride();
                        for (let r = 0; r < 3; r++)
                            for (let k = 0; k < 3; k++) tgt[o + r * 3 + k] = d[r * rs + k] / 255;
                    });
                    // the three rows lean on each other: one soft field, not stripes
                    for (const o of [0, 9])
                        for (let k = 0; k < 3; k++) {
                            const t0 = tgt[o + k], t1 = tgt[o + 3 + k], t2 = tgt[o + 6 + k];
                            tgt[o + k] = 0.7 * t0 + 0.3 * t1;
                            tgt[o + 3 + k] = 0.2 * t0 + 0.6 * t1 + 0.2 * t2;
                            tgt[o + 6 + k] = 0.3 * t1 + 0.7 * t2;
                        }
                    if (!a.tgt) a.c.set(tgt);       // first frame: start from its colours
                    a.tgt = tgt;
                } catch (_e) {}
            }
        }
        if (a.tgt) {
            const dt = a.t ? Math.min(0.2, (now - a.t) / 1e6) : 0;
            const k = 1 - Math.exp(-dt * 2.2);      // ~0.45 s to settle: calm, never flickers
            for (let i = 0; i < 18; i++) a.c[i] += (a.tgt[i] - a.c[i]) * k;
        }
        a.t = now;
        a.key = Array.from(a.c, v => Math.round(v * 255)).join(',');
        return a;
    }

    // A stream frame made at exactly this view's size: up on screen as it is
    // (no copy, no scaling). Other sizes wait for update() to scale them.
    pushRaw(raw, serial) {
        if (serial === this._serial || !this.actor.visible || this._usingArt) return;
        if (raw.w !== this._tw || raw.h !== this._th) return;
        this._serial = serial;
        try {
            this.image.set_bytes(raw.bytes, Cogl.PixelFormat.RGB_888, raw.w, raw.h, raw.stride);
        } catch (e) {
            if (!this._err) console.warn('ytmusic: video frame failed:', e.message);
            this._err = true;
        }
    }

    // Any other frame: the stage's shape cut from its middle (letterbox bars
    // left out, nothing squashed), scaled to the stage's real pixels. The cut
    // only depends on the frame's size, its (locked) bars and the stage's
    // shape, so the picture never wanders.
    _render(sw, sh) {
        const pix = this.feed.pixbuf;
        this._serial = this.feed.serial;
        this._cw = sw; this._ch = sh;
        if (!pix) { this._serial = -1; return; }
        try {
            const [x0, y0, x1, y1] = this.feed.trim;
            const bw = Math.max(1, x1 - x0), bh = Math.max(1, y1 - y0);
            const A = sw / sh;
            let cw = bw, ch = bw / A;
            if (ch > bh) { ch = bh; cw = bh * A; }
            const cx = x0 + (bw - cw) / 2, cy = y0 + (bh - ch) / 2;
            const sf = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
            const cap = Math.min(1, 1280 / (sw * sf), 720 / (sh * sf));
            const tw = Math.max(2, Math.round(sw * sf * cap));
            const th = Math.max(2, Math.round(sh * sf * cap));
            const alpha = pix.get_has_alpha();
            if (!this._dst || this._dst.get_width() !== tw || this._dst.get_height() !== th || this._dst.get_has_alpha() !== alpha)
                this._dst = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, alpha, 8, tw, th);
            const sx = tw / cw, sy = th / ch;
            pix.scale(this._dst, 0, 0, tw, th, -cx * sx, -cy * sy, sx, sy, GdkPixbuf.InterpType.BILINEAR);
            this.image.set_bytes(this._dst.read_pixel_bytes(),
                alpha ? Cogl.PixelFormat.RGBA_8888 : Cogl.PixelFormat.RGB_888,
                tw, th, this._dst.get_rowstride());
        } catch (e) {
            if (!this._err) console.warn('ytmusic: video crop failed:', e.message);
            this._err = true;
        }
    }

    // The cover in the video's place, the way a music app shows a song with
    // no video: the square cover sharp in the middle, on a soft, darker
    // blur of itself that fills the rest.
    _renderArt(tw, th) {
        try {
            const art = this._art;
            const aw = art.get_width(), ah = art.get_height();
            const dst = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, false, 8, tw, th);
            // blur: shrink a lot, then stretch back up (bilinear twice)
            const tiny = art.scale_simple(6, Math.max(2, Math.round(6 * th / tw)), GdkPixbuf.InterpType.BILINEAR)
                .scale_simple(Math.max(2, Math.round(tw / 8)), Math.max(2, Math.round(th / 8)), GdkPixbuf.InterpType.BILINEAR);
            tiny.scale(dst, 0, 0, tw, th, 0, 0, tw / tiny.get_width(), th / tiny.get_height(), GdkPixbuf.InterpType.BILINEAR);
            // darker, so the sharp cover stands out
            const shade = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, false, 8, tw, th);
            shade.fill(0x000000ff);
            shade.composite(dst, 0, 0, tw, th, 0, 0, 1, 1, GdkPixbuf.InterpType.NEAREST, 95);
            // the cover itself, as tall as the stage
            const side = th;
            const s = side / Math.min(aw, ah);
            const ox = Math.round((tw - side) / 2);
            art.composite(dst, Math.max(0, ox), 0, Math.min(side, tw), th,
                ox - (aw * s - side) / 2, -(ah * s - side) / 2, s, s, GdkPixbuf.InterpType.BILINEAR, 255);
            this._artPix = dst;
            this.image.set_bytes(dst.read_pixel_bytes(), Cogl.PixelFormat.RGB_888, tw, th, dst.get_rowstride());
        } catch (e) {
            if (!this._artErr) console.warn('ytmusic: cover in the video place failed:', e.message);
            this._artErr = true;
        }
    }

    // the drawn story underneath can be skipped while the video fully covers it
    get covering() { return this.alpha >= 1; }

    destroy() {
        this.glow?.destroy();
        this.actor.destroy();
    }
}
