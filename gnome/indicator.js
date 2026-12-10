'use strict';

// The pill in the top bar: normal music pill, the song's video with its
// glow/reflection tail, visualiser, buttons, and the dropdown card.

import Cairo from 'cairo';
import St from 'gi://St';
import GObject from 'gi://GObject';
import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GdkPixbuf from 'gi://GdkPixbuf';
import Cogl from 'gi://Cogl';
import Pango from 'gi://Pango';
import Graphene from 'gi://Graphene';
import Soup from 'gi://Soup?version=3.0';

import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

import { pillRadius, squirclePath, cornerExt, CORNER_N } from './shape.js';
import { BeatBridge, Bands } from './bridge.js';
import { VideoFeed, songKey } from './video.js';

// An app's icon standing in for a cover (Chrome names its own logo when the
// page has no artwork): see-through corners, which no real cover has.
function isAppLogo(pix) {
    try {
        if (!pix.get_has_alpha()) return false;
        const W = pix.get_width(), H = pix.get_height();
        const d = pix.get_pixels(), rs = pix.get_rowstride(), n = pix.get_n_channels();
        let clear = 0;
        for (const [x, y] of [[0, 0], [W - 1, 0], [0, H - 1], [W - 1, H - 1]])
            if (d[y * rs + x * n + 3] < 16) clear++;
        return clear >= 3;
    } catch (_e) {
        return false;
    }
}
import { PillAmbient } from './strip.js';
import { addTip } from './tip.js';
import { Beat, STRENGTH, TabKick } from './beat.js';
import { SoundTap } from './sound.js';
import { FloatPlayer } from './float.js';
import { FrostEdge, WaterDrops } from './glass.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as Slider from 'resource:///org/gnome/shell/ui/slider.js';

Gio._promisify(Gio.File.prototype, 'load_contents_async', 'load_contents_finish');

const POLL_MS = 1000;                // player state re-read
const BAR_TICK_MS = 110;
const FRAME_MS = 33;                 // ~30 fps while the pill is moving
const PANEL_ART = 24;
const CARD_ART = 96;
const CARD_BARS = 32;
const DEFAULT_ACCENT = [255, 48, 64]; // YouTube-ish red

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const clamp01 = v => Math.min(1, Math.max(0, v));

// "Some very long ti…" when longer than n characters
function shorten(text, n) {
    if (!text) return '';
    return text.length <= n ? text : `${text.slice(0, n - 1)}…`;
}

// 0:00 style time from seconds
function clock(sec) {
    const t = Number.isFinite(sec) && sec > 0 ? Math.floor(sec) : 0;
    return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
}

const rgb = (c, a = 1) => `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${a})`;
const mix = (c, d, t) => c.map((v, i) => Math.round(v + (d[i] - v) * t));

// Hue helpers for the colourful look: hue in degrees, s/l in 0..1.
function hueOf(c) {
    const [r, g, b] = c.map(v => v / 255);
    const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
    if (d === 0) return 0;
    let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return (h * 60 + 360) % 360;
}
function hsl(h, s, l) {
    h = ((h % 360) + 360) % 360;
    const k = n => (n + h / 30) % 12;
    const a = s * Math.min(l, 1 - l);
    const f = n => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
    return [f(0), f(8), f(4)].map(v => Math.round(v * 255));
}

const DEFAULT_PALETTE = [DEFAULT_ACCENT, [255, 120, 60], [190, 40, 120]];
// black & white covers get soft silver-blue instead of a random red
const NEUTRAL_PALETTE = [[196, 204, 224], [140, 152, 190], [96, 104, 140]];

// RGB -> [h, s, l] (h in degrees, s/l 0..1)
function toHsl(c) {
    const [r, g, b] = c.map(v => v / 255);
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    const l = (max + min) / 2, d = max - min;
    const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
    return [hueOf(c), s, l];
}

// Keep the art's real hue, just make sure it reads well on the dark top bar.
function liven(c) {
    const [h, s, l] = toHsl(c);
    return hsl(h, Math.max(0.45, Math.min(0.9, s)), Math.max(0.52, Math.min(0.68, l)));
}

// The album art's main colours: pixels grouped by hue, weighted by how vivid
// they are; the three strongest, clearly different hues (most dominant first).
function paletteFromPixbuf(pixbuf) {
    try {
        const N = 24, BINS = 24;
        const small = pixbuf.scale_simple(N, N, GdkPixbuf.InterpType.BILINEAR);
        const px = small.get_pixels();
        const n = small.get_n_channels();
        const stride = small.get_rowstride();
        const bins = Array.from({ length: BINS }, () => ({ w: 0, r: 0, g: 0, b: 0 }));
        let total = 0;
        for (let y = 0; y < N; y++) {
            for (let x = 0; x < N; x++) {
                const o = y * stride + x * n;
                const c = [px[o], px[o + 1], px[o + 2]];
                const max = Math.max(...c), min = Math.min(...c);
                if (max < 35) continue;                       // near black
                const sat = (max - min) / max;
                if (sat < 0.18) continue;                     // greys / whites
                const w = Math.pow(sat, 1.5) * (0.35 + max / 255);
                const bin = bins[Math.floor(hueOf(c) / (360 / BINS)) % BINS];
                bin.w += w; bin.r += c[0] * w; bin.g += c[1] * w; bin.b += c[2] * w;
                total += w;
            }
        }
        if (total < 4) return NEUTRAL_PALETTE;               // black & white cover
        const cands = bins.filter(b => b.w > 0)
            .map(b => ({ w: b.w, c: [b.r / b.w, b.g / b.w, b.b / b.w].map(Math.round) }))
            .sort((a, b) => b.w - a.w);
        const picked = [];
        for (const k of cands) {
            const h = hueOf(k.c);
            if (picked.every(p => {
                const d = Math.abs(hueOf(p) - h);
                return Math.min(d, 360 - d) >= 28;
            })) picked.push(k.c);
            if (picked.length === 3) break;
        }
        // one-colour art: shades of that colour
        const main = liven(picked[0]);
        const [h0] = toHsl(main);
        const out = [main,
            picked[1] ? liven(picked[1]) : hsl(h0 + 18, 0.9, 0.68),
            picked[2] ? liven(picked[2]) : hsl(h0 - 18, 0.85, 0.5)];
        return out;
    } catch (_e) {
        return DEFAULT_PALETTE;
    }
}

// Blend two colours around the colour wheel (the short way), so red -> green
// passes through orange/yellow instead of muddy brown.
function blendHue(a, b, t) {
    const [h1, s1, l1] = toHsl(a), [h2, s2, l2] = toHsl(b);
    let dh = h2 - h1;
    if (dh > 180) dh -= 360;
    if (dh < -180) dh += 360;
    return hsl(h1 + dh * t, s1 + (s2 - s1) * t, l1 + (l2 - l1) * t);
}

// colour of item i of n spread across the palette (main -> 2nd -> 3rd)
function paletteAt(pal, i, n) {
    const t = n <= 1 ? 0 : i / (n - 1);
    return t < 0.5 ? blendHue(pal[0], pal[1], t * 2) : blendHue(pal[1], pal[2], (t - 0.5) * 2);
}

function clearCr(cr) {
    cr.save();
    cr.setOperator(0);      // CLEAR
    cr.paint();
    cr.restore();
}

function imageActorFromPixbuf(pixbuf, size) {
    const scaled = pixbuf.scale_simple(size, size, GdkPixbuf.InterpType.BILINEAR);
    const image = new Clutter.Image();
    image.set_bytes(
        scaled.get_pixels(),
        scaled.get_has_alpha() ? Cogl.PixelFormat.RGBA_8888 : Cogl.PixelFormat.RGB_888,
        scaled.get_width(),
        scaled.get_height(),
        scaled.get_rowstride()
    );
    return new Clutter.Actor({ width: size, height: size, content: image });
}

// A reactive button that fires on *press* and swallows the event, so it works
// inside a PanelMenu.Button (which otherwise opens its menu on press and
// steals the release from a normal St.Button).
function makePressButton(iconName, styleClass, iconSize, onPress) {
    const btn = new St.Bin({
        style_class: styleClass,
        reactive: true,
        track_hover: true,
        can_focus: false,
        y_align: Clutter.ActorAlign.CENTER,
        child: new St.Icon({ icon_name: iconName, icon_size: iconSize }),
    });
    btn.connect('button-press-event', (_a, event) => {
        if (event.get_button() === 1) onPress();
        return Clutter.EVENT_STOP;
    });
    btn.connect('button-release-event', () => Clutter.EVENT_STOP);
    btn.connect('touch-event', (_a, event) => {
        if (event.type() === Clutter.EventType.TOUCH_BEGIN) onPress();
        return Clutter.EVENT_STOP;
    });
    return btn;
}

// ---------------------------------------------------------------------------
// Marquee: a title that rolls when it does not fit (like a music app's mini
// player): it rests a moment at the start, glides left at an even pace, and
// comes round again with no jump (a second copy follows the first). Its edges
// fade out instead of cutting the letters off.
// ---------------------------------------------------------------------------

const MARQUEE_GAP = 36;           // px between the end of the title and its next copy
const MARQUEE_SPEED = 30;         // px per second
const MARQUEE_REST_MS = 2400;     // still at the start before each roll

const FADE_SHADER = `
uniform sampler2D tex;
uniform float w;
uniform float fl;
uniform float fr;
void main() {
    vec2 uv = cogl_tex_coord_in[0].st;
    vec4 c = texture2D(tex, uv);
    float x = uv.x * w;
    float m = 1.0;
    if (fl > 0.0) m *= smoothstep(0.0, fl, x);
    if (fr > 0.0) m *= smoothstep(w, w - fr, x);
    cogl_color_out = c * m * cogl_color_in.a;   // the parent's fade (a shader drops it otherwise)
}
`;

// A colour made lively for the visualiser: full of colour, mid-bright.
function vivid(c, light = 0.62) {
    let [r, g, b] = (c ?? [200, 200, 220]).map(v => v / 255);
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    let hh = 0;
    if (d > 1e-4) {
        if (mx === r) hh = ((g - b) / d) % 6;
        else if (mx === g) hh = (b - r) / d + 2;
        else hh = (r - g) / d + 4;
        hh /= 6; if (hh < 0) hh += 1;
    }
    const grey = d < 0.06;                    // black & white art: stay silver
    const S = grey ? 0.05 : Math.max(0.72, d / (1 - Math.abs(mx + mn - 1) || 1));
    const L = grey ? 0.8 : light;
    const q = L < 0.5 ? L * (1 + S) : L + S - L * S, p = 2 * L - q;
    const f = t => {
        t = (t + 1) % 1;
        if (t < 1 / 6) return p + (q - p) * 6 * t;
        if (t < 1 / 2) return q;
        if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
        return p;
    };
    return [f(hh + 1 / 3), f(hh), f(hh - 1 / 3)].map(v => Math.round(Math.min(1, v) * 255));
}

const Marquee = GObject.registerClass(
class Marquee extends St.Widget {
    _init(styleClass) {
        super._init({ clip_to_allocation: true, x_expand: true, y_expand: false, y_align: Clutter.ActorAlign.CENTER, reactive: false });
        this._strip = new St.BoxLayout({ style: `spacing: ${MARQUEE_GAP}px;` });
        this._a = new St.Label({ style_class: styleClass });
        this._b = new St.Label({ style_class: styleClass, visible: false });
        for (const l of [this._a, this._b]) {
            l.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
            l.clutter_text.line_wrap = false;
        }
        this._strip.add_child(this._a);
        this._strip.add_child(this._b);
        this.add_child(this._strip);
        // the left edge fades only while the title moves: at rest its first
        // letter is clear (the fade grows as it sets off, and shrinks as
        // the next copy comes in to rest)
        this._strip.connect('notify::translation-x', () => {
            if (!this._fx?.enabled || !this._dist) return;
            const tx = -this._strip.translation_x;
            const fl = Math.max(0, Math.min(this._fl ?? 0, tx, this._dist - tx));
            this._fx.set_uniform_value('fl', Number.isInteger(fl) ? fl + 1e-4 : fl);
            this._fx.queue_repaint();
        });
        this._markup = '';
        this._run = 0;
        this._fx = null;
        try {
            this._fx = new Clutter.ShaderEffect({ shader_type: Clutter.ShaderType.FRAGMENT_SHADER });
            this._fx.set_shader_source(FADE_SHADER);
            this._fx.set_uniform_value('tex', 0);
            this._fx.enabled = false;
            this.add_effect(this._fx);
        } catch (_e) { this._fx = null; }
        this.connect('notify::mapped', () => this._later());
    }

    setMarkup(markup) {
        if (markup === this._markup) return;
        this._markup = markup;
        this._a.clutter_text.set_markup(markup);
        this._b.clutter_text.set_markup(markup);
        this._stop();
        this._later();
    }

    // takes what is left over: never asks for the title's full width
    vfunc_get_preferred_width(_h) { return [0, 0]; }

    vfunc_get_preferred_height(w) { return this._a.get_preferred_height(-1); }

    vfunc_allocate(box) {
        this.set_allocation(box);
        const [, nat] = this._strip.get_preferred_width(-1);
        const [, nh] = this._strip.get_preferred_height(-1);
        const h = box.get_height();
        const y = Math.round((h - nh) / 2);
        const cb = new Clutter.ActorBox();
        cb.set_origin(0, y);
        cb.set_size(nat, nh);
        this._strip.allocate(cb);
        const W = Math.round(box.get_width());
        if (W !== this._W) { this._W = W; this._later(); }
    }

    _later() {
        if (this._idle) return;
        // (a timer, not an idle: with the video redrawing every frame an idle
        // callback may never get its turn)
        this._idle = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 80, () => {
            this._idle = 0;
            this._update();
            return GLib.SOURCE_REMOVE;
        });
    }

    _update() {
        const W = this._W ?? 0;
        const [, tw] = this._a.get_preferred_width(-1);
        const over = this.mapped && W > 8 && tw > W + 1;
        this._b.visible = over;
        if (this._fx) {
            this._fx.enabled = over;
            if (over) {
                const f = x => (Number.isInteger(x) ? x + 1e-4 : x);
                this._fx.set_uniform_value('w', f(W));
                this._fl = Math.min(14, W * 0.1);
                this._fx.set_uniform_value('fl', f(0));
                this._fx.set_uniform_value('fr', f(Math.min(22, W * 0.16)));
            }
        }
        if (!over) { this._stop(); return; }
        const key = `${W}|${tw}|${this._markup}`;
        if (this._run && key === this._key) return;
        this._stop();
        this._key = key;
        this._gen = (this._gen ?? 0) + 1;
        const run = this._run = this._gen;
        const dist = Math.round(tw + MARQUEE_GAP);
        this._dist = dist;
        const go = () => {
            if (run !== this._run) return;
            this._strip.translation_x = 0;
            this._strip.ease({
                translation_x: -dist, delay: MARQUEE_REST_MS, duration: Math.round(dist / MARQUEE_SPEED * 1000),
                mode: Clutter.AnimationMode.LINEAR, onComplete: go,
            });
        };
        go();
    }

    _stop() {
        this._run = 0;
        this._key = null;
        this._strip.remove_all_transitions();
        this._strip.translation_x = 0;
    }

    destroy() {
        if (this._idle) GLib.source_remove(this._idle);
        this._idle = 0;
        this._run = 0;
        super.destroy();
    }
});

// ---------------------------------------------------------------------------
// Equalizer: animated music bars
// ---------------------------------------------------------------------------

const Equalizer = GObject.registerClass(
class Equalizer extends St.BoxLayout {
    _init(count, barHeight, styleClass) {
        super._init({ style_class: styleClass, y_align: Clutter.ActorAlign.CENTER });
        this._barHeight = barHeight;
        this._kick = 0;
        this._bars = [];
        this._levels = [];
        this._phase = Math.random() * 10;
        for (let i = 0; i < count; i++) {
            const bar = new St.Widget({
                style_class: 'ytmusic-eq-bar',
                height: barHeight,
                y_align: Clutter.ActorAlign.END,
                pivot_point: new Graphene.Point({ x: 0.5, y: 1.0 }),
                scale_y: 0.15,
            });
            this.add_child(bar);
            this._bars.push(bar);
            this._levels.push(0.15);
        }
    }

    // Bars take the song's colours, spread across the bars.
    setPalette(pal) {
        const n = this._bars.length;
        this._bars.forEach((b, i) => {
            const c = paletteAt(pal, i, n);
            b.set_style(`background-gradient-direction: vertical;` +
                `background-gradient-start: ${rgb(mix(c, [255, 255, 255], 0.35))};` +
                `background-gradient-end: ${rgb(c)};`);
        });
    }

    // Real levels from the song (0..1 per band), spread over the bars.
    // Like the big visualiser: each band is shown between its own recent
    // loudest and quietest level (else a loud song pinned every bar to the
    // top and they barely moved), quick to rise, a bit slower to fall.
    setLevels(bands, dt = 1 / 60) {
        const n = this._bars.length, m = bands.length;
        if (!this._hi || this._hi.length !== m) { this._hi = new Array(m).fill(0.3); this._lo = new Array(m).fill(0); }
        const b = [];
        for (let j = 0; j < m; j++) {
            const x = bands[j] ?? 0;
            this._hi[j] = x > this._hi[j] ? this._hi[j] + (x - this._hi[j]) * Math.min(1, dt * 12)
                : this._hi[j] - (this._hi[j] - x) * Math.min(1, dt * 0.25);
            this._lo[j] = x < this._lo[j] ? this._lo[j] + (x - this._lo[j]) * Math.min(1, dt * 8)
                : this._lo[j] + (x - this._lo[j]) * Math.min(1, dt * 0.3);
            const span = Math.max(0.12, this._hi[j] - this._lo[j]);
            b.push(Math.max(0, Math.min(1, (x - this._lo[j]) / (span * 1.12))));
        }
        this._phase += dt * 5;
        for (let i = 0; i < n; i++) {
            const pos = n <= 1 ? 0 : Math.pow(i / (n - 1), 0.85) * (m - 1);
            const k = Math.floor(pos), f = pos - k;
            let v = b[k] * (1 - f) + (b[Math.min(m - 1, k + 1)] ?? 0) * f;
            v *= 0.85 + 0.15 * Math.sin(i * 2.3 + this._phase * (1 + (i % 3) * 0.3));
            // every bass hit kicks the bars, the low ones most
            v += this._kick * (1.2 - 0.6 * i / Math.max(1, n - 1));
            const target = Math.max(0.08, Math.min(1, 0.08 + v * 0.92));
            const cur = this._levels[i];
            const lvl = cur + (target - cur) * Math.min(1, dt * (target > cur ? 32 : 9));
            this._levels[i] = lvl;
            this._bars[i].scale_y = lvl;
        }
    }

    // a beat: every bar jumps
    beat(strength = 1) { this._kick = Math.max(this._kick, 0.4 * strength); }

    // the pill got taller: so do the bars
    setBarHeight(h) {
        h = Math.round(h);
        if (h === this._barHeight) return;
        this._barHeight = h;
        for (const b of this._bars) b.height = h;
    }

    decay(dt) { this._kick *= Math.exp(-dt * 9); }

    tick(playing) {
        this._phase += 0.35;
        const n = this._bars.length;
        for (let i = 0; i < n; i++) {
            let target;
            if (playing) {
                // A mix of slow "bass" waves, per-bar wobble and random kicks.
                const x = i / Math.max(1, n - 1);
                const bassBias = 1.0 - 0.45 * x;
                const wave = 0.5 + 0.5 * Math.sin(this._phase * (1.1 + i * 0.37) + i * 1.7);
                const wave2 = 0.5 + 0.5 * Math.sin(this._phase * 0.6 + i * 0.9);
                const kick = Math.random() < 0.18 ? Math.random() * 0.5 : 0;
                target = 0.12 + bassBias * (0.45 * wave + 0.3 * wave2) + kick;
                target = Math.min(1, target);
                // smooth
                target = this._levels[i] * 0.35 + target * 0.65;
            } else {
                target = 0.12;
            }
            this._levels[i] = target;
            this._bars[i].ease({
                scale_y: target,
                duration: BAR_TICK_MS,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
    }
});

// ---------------------------------------------------------------------------
// ArtBox: album art holder
// ---------------------------------------------------------------------------

const ArtBox = GObject.registerClass(
class ArtBox extends St.Bin {
    _init(size, styleClass) {
        super._init({
            width: size,
            height: size,
            style_class: styleClass,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._size = size;
        this.setPixbuf(null);
    }

    setPixbuf(pixbuf) {
        if (!pixbuf) {
            this.child = new St.Icon({
                icon_name: 'audio-x-generic-symbolic',
                icon_size: Math.round(this._size / 2),
                style_class: 'ytmusic-art-placeholder',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            return;
        }
        // the poster, and over it a pane that only shows under the glass
        // setting (stylesheet: .ytmusic-glass .ytmusic-art-glass)
        const box = new St.Widget({ layout_manager: new Clutter.BinLayout(), width: this._size, height: this._size });
        box.add_child(imageActorFromPixbuf(pixbuf, this._size));
        box.add_child(new St.Widget({ style_class: 'ytmusic-art-glass', x_expand: true, y_expand: true }));
        this.child = box;
    }
});

// ---------------------------------------------------------------------------
// Progress line under the normal pill (optionally click-to-seek)
// ---------------------------------------------------------------------------

const ProgressBar = GObject.registerClass(
class ProgressBar extends St.Widget {
    _init(styleClass, seekable) {
        super._init({
            style_class: styleClass, reactive: seekable, track_hover: seekable,
            x_expand: true, y_align: Clutter.ActorAlign.CENTER,
        });
        this.onSeek = null;
        this._f = 0;
        this._bar = new St.Widget({ style_class: 'ytmusic-progress-fill' });
        this.add_child(this._bar);
        this.connect('notify::allocation', () => this._sizeBar());
        if (seekable) this.connect('button-press-event', (_w, ev) => this._clicked(ev));
    }

    _clicked(ev) {
        const [ok, x] = this.transform_stage_point(...ev.get_coords());
        if (ok && this.width > 0) this.onSeek?.(clamp01(x / this.width));
        return Clutter.EVENT_STOP;
    }

    setPalette([a, b]) {
        this._bar.set_style('background-gradient-direction: horizontal;' +
            `background-gradient-start: ${rgb(mix(a, [255, 255, 255], 0.2))};` +
            `background-gradient-end: ${rgb(b)};`);
    }

    setFraction(f) {
        this._f = clamp01(f || 0);
        this._sizeBar();
    }

    _sizeBar() {
        if (!this.has_allocation()) return;
        const box = this.get_allocation_box();
        const w = Math.round(box.get_width() * this._f), h = Math.round(box.get_height());
        if (this._bar.width !== w || this._bar.height !== h) this._bar.set_size(w, h);
    }
});

// ---------------------------------------------------------------------------
// NowPlayingCard: the top of the dropdown (art, song, visualiser, seek,
// buttons, volume)
// ---------------------------------------------------------------------------

function cardLabel(styleClass, text = '') {
    const l = new St.Label({ style_class: styleClass, text, x_expand: true });
    l.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    return l;
}

function cardButton(icon, styleClass, size, onClick) {
    const b = new St.Button({ style_class: styleClass, can_focus: true, child: new St.Icon({ icon_name: icon, icon_size: size }) });
    b.connect('clicked', () => onClick());
    return b;
}

function volumeIcon(v) {
    if (v <= 0) return 'audio-volume-muted-symbolic';
    return `audio-volume-${v < 0.4 ? 'low' : v < 0.7 ? 'medium' : 'high'}-symbolic`;
}

const NowPlayingCard = GObject.registerClass(
class NowPlayingCard extends PopupMenu.PopupBaseMenuItem {
    _init() {
        super._init({ reactive: false, can_focus: false, style_class: 'ytmusic-card-item' });
        // set by the pill
        this.onPlayPause = this.onNext = this.onPrevious = this.onVolume = this.onSeek = null;
        this._lengthUs = 0;
        this._dragging = false;
        this._quietVolume = false;

        this.box = new St.BoxLayout({ vertical: true, style_class: 'ytmusic-card', x_expand: true });
        this.add_child(this.box);

        // art + text
        this._art = new ArtBox(CARD_ART, 'ytmusic-card-art');
        this._status = cardLabel('ytmusic-card-status', 'NOW PLAYING');
        this._title = cardLabel('ytmusic-card-title');
        this._artist = cardLabel('ytmusic-card-artist');
        this._album = cardLabel('ytmusic-card-album');
        const text = new St.BoxLayout({ vertical: true, x_expand: true, style_class: 'ytmusic-card-info', y_align: Clutter.ActorAlign.CENTER });
        [this._status, this._title, this._artist, this._album].forEach(l => text.add_child(l));
        const head = new St.BoxLayout({ style_class: 'ytmusic-card-top', x_expand: true });
        head.add_child(this._art);
        head.add_child(text);

        this._eq = new Equalizer(CARD_BARS, 44, 'ytmusic-card-eq');
        this._eq.x_align = Clutter.ActorAlign.CENTER;

        // seek: drag anywhere, the song jumps on release
        this._seek = new Slider.Slider(0);
        this._seek.add_style_class_name('ytmusic-seek');
        this._seek.x_expand = true;
        this._seek.connect('drag-begin', () => { this._dragging = true; });
        this._seek.connect('drag-end', () => {
            this._dragging = false;
            if (this._lengthUs > 0) this.onSeek?.(this._seek.value * this._lengthUs);
        });
        this._seek.connect('notify::value', () => {
            if (this._dragging) this._elapsed.text = clock(this._seek.value * this._lengthUs / 1e6);
        });
        this._seek.connect('scroll-event', () => Clutter.EVENT_STOP);   // no seeking while scrolling the menu

        this._elapsed = new St.Label({ style_class: 'ytmusic-time-label', text: '0:00' });
        this._total = new St.Label({ style_class: 'ytmusic-time-label', text: '0:00' });
        const times = new St.BoxLayout({ style_class: 'ytmusic-time-row', x_expand: true });
        times.add_child(this._elapsed);
        times.add_child(new St.Widget({ x_expand: true }));
        times.add_child(this._total);

        this._play = cardButton('media-playback-start-symbolic', 'ytmusic-play-btn', 28, () => this.onPlayPause?.());
        const buttons = new St.BoxLayout({ style_class: 'ytmusic-controls', x_expand: true, x_align: Clutter.ActorAlign.CENTER });
        buttons.add_child(cardButton('media-skip-backward-symbolic', 'ytmusic-control-btn', 22, () => this.onPrevious?.()));
        buttons.add_child(this._play);
        buttons.add_child(cardButton('media-skip-forward-symbolic', 'ytmusic-control-btn', 22, () => this.onNext?.()));

        // volume: only for players that honour it (browsers don't)
        this._volIcon = new St.Icon({ icon_name: volumeIcon(1), icon_size: 16, style_class: 'ytmusic-volume-icon' });
        this._vol = new Slider.Slider(1);
        this._vol.x_expand = true;
        this._vol.connect('notify::value', () => {
            this._volIcon.icon_name = volumeIcon(this._vol.value);
            if (!this._quietVolume) this.onVolume?.(this._vol.value);
        });
        this._volRow = new St.BoxLayout({ style_class: 'ytmusic-volume-row', x_expand: true });
        this._volRow.add_child(this._volIcon);
        this._volRow.add_child(this._vol);

        for (const part of [head, this._eq, this._seek, times, buttons, this._volRow]) this.box.add_child(part);
        this.setPalette(DEFAULT_PALETTE);
    }

    get equalizer() { return this._eq; }

    setPalette(pal) {
        const c = pal[0];
        this.box.set_style('background-gradient-direction: vertical;' +
            `background-gradient-start: ${rgb(mix(c, [10, 10, 14], 0.78))};` +
            `background-gradient-end: ${rgb(mix(c, [6, 6, 8], 0.93))};`);
        this._eq.setPalette(pal);
        this._seek.set_style(`-barlevel-active-background-color: ${rgb(c)}; -barlevel-active-border-color: ${rgb(c)};`);
        this._play.set_style(`background-color: ${rgb(c)};`);
        this._status.set_style(`color: ${rgb(mix(c, [255, 255, 255], 0.4))};`);
    }

    setArt(pixbuf) { this._art.setPixbuf(pixbuf); }

    setVolume(level) {
        this._quietVolume = true;           // a player update, not the user
        this._vol.value = clamp01(level);
        this._quietVolume = false;
    }

    setVolumeEnabled(on) { this._volRow.visible = on; }

    update(meta, status, positionUs, volume) {
        const playing = status === 'Playing';
        this._play.child.icon_name = `media-playback-${playing ? 'pause' : 'start'}-symbolic`;
        this._lengthUs = meta?.length || 0;
        if (!meta) {
            this._status.text = 'NOTHING PLAYING';
            this._title.text = 'Open YouTube Music';
            this._artist.text = 'Play something to see it here';
            this._album.text = '';
        } else {
            this._status.text = playing ? 'NOW PLAYING' : 'PAUSED';
            this._title.text = meta.title || 'Unknown title';
            this._artist.text = meta.artist || '';
            this._album.text = meta.album || '';
        }
        this._album.visible = !!this._album.text;

        const len = this._lengthUs / 1e6, pos = (positionUs || 0) / 1e6;
        this._total.text = clock(len);
        if (!this._dragging) {               // never fight the user's drag
            this._elapsed.text = clock(len > 0 ? Math.min(pos, len) : pos);
            this._seek.value = len > 0 ? clamp01(pos / len) : 0;
        }
        if (volume !== undefined) this.setVolume(volume);
    }
});

// ---------------------------------------------------------------------------
// YTMusicIndicator: the panel button
// ---------------------------------------------------------------------------

// how much taller the bar (and the pill) grows while a song's video plays (logical px)
// (each step ~1.5x the last). huge = the biggest that fits before the
// clock: never less than HUGE_MIN (an Apple rectangular widget's
// proportions), at most HUGE_MAX (as big as youtube.com's biggest).
const BAR_GROW = { small: 40, medium: 64, large: 104, huge: 144 };
const HUGE_MIN = 144, HUGE_MAX = 260;
// the corner you drag to size the video pill yourself: its limits (logical px)
const GRIP_MIN = 24, GRIP_MAX = 400;
// youtube.com = watching while working: the bar grows more so the video is big
// enough to watch (logical px; 'same' = as tall as for music)
const YT_GROW = { same: 0, large: 150, bigger: 200, max: 260 };
// room above and below the grown pill for its ambient light (else the screen
// edge cuts the light off at the top); the bar grows by this much more so
// the pill keeps its size
const AMB_ROOM = 8;
const CANVAS_ASPECT = 16 / 9; // the pill while the video plays: always this shape
const VIDEO_STRETCH = 1.0;    // true 16:9: the whole picture, nothing cut at top or bottom
const POPUP_STAGE = [600, 250];   // the video, big, under the card when the pill is clicked

// Podcasts / talk: the pill stays the normal pill (no video, no waiting).
const PODCAST_RE = /\b(podcast|episode|ep\.?\s*\d+|#\d+|interview|talk\s*show|audiobook|chapter\s+\d+|in conversation)\b/i;
function isPodcast(meta) {
    if (!meta) return false;
    if ((meta.length ?? 0) > 20 * 60 * 1e6) return true;            // longer than 20 minutes
    return PODCAST_RE.test(`${meta.title ?? ''} ${meta.album ?? ''} ${meta.artist ?? ''}`);
}
const VIDEO_HOLD_S = 25;      // start of a song: wait at most this long for its video to be ready

// The video settings (GSettings, written by the settings window and the
// quick settings "Song video" switch), as one plain object.
const VIDEO_KEYS = ['play-video', 'video-size', 'yt-size', 'video-grow', 'yt-grow', 'tail-style', 'ambient', 'video-place'];
// visualiser + beat effects (applied live, no relayout)
const BEAT_KEYS = ['visualizer', 'beat-glow', 'beat-shake', 'beat-pulse', 'beat-strength', 'listen-system'];
// the floating window looks after these itself
const FLOAT_KEYS = ['float-opacity', 'float-width', 'float-x', 'float-y', 'float-hide-paused', 'float-style'];
const LOOK_KEYS = ['glass', 'condensation', 'rain-strength', 'dim-controls'];
function readBeatConfig(settings) {
    const viz = settings.get_string('visualizer');
    return {
        visualizer: ['full', 'compact', 'off'].includes(viz) ? viz : 'full',
        glow: settings.get_boolean('beat-glow'),
        shake: settings.get_boolean('beat-shake'),
        pulse: settings.get_boolean('beat-pulse'),
        strength: STRENGTH[settings.get_string('beat-strength')] ?? 1,
        listen: settings.get_boolean('listen-system'),
    };
}
function readConfig(settings) {
    const size = settings.get_string('video-size');
    const yt = settings.get_string('yt-size');
    return {
        playVideo: settings.get_boolean('play-video'),
        videoSize: size in BAR_GROW || size === 'custom' ? size : 'medium',
        ytSize: yt in YT_GROW || yt === 'custom' ? yt : 'large',
        // custom = the size you dragged the pill's corner to
        videoGrow: settings.get_int('video-grow'),
        ytGrow: settings.get_int('yt-grow'),
        tailStyle: settings.get_string('tail-style') === 'reflection' ? 'reflection' : 'glow',
        ambient: settings.get_boolean('ambient'),
        videoPlace: settings.get_string('video-place') === 'float' ? 'float' : 'pill',
    };
}

export const YTMusicIndicator = GObject.registerClass(
class YTMusicIndicator extends PanelMenu.Button {
    _init(settings) {
        super._init(0.0, 'YT Music Pill');
        this.add_style_class_name('ytmusic-indicator');
        this._settings = settings;
        this._config = readConfig(settings);
        this._vidWanted = this._config.playVideo;
        this._player = null;
        this._barTimer = null;
        this._frameTimer = 0;
        this._artToken = 0;
        this._artSum = null;
        this._trackKey = null;
        this._song = null;            // {title, artist, album} now playing
        this._hold = null;            // {key, until, video} while a new song waits for its video
        this._posEst = 0;
        this._lastPos = -1;
        this._podcast = false;
        this._bands = new Bands();    // the song's live band levels (visualiser)
        this._beat = new Beat();      // the boom (kick) + the full visualiser's bars
        this._tabKick = new TabKick(); // the bass hits in the tab's levels
        this._fxCfg = readBeatConfig(settings);
        // the computer's own sound, when the tab can't give the beat (Spotify, other apps)
        this._tap = new SoundTap();
        this._tap.onFrame = frame => this._onTapFrame(frame);
        this._lastFrameUs = 0;
        this._vids = new Map();       // song key -> video id the tab named for it
        this._lastQueueAt = 0;        // the tab sent its queue lately = it is connected

        this._bridge = new BeatBridge();
        this._bridge.onFrame = frame => this._onBeatFrame(frame);
        this._bridge.onQueue = q => this._onQueue(q);
        // the song's own video, played in the pill
        this._video = new VideoFeed();
        // the song's length helps pick its real video (a different cut is not it)
        this._video.lenHint = key => this._song && key === songKey(this._song.title, this._song.artist)
            ? (this._player?.metadata?.length || 0) / 1e6 : 0;
        this._bridge.onVideo = (b64, vt) => {
            if (!this._config.playVideo) return;
            this._video.push(b64, vt);
            this._wake();
        };
        // the lookup found out what this song's upload is: a podcast stays the normal pill
        this._video.onLookup = (key, info) => {
            if (!this._song || key !== songKey(this._song.title, this._song.artist)) return;
            if (info?.kind === 'podcast' && !this._podcast) {
                this._podcast = true;
                this._releaseHold();
            }
            this._wake();
        };
        this._palTick = 0;

        // --- Panel contents:
        //   [eq][art][title · artist][prev play next] + progress line
        // drawn over a Cairo background (bg) with an edge-light layer on top (fx).
        // While the song's video plays, the pill becomes the video (canvas).
        const outer = new St.BoxLayout({ vertical: true, y_align: Clutter.ActorAlign.CENTER });
        const pill = new St.Widget({
            style_class: 'ytmusic-pill',
            layout_manager: new Clutter.BinLayout(),
            pivot_point: new Graphene.Point({ x: 0.5, y: 0.5 }),
        });
        this._pill = pill;

        this._bg = new St.DrawingArea({ x_expand: true, y_expand: true });
        this._bg.connect('repaint', area => this._paintBack(area));
        this._fx = new St.DrawingArea({ x_expand: true, y_expand: true, reactive: false });
        this._fx.connect('repaint', area => this._paintTop(area));

        const content = new St.BoxLayout({
            style_class: 'ytmusic-pill-content',
            // fill the pill's full height, so the stage grows when the pill does
            x_expand: true, y_expand: true, x_align: Clutter.ActorAlign.FILL, y_align: Clutter.ActorAlign.FILL,
        });
        this._pillContent = content;
        // compact visualiser: the same mirrored bars the video pill has beside its buttons
        this._miniViz = new St.DrawingArea({
            style_class: 'ytmusic-panel-miniviz', reactive: false, visible: false,
            y_expand: true, y_align: Clutter.ActorAlign.FILL,
        });
        this._miniViz.connect('repaint', area => this._paintMiniViz(area));
        this._vzMini = { lv: [], pk: [], hold: [], bass: 0, t: 0 };
        this._panelArt = new ArtBox(PANEL_ART, 'ytmusic-panel-art');

        const textBox = new St.BoxLayout({ style_class: 'ytmusic-panel-text', y_align: Clutter.ActorAlign.CENTER });
        this._panelTitle = new St.Label({ style_class: 'ytmusic-panel-title', y_align: Clutter.ActorAlign.CENTER });
        this._panelArtist = new St.Label({ style_class: 'ytmusic-panel-artist', y_align: Clutter.ActorAlign.CENTER });
        this._panelTitle.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._panelArtist.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        textBox.add_child(this._panelTitle);
        textBox.add_child(this._panelArtist);
        this._panelText = textBox;

        this._panelControls = new St.BoxLayout({ style_class: 'ytmusic-panel-controls', y_align: Clutter.ActorAlign.CENTER });
        this._panelPrev = makePressButton('media-skip-backward-symbolic', 'ytmusic-panel-btn', 14, () => this._player?.previous());
        this._panelPlay = makePressButton('media-playback-start-symbolic', 'ytmusic-panel-btn ytmusic-panel-play', 14, () => this._userPlayPause());
        this._panelNext = makePressButton('media-skip-forward-symbolic', 'ytmusic-panel-btn', 14, () => this._player?.next());
        this._panelControls.add_child(this._panelPrev);
        this._panelControls.add_child(this._panelPlay);
        this._panelControls.add_child(this._panelNext);

        this._panelArt.y_align = Clutter.ActorAlign.CENTER;
        content.add_child(this._miniViz);
        content.add_child(this._panelArt);
        content.add_child(textBox);
        content.add_child(this._panelControls);

        pill.add_child(this._bg);
        // the normal pill's full visualiser: bars across the whole pill, behind the text
        this._vizFull = new St.DrawingArea({ x_expand: true, y_expand: true, reactive: false, visible: false });
        this._vizFull.connect('repaint', area => this._paintFullViz(area));
        pill.add_child(this._vizFull);
        // While the song's video plays, the pill IS the video: always at the
        // video's own 16:9 shape, the whole picture, with the title rolling
        // along its bottom and the buttons beside it, over a soft shade (like
        // a video player's controls). The normal row (content) is hidden then.
        this._pillVideo = this._video.attach(pill, 'canvas');
        // hover: the video's edges go soft and frosted (glass)
        this._pillFrost = new FrostEdge(pill, this._pillVideo);
        // condensation: on the video (bending its picture), and on the normal
        // pill (behind the text: glints only)
        this._pillDrops = new WaterDrops(pill, this._pillVideo, this._pillFrost.actor);
        this._smallDrops = new WaterDrops(pill, null, this._vizFull);
        this._readLook();
        pill.add_child(content);
        // the music player beside the video (never over it): a row with a
        // small visualiser and the buttons, the rolling title and artist
        // under it, and the progress line along the bottom
        this._viz = new St.DrawingArea({
            reactive: false, visible: false,
            x_expand: true, y_expand: true, x_align: Clutter.ActorAlign.FILL, y_align: Clutter.ActorAlign.FILL,
        });
        this._viz.connect('repaint', area => this._paintViz(area));
        this._vz = { lv: [], pk: [], hold: [], bass: 0, t: 0 };
        pill.add_child(this._viz);
        this._canvasBar = new St.BoxLayout({
            style_class: 'ytmusic-canvas-bar', visible: false, reactive: false, vertical: true,
            x_expand: true, y_expand: true, x_align: Clutter.ActorAlign.FILL, y_align: Clutter.ActorAlign.FILL,
        });
        // the title column clips what rolls out of it (the marquee's own clip
        // does not hold while its fade shader is on)
        this._cText = new St.BoxLayout({
            vertical: true, x_expand: true, y_align: Clutter.ActorAlign.END, clip_to_allocation: true,
        });
        this._marquee = new Marquee('ytmusic-canvas-title');
        this._marqueeArtist = new Marquee('ytmusic-canvas-artist');
        this._cText.add_child(this._marquee);
        this._cText.add_child(this._marqueeArtist);
        // the rolling title sits ON the video, along its bottom edge
        this._cTitleBox = new St.Bin({
            visible: false, reactive: false, x_expand: true, y_expand: true,
            x_align: Clutter.ActorAlign.START, y_align: Clutter.ActorAlign.END,
        });
        this._cTitleBox.set_child(this._cText);
        // the tail: [buttons | small visualiser], packed at its bottom-left,
        // the short timeline right under the buttons
        this._cRow = new St.BoxLayout({ x_expand: true, y_expand: true, x_align: Clutter.ActorAlign.START, y_align: Clutter.ActorAlign.CENTER });
        this._vizSlot = new St.Widget({ reactive: false, y_align: Clutter.ActorAlign.CENTER });
        this._canvasCtl = new St.BoxLayout({ style_class: 'ytmusic-canvas-controls', y_align: Clutter.ActorAlign.CENTER });
        // send the video down into its own floating window (the window's
        // "back to the top bar" button brings it back)
        this._cFloat = makePressButton('go-bottom-symbolic', 'ytmusic-canvas-btn', 14, () => this._toFloat());
        this._cFloat.accessible_name = 'Move the video to a floating window';
        this._cPrev = makePressButton('media-skip-backward-symbolic', 'ytmusic-canvas-btn', 14, () => this._player?.previous());
        this._cPlay = makePressButton('media-playback-start-symbolic', 'ytmusic-canvas-btn ytmusic-canvas-play', 14, () => this._userPlayPause());
        this._cNext = makePressButton('media-skip-forward-symbolic', 'ytmusic-canvas-btn', 14, () => this._player?.next());
        for (const b of [this._cFloat, this._cPrev, this._cPlay, this._cNext]) this._canvasCtl.add_child(b);
        this._cRow.add_child(this._canvasCtl);
        this._cRow.add_child(this._vizSlot);
        this._canvasBar.add_child(this._cRow);
        pill.add_child(this._canvasBar);
        pill.add_child(this._cTitleBox);
        // youtube.com: the pill is only the video; on hover YouTube-style
        // controls appear ON it (play/pause + time, the timeline along the
        // bottom drawn by the video shader; click the timeline to seek)
        this._ytOverlay = new St.BoxLayout({
            style_class: 'ytmusic-yt-overlay', visible: false, reactive: false, opacity: 0,
            x_expand: true, y_expand: true, x_align: Clutter.ActorAlign.FILL, y_align: Clutter.ActorAlign.END,
        });
        this._yPlay = makePressButton('media-playback-start-symbolic', 'ytmusic-canvas-btn ytmusic-yt-play', 16, () => this._userPlayPause());
        this._yTime = new St.Label({ style_class: 'ytmusic-yt-time', y_align: Clutter.ActorAlign.CENTER, text: '' });
        // the video's title rolls between play and the time (like the music
        // title), using the room the strip has instead of a second line
        this._yTitle = new Marquee('ytmusic-yt-title');
        // wrapped in a clipping box: the marquee's own clip does not hold
        // while its fade shader is on, so a long title could spill over the
        // time and past the pill's edge
        this._yTitleClip = new St.Bin({
            x_expand: true, y_expand: true, clip_to_allocation: true,
            x_align: Clutter.ActorAlign.FILL, y_align: Clutter.ActorAlign.CENTER,
        });
        this._yTitleClip.set_child(this._yTitle);
        this._yFloat = makePressButton('go-bottom-symbolic', 'ytmusic-canvas-btn ytmusic-yt-float', 16, () => this._toFloat());
        this._yFloat.accessible_name = 'Move the video to a floating window';
        this._ytOverlay.add_child(this._yFloat);
        this._ytOverlay.add_child(this._yPlay);
        this._ytOverlay.add_child(this._yTitleClip);
        this._ytOverlay.add_child(this._yTime);
        this._ytK = 0;
        pill.add_child(this._ytOverlay);
        // hover: a small red button in the video's top-right corner turns
        // the video off at once (like the floating window's)
        this._cClose = makePressButton('window-close-symbolic', 'ytmusic-canvas-close', 10, () => this._hotClose());
        this._cClose.accessible_name = 'Turn the video off';
        this._cClose.set({ visible: false, opacity: 0, x_expand: true, y_expand: true,
            x_align: Clutter.ActorAlign.END, y_align: Clutter.ActorAlign.START });
        this._closeK = 0;
        // hover: a small brightness slider left of the close button; it dims
        // the video alone (the title, buttons, glass and rain stay as they
        // are). In the top bar opacity would look the same (the bar behind
        // is black): see-through is the floating window's slider.
        this._cBright = new St.BoxLayout({
            style_class: 'ytmusic-canvas-bright', visible: false, opacity: 0, reactive: true,
            x_expand: true, y_expand: true, x_align: Clutter.ActorAlign.END, y_align: Clutter.ActorAlign.START,
        });
        this._cBright.add_child(new St.Icon({
            icon_name: 'display-brightness-symbolic', icon_size: 10, style_class: 'ytmusic-canvas-bright-icon',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._brightSlider = new Slider.Slider((this._pillBright() - 30) / 70);
        this._brightSlider.add_style_class_name('ytmusic-canvas-bright-slider');
        this._brightSlider.y_align = Clutter.ActorAlign.CENTER;
        this._brightSlider.accessible_name = 'Brightness of the video pill';
        this._brightSlider.connect('notify::value', () => {
            const pct = Math.round(30 + this._brightSlider.value * 70);
            if (pct !== this._pillBright()) this._settings.set_int('pill-brightness', pct);
            this._applyBright();
        });
        this._cBright.add_child(this._brightSlider);
        // a press here must not open the pill's menu
        this._cBright.connect('button-press-event', () => Clutter.EVENT_STOP);
        this._cBright.connect('button-release-event', () => Clutter.EVENT_STOP);
        // on the picture only: the glass and the rain over it stay as they are
        this._brightFx = [this._pillVideo.actor].map(a => {
            const fx = new Clutter.BrightnessContrastEffect();
            fx.enabled = false;
            a.add_effect(fx);
            return fx;
        });
        // hover: a grip in the video pill's bottom-right corner; drag it to
        // make the pill (and the bar) as big as you like, no trip to the
        // settings window. Remembered as the "Custom" size.
        this._cGrip = new St.DrawingArea({
            style_class: 'ytmusic-canvas-grip', reactive: true, track_hover: true, visible: false, opacity: 0,
            x_expand: true, y_expand: true, x_align: Clutter.ActorAlign.END, y_align: Clutter.ActorAlign.END,
        });
        this._cGrip.accessible_name = 'Drag to resize the video';
        this._cGrip.connect('repaint', a => this._paintGrip(a));
        // hover labels on the video pill's buttons (not the plain pill)
        {
            const playTip = () => (this._player?.playbackStatus === 'Playing' ? 'Pause' : 'Play');
            addTip(this._cFloat, 'Floating window');
            addTip(this._cPrev, 'Previous');
            addTip(this._cPlay, playTip);
            addTip(this._cNext, 'Next');
            addTip(this._yFloat, 'Floating window');
            addTip(this._yPlay, playTip);
            addTip(this._cClose, 'Turn the video off');
            addTip(this._cBright, 'Brightness');
            addTip(this._cGrip, 'Drag to resize');
        }
        this._cGrip.connect('button-press-event', (_a, ev) => this._gripPress(ev));
        this._cGrip.connect('motion-event', (_a, ev) => this._gripMotion(ev));
        this._cGrip.connect('button-release-event', (_a, ev) => this._gripRelease(ev));
        this._cGrip.connect('notify::hover', () => {
            if (this._grip) return;
            const C = Meta.Cursor;
            global.display.set_cursor(this._cGrip.hover ? (C.SE_RESIZE ?? C.NWSE_RESIZE ?? C.DEFAULT) : C.DEFAULT);
        });
        pill.add_child(this._fx);
        pill.add_child(this._cBright);
        pill.add_child(this._cClose);
        pill.add_child(this._cGrip);
        // the title and buttons on the pill sit UNDER the glass too: the
        // rain's drops bend them and catch the light on them, the mist veils them
        for (const a of [this._canvasBar, this._cTitleBox, this._ytOverlay, this._cClose])
            this._pillDrops.addOver(a);
        // our own hover glow, drawn on the pill's own rounded shape
        this.connect('notify::hover', () => {
            this._fxDirty = true;
            this._fx.queue_repaint();
            this._wake();
        });

        this._panelProgress = new ProgressBar('ytmusic-panel-progress', false);

        outer.add_child(pill);
        outer.add_child(this._panelProgress);

        this._panelGrown = false;
        this.add_child(outer);

        this._applySettings();
        this._settingsChangedId = this._settings.connect('changed', (_s, key) => {
            if (VIDEO_KEYS.includes(key)) {
                this._videoSettingsChanged();
                return;
            }
            if (FLOAT_KEYS.includes(key)) return;
            if (key === 'pill-brightness') {
                const v = (this._pillBright() - 30) / 70;
                if (Math.abs(this._brightSlider.value - v) > 0.01) this._brightSlider.value = v;
                this._applyBright();
                return;
            }
            if (LOOK_KEYS.includes(key)) {
                this._readLook();
                this._fxDirty = true;
                this._bgDirty = true;
                this._wake();
                return;
            }
            if (BEAT_KEYS.includes(key)) {
                this._fxCfg = readBeatConfig(this._settings);
                this._applyVizMode();
                this._tapControl();
                this._wake();
                return;
            }
            this._applySettings();
            this._refresh();
        });

        // --- Popup
        this._card = new NowPlayingCard();
        this._card.onPlayPause = () => this._userPlayPause();
        this._card.onNext = () => this._player?.next();
        this._card.onPrevious = () => this._player?.previous();
        this._card.onVolume = level => this._player?.setVolume(level);
        this._card.onSeek = micros => {
            this._player?.seekTo(micros);
            this._refresh();
        };
        this.menu.addMenuItem(this._card);
        this.menu.box.add_style_class_name('ytmusic-menu');

        // clicking the pill shows the video big, under the card (settings: right-click)
        this._popupStageItem = new PopupMenu.PopupBaseMenuItem({ reactive: false, can_focus: false, style_class: 'ytmusic-card-item' });
        // edge to edge under the card: it takes the menu's full width (at least
        // POPUP_STAGE wide) and flows out of the card's colour, no frame or gap
        this._popupStage = new St.DrawingArea({
            reactive: false, x_expand: true, y_expand: false, x_align: Clutter.ActorAlign.FILL,
            height: POPUP_STAGE[1], style: `min-width: ${POPUP_STAGE[0]}px;`, style_class: 'ytmusic-popup-stage',
        });
        this._popupStage.connect('repaint', area => this._paintPopupBack(area));
        this._popupStageBox = new St.Widget({
            layout_manager: new Clutter.BinLayout(), x_expand: true, x_align: Clutter.ActorAlign.FILL, reactive: false,
        });
        this._popupStageBox.add_child(this._popupStage);
        this._popupVideo = this._video.attach(this._popupStageBox, 'card');
        this._popupStageItem.add_child(this._popupStageBox);
        // menu items keep an ornament slot + spacing at the left: hide it, so nothing pushes the stage in
        for (const item of [this._popupStageItem, this._card]) {
            for (const ch of item.get_children()) if (ch !== this._popupStageBox && ch !== item.box) ch.hide();
        }
        this.menu.addMenuItem(this._popupStageItem);
        this._openItem = new PopupMenu.PopupMenuItem('Open YouTube Music');
        this._openItem.connect('activate', () => this._player?.raise());
        this.menu.addMenuItem(this._openItem);

        this.menu.connect('open-state-changed', (_m, open) => {
            if (!open) return;
            this._menuJustOpened = true;
            if (this._cardPalDirty) { this._card.setPalette(this._palette); this._cardPalDirty = false; }
            this._syncMenu();
        });

        // ambient light around the pill while the video plays (no separate player)
        this._ytAmbient = new PillAmbient(this._video);
        Main.layoutManager.addChrome(this._ytAmbient, { affectsInputRegion: false, trackFullscreen: true });

        // the video in its own window over the desktop (settings: Where the video plays)
        this._float = new FloatPlayer(this._video, settings, {
            playPause: () => this._userPlayPause(),
            next: () => this._player?.next(),
            previous: () => this._player?.previous(),
            dock: () => this._settings.set_string('video-place', 'pill'),
            close: () => this._settings.set_boolean('play-video', false),
            playing: () => !!this._player?.isPlaying,
            title: () => this._song ? [this._song.title, this._song.artist].filter(Boolean).join('  ·  ') : '',
            // the pill style: the song, its cover and colours
            song: () => this._song,
            art: () => this._artSq,
            palette: () => this._palette ?? DEFAULT_PALETTE,
            // ... and the top bar's video pill itself: its measures, the
            // visualiser and its drawing, the rolling title
            metrics: ph => this._canvasMetrics(ph, false),
            stepViz: (dt, playing, V, w) => this._stepViz(dt, playing, V, w),
            drawBars: (cr, V, z, acc, acc2) => this._drawMirrorBars(cr, V, z, acc, acc2),
            vivid: (c, light) => vivid(c, light),
            marquee: cls => new Marquee(cls),
            reflection: () => this._config.tailStyle === 'reflection',
            progress: () => {
                const len = this._player?.metadata?.length || 0;
                if (!(len > 0)) return -1;
                const pos = this._player?.isPlaying ? this._posEst ?? 0 : this._player?.position ?? 0;
                return Math.max(0, Math.min(1, pos / len));
            },
        });
        this._applyVizMode();

        this._setPalette(DEFAULT_PALETTE);
        this._refresh();
        this._startBarTimer();
    }

    // Right-click on the pill opens the settings window.
    vfunc_event(event) {
        // a YouTube video in the pill: left click = play / pause (no big player)
        if (event.type() === Clutter.EventType.BUTTON_PRESS && event.get_button() === 1 &&
            this._canvasShown && this._isYT()) {
            this.menu.close();
            const [ex, ey] = event.get_coords();
            const [ok, lx, ly] = this._pill.transform_stage_point(ex, ey);
            const ph = this._pill.height || 1, pw = this._pill.width || 1;
            const len = this._player?.metadata?.length || 0;
            // the bottom band of the video = the timeline: jump there
            if (ok && len > 0 && ly > ph - Math.max(8, ph * 0.09)) {
                const fr = Math.max(0, Math.min(1, lx / pw));
                this._player.seekTo(fr * len);
                this._posA = fr * len;
                return Clutter.EVENT_STOP;
            }
            this._userPlayPause();
            return Clutter.EVENT_STOP;
        }
        if (event.type() === Clutter.EventType.BUTTON_PRESS && event.get_button() === 3) {
            this.menu.close();
            this._openPrefs();
            return Clutter.EVENT_STOP;
        }
        return super.vfunc_event(event);
    }

    _openPrefs() {
        try {
            Extension.lookupByURL(import.meta.url)?.openPreferences();
        } catch (e) { console.warn('ytmusic: cannot open settings:', e.message); }
    }

    // Under the popup's video: the card's colour, so the video flows out of the card.
    _paintPopupBack(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        try {
            clearCr(cr);
            if (this._popupVideo?.covering && w > 4 && h > 4) {
                const bg = mix(this._palette?.[0] ?? DEFAULT_ACCENT, [6, 6, 8], 0.93);
                const R = 14;
                cr.newPath();
                cr.moveTo(0, 0); cr.lineTo(w, 0);
                cr.arc(w - R, h - R, R, 0, 0.5 * Math.PI);
                cr.arc(R, h - R, R, 0.5 * Math.PI, Math.PI);
                cr.closePath();
                cr.setSourceRGBA(bg[0] / 255, bg[1] / 255, bg[2] / 255, 1);
                cr.fill();
            }
        } catch (e) {
            if (!this._drawErr) console.error('ytmusic: popup draw error:', e.message);
            this._drawErr = true;
        }
        cr.$dispose();
    }

    // Grow / shrink the top bar for the video pill.
    _growPanel(on) {
        const panel = Main.panel;
        const extraNow = this._growNow() + 2 * this._ambRoom();
        if (on && this._panelGrown && extraNow !== this._growExtra) this._panelGrown = false;   // music <-> youtube: re-size
        if (on === this._panelGrown) return;
        this._panelGrown = on;
        panel.remove_transition('height');
        // dragging the pill's corner: the bar follows the pointer, no easing
        const dur = this._grip ? 0 : 300;
        if (on) {
            // tall bar: GNOME's capsule highlights would turn into circles and
            // tall ovals, give every top-bar button a rounded rectangle instead
            panel.add_style_class_name('ytmusic-tall-bar');
            if (!this._panelBaseH) this._panelBaseH = panel.height || 32;
            const sf = St.ThemeContext.get_for_stage(global.stage).scale_factor;
            this._growExtra = extraNow;
            const extra = extraNow * sf;
            if (dur) panel.ease({ height: this._panelBaseH + extra, duration: dur, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
            else panel.height = this._panelBaseH + extra;
        } else if (this._panelBaseH) {
            panel.ease({
                height: this._panelBaseH, duration: 300, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => { if (!this._panelGrown) this._panelNormal(); },
            });
        }
    }

    // space kept free above / below the grown pill for the ambient light
    // How much taller the bar grows for a song's video. Maximum: as tall as
    // it can be while the whole pill (lead-in + video + tail) still ends
    // before the clock; it never runs under the time.
    // How much taller the bar is now: the corner being dragged, else the
    // size setting (youtube.com and songs each have their own)
    _growNow() {
        if (this._grip) return this._grip.grow;
        if (this._isYT()) {
            if (this._config.ytSize === 'custom') return this._clampGrow(this._config.ytGrow, true);
            const g = YT_GROW[this._config.ytSize] ?? YT_GROW.large;
            if (g) return g;
        }
        return this._musicGrow();
    }

    // a dragged size, kept between GRIP_MIN and as tall as the pill can be
    // while it still ends before the clock
    _clampGrow(g, yt) {
        const room = this._clockRoom();
        const base = this._panelBaseH || Main.panel.height || 32;
        const sf = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
        // measured once per room / bar / scale / tail (called every frame)
        const key = `${room}|${base}|${sf}|${yt}|${this._config.tailStyle}`;
        let max = this._gripMax?.[key];
        if (max === undefined) {
            max = GRIP_MAX;
            if (room) {
                const fits = v => this._canvasMetrics(Math.round(base + v * sf - 6), yt).width <= room;
                while (max > GRIP_MIN && !fits(max)) max -= 4;
            }
            this._gripMax = { [key]: max };
        }
        return Math.round(Math.max(GRIP_MIN, Math.min(max, g)));
    }

    _musicGrow() {
        if (this._config.videoSize === 'custom') return this._clampGrow(this._config.videoGrow, false);
        const grow = BAR_GROW[this._config.videoSize] ?? BAR_GROW.medium;
        if (this._config.videoSize !== 'huge') return grow;
        const room = this._clockRoom();
        const base = this._panelBaseH || Main.panel.height || 32;
        if (!room) return HUGE_MIN;
        const sf = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
        // pill height = bar - 6 (the ambient room is added and taken off again)
        const key = `${room}|${base}|${sf}|${this._config.tailStyle}`;
        if (key === this._maxGrowKey) return this._maxGrow;
        const fits = g => this._canvasMetrics(Math.round(base + g * sf - 6), false).width <= room;
        let g = HUGE_MAX;
        while (g > HUGE_MIN && !fits(g)) g -= 4;
        this._maxGrowKey = key;
        this._maxGrow = Math.max(HUGE_MIN, g);
        return this._maxGrow;
    }

    _ambRoom() {
        return this._canvasOn && this._config.ambient !== false ? AMB_ROOM : 0;
    }

    // back to the normal pill: natural bar and pill size
    _panelNormal() {
        Main.panel.height = -1;
        Main.panel.remove_style_class_name('ytmusic-tall-bar');
        this._panelBaseH = 0;
        this._pill.height = -1;
        this._pillNatH = 0;
        this._pill.set_scale(1, 1);
        this._wake();
    }

    // A video setting changed (settings window or quick settings): apply it
    // straight away. Debounced: a combo row can write twice in a row.
    _videoSettingsChanged() {
        if (this._cfgTimer) GLib.source_remove(this._cfgTimer);
        this._cfgTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
            this._cfgTimer = 0;
            const c = readConfig(this._settings);
            if (JSON.stringify(c) === JSON.stringify(this._config)) return GLib.SOURCE_REMOVE;
            // a size / style change re-grows the bar at its new height (the
            // video switch alone does not: the cover takes over smoothly)
            const others = o => JSON.stringify({ ...o, playVideo: null });
            const resize = others(c) !== others(this._config);
            this._config = c;
            if (resize && this._panelGrown) this._growPanel(false);
            this._configChanged();
            return GLib.SOURCE_REMOVE;
        });
    }

    // ---- settings menu --------------------------------------------------------

    _syncMenu() {
        const stage = this._config.playVideo && !!this._video?.showing;
        this._menuStage = stage;
        this._popupStageItem.visible = stage;
        // the card's bottom corners go square when the video continues below it
        if (stage) this._card.box.add_style_class_name('ytmusic-card-joined');
        else this._card.box.remove_style_class_name('ytmusic-card-joined');
    }

    _configChanged() {
        // the video switch (quick settings / settings window): stop or pick it up right away
        const vidWanted = this._config.playVideo;
        if (vidWanted !== this._vidWanted) {
            this._vidWanted = vidWanted;
            this._coverWaitAt = 0;
            this._coverOutUntil = 0;
            if (!vidWanted) {
                // the video gives way to the cover first, then the pill shrinks
                if (this._canvasShown && this._pillVideo?._art && !this._hotClosing)
                    this._coverOutUntil = GLib.get_monotonic_time() + 700000;
                this._hotClosing = false;
                this._video.pause();
                if (this._hold?.video) this._releaseHold();
            } else if (this._song) {
                this._video.resume();
                this._requestVideo();
            }
        }
        this._syncMenu();
        this._wake();
    }

    // ---- start of a song: wait for its video -------------------------------------

    // A new song waits (paused) until its real video can play, then the song
    // and the video start together from the top. A song with no video, or one
    // whose video fails, goes on at once; never longer than VIDEO_HOLD_S.
    _startVideoHold() {
        if (!this._song || this._hold || this._podcast || !this._config.playVideo || this._isYT()) return;
        if (this._video.videoReadiness(songKey(this._song.title, this._song.artist)) === 'ready') return;
        this._hold = {
            key: `${this._song.title}|${this._song.artist}`, video: true, pausedByUs: false,
            until: GLib.get_monotonic_time() + VIDEO_HOLD_S * 1e6,
        };
        if (this._player?.isPlaying) {
            this._hold.pausedByUs = true;
            this._player.pause();
        }
        this._syncMenu();
        this._wake();
    }

    _releaseHold() {
        if (!this._hold) return;
        const resume = this._hold.pausedByUs;
        this._hold = null;
        if (resume && this._player) {
            // start the song from the top now that its video is ready
            if ((this._player.position ?? 0) < 8e6) {
                this._player.seekTo(0);
                this._posA = undefined; this._lastPos = -1; this._posEst = 0;
            }
            this._player.play();
        }
        this._syncMenu();
        this._wake();
    }

    // Find this song's video. The YT Music tab names the video a moment
    // after the song starts: wait briefly for it, then search instead.
    _requestVideo() {
        if (this._lookupTimer) GLib.source_remove(this._lookupTimer);
        this._lookupTimer = 0;
        if (!this._config.playVideo || !this._song) return;
        const song = this._song, key = songKey(song.title, song.artist);
        const vid = this._vids.get(key);
        const tabOn = GLib.get_monotonic_time() - this._lastQueueAt < 15e6;
        if (vid || !tabOn) { this._video.lookup(key, song.title, song.artist, vid); return; }
        this._lookupTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2500, () => {
            this._lookupTimer = 0;
            if (this._song === song) this._video.lookup(key, song.title, song.artist, this._vids.get(key));
            return GLib.SOURCE_REMOVE;
        });
    }

    // The tab's news: the playing song (its video id, its cover, which site)
    // and the next song in YT Music's queue (its video is got ready ahead).
    _onQueue(q) {
        this._lastQueueAt = GLib.get_monotonic_time();
        this._nextSong = q.next?.[0] ?? null;      // its video is got ready near the end of this one
        if (q.now?.title && /^[A-Za-z0-9_-]{11}$/.test(q.now.vid ?? '')) {
            this._vids.set(songKey(q.now.title, q.now.artist), q.now.vid);
            if (this._vids.size > 200) this._vids.delete(this._vids.keys().next().value);
        }
        // the playing song's own cover, named by the tab (kept: the tab can
        // name the new song a moment before the player does)
        this._tabNow = q.now ?? null;
        if (q.now) this._siteNow = q.now.site;
        // a YouTube video never waits for our copy of it
        if (this._isYT() && this._hold?.video) this._releaseHold();
        if (q.now?.art && this._song && q.now.title === this._song.title)
            this._loadWebArt(q.now.art).catch(() => {});
        else if (this._logoFor && this._logoFor === this._trackKey) this._thumbFallback().catch(() => {});
        // the playing video got named: play that one (once per video)
        if (q.now?.vid && this._song && this._config.playVideo &&
            songKey(q.now.title, q.now.artist) === songKey(this._song.title, this._song.artist)) {
            if (this._lookupTimer) { GLib.source_remove(this._lookupTimer); this._lookupTimer = 0; }
            this._video.lookup(songKey(this._song.title, this._song.artist), this._song.title, this._song.artist, q.now.vid);
        }
    }

    // The pill's "down" button: the video leaves the top bar for its own
    // floating window (switched on again if the red cross had turned it off)
    // the red button on the video: off right now (no cover hand-over, no
    // waiting for the settings round trip); the setting follows
    _hotClose() {
        this._hotClosing = true;
        this._config = { ...this._config, playVideo: false };
        this._configChanged();
        this._settings.set_boolean('play-video', false);
    }

    _toFloat() {
        this._settings.set_string('video-place', 'float');
        if (!this._settings.get_boolean('play-video')) this._settings.set_boolean('play-video', true);
    }

    // Play/pause pressed by you: during a hold it plays right away.
    _userPlayPause() {
        if (this._hold) {
            this._hold.pausedByUs = false;
            this._hold = null;
            this._player?.play();
            this._syncMenu();
            return;
        }
        this._player?.playPause();
    }

    // ---- live beat (visualiser) -------------------------------------------------

    _onBeatFrame(frame) {
        const now = GLib.get_monotonic_time();
        const dt = this._lastFrameUs ? Math.min(0.1, (now - this._lastFrameUs) / 1e6) : 0.033;
        this._lastFrameUs = now;
        if (!frame.playing) return;
        this._bands.push(frame, dt);
        // its bass hits, found on every frame (not only on animation ticks)
        const hit = this._tabKick.push(frame.b, (now - (this._kickUs || 0)) / 1e6);
        this._kickUs = now;
        if (hit > 0) this._tapHit = Math.max(this._tapHit ?? 0, hit);
        this._wake();
    }

    // the computer's sound (only while the tab sends nothing)
    _onTapFrame(frame) {
        if (this._bridge?.live) return;
        const now = GLib.get_monotonic_time();
        const dt = this._lastTapUs ? Math.min(0.1, (now - this._lastTapUs) / 1e6) : 0.033;
        this._lastTapUs = now;
        if (!this._player?.isPlaying) return;
        this._bands.push(frame, dt);
        // its bass hits, kept until the next animation tick shows them
        if (frame.k > 0) this._tapHit = Math.max(this._tapHit ?? 0, frame.k);
        this._wake();
    }

    // real levels are coming in (from the tab or from the computer's sound)
    _beatLive() {
        return !!(this._bridge?.live || this._tap?.live);
    }

    // The sound reader runs only while a song plays and the tab gives no
    // beat (Spotify, other apps); it stops a few seconds after a pause.
    _tapControl() {
        const now = GLib.get_monotonic_time();
        const want = this._fxCfg.listen;
        const need = want && !!this._player?.isPlaying && !this._bridge?.live;
        if (need) {
            this._tapIdleAt = 0;
            this._tap.start();
        } else if (this._tap.running) {
            if (!this._tapIdleAt) this._tapIdleAt = now;
            // the tab took over, or the setting is off: at once; a pause: after 5 s
            if (!want || this._bridge?.live || now - this._tapIdleAt > 5e6) this._tap.stop();
        }
    }

    // Which visualiser the normal pill shows: full (bars across the whole
    // pill, behind the text), compact (the small bars), or none.
    _applyVizMode() {
        const mode = this._fxCfg.visualizer;
        this._miniViz.visible = mode === 'compact';
        if (mode === 'full') this._pill.add_style_class_name('ytmusic-viz-full');
        else this._pill.remove_style_class_name('ytmusic-viz-full');
        if (!this._fxCfg.shake) {
            this._pill.remove_transition('ytmusic-shake');
            this._pill.translation_x = 0; this._pill.translation_y = 0;
        }
        if (!this._fxCfg.pulse) {
            this._pill.remove_transition('scale-x');
            this._pill.remove_transition('scale-y');
            this._pill.set_scale(1, 1);
        }
        this._fxDirty = true;
    }

    // Stand-in levels when no real ones come (no tab, sound reading off):
    // gentle waves so the full visualiser never sits dead while a song plays.
    _fakeBands(t) {
        const out = [];
        const beat = Math.pow(Math.max(0, Math.sin(t * Math.PI * 2 * 1.9)), 8);
        for (let i = 0; i < 8; i++)
            out.push(0.25 + 0.25 * Math.sin(t * (1.3 + i * 0.41) + i * 1.7) * (1 - i * 0.06) + (i < 3 ? beat * 0.5 : beat * 0.12));
        return out;
    }

    // The beat effects on the pill, from the kick: a light shake, a small
    // size pulse, the edge glow (drawn in _paintLights). Each one is a setting.
    _stepBeatFx(dt, playing) {
        const live = this._beatLive();
        this._fakeT = (this._fakeT ?? 0) + dt;
        const bands = live ? this._bands.v : this._fakeBands(this._fakeT);
        const w = this._vizFull.visible ? this._vizFull.get_allocation_box().get_width() : 0;
        const n = Math.max(14, Math.min(64, Math.floor(w / 8)));
        // the hits are found on the incoming frames themselves (the sound
        // reader in audiotap.py, the tab's levels in _onBeatFrame)
        this._beat.step(dt, bands, n, playing, live ? this._tapHit ?? 0 : null);
        this._tapHit = 0;
        // the made-up levels never make the pill shake or flash
        const k = live ? this._beat.kick * this._fxCfg.strength : 0;
        // a new bass hit: the shake and the size pulse are started once, as
        // compositor animations (smooth at the screen's own rate; moving the
        // pill by hand from this 30 fps loop, to random spots, only jittered)
        if (live && playing && this._beat.hits !== this._hitsSeen) {
            // the hit's own strength (the kick just jumped to it)
            this._beatHit(Math.min(1.4, k));
            if (this.menu.isOpen) this._card.equalizer.beat?.(this._fxCfg.strength);
        }
        this._hitsSeen = this._beat.hits;
        const c = this._fxCfg;
        const g = c.glow ? Math.round(Math.min(1, k) * 40) / 40 : 0;
        if (g !== this._glowK) { this._glowK = g; this._fxDirty = true; }
        return k > 0 || this._beat.busy;
    }

    // One beat on the pill: a quick, light side-to-side shake that dies out,
    // and a short swell in size (fast up, softer back).
    _beatHit(k) {
        const c = this._fxCfg, pill = this._pill;
        if (c.shake && k > 0.05) {
            const sf = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
            const a = Math.max(0.7, 1.5 * k) * sf * (Math.random() < 0.5 ? -1 : 1);
            const Q = Clutter.AnimationMode.EASE_OUT_QUAD;
            pill.ease({
                translation_x: a, translation_y: Math.abs(a) * 0.45, duration: 35, mode: Q,
                onComplete: () => pill.ease({
                    translation_x: -0.6 * a, translation_y: 0, duration: 60, mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD,
                    onComplete: () => pill.ease({
                        translation_x: 0.25 * a, duration: 60, mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD,
                        onComplete: () => pill.ease({ translation_x: 0, duration: 90, mode: Q }),
                    }),
                }),
            });
        }
        if (c.pulse && k > 0.05) {
            const s = 1 + (this._canvasShown ? 0.018 : 0.04) * k;
            pill.ease({
                scale_x: s, scale_y: s, duration: 45, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => pill.ease({ scale_x: 1, scale_y: 1, duration: 280, mode: Clutter.AnimationMode.EASE_OUT_CUBIC }),
            });
        }
    }

    // the video pill's brightness (setting pill-brightness): the video alone
    // darkened; nothing done at 100% or on the plain pill
    // the resize grip: one soft, light curve just inside the pill's own
    // bottom-right corner (the same continuous curve), fading at both ends
    _paintGrip(area) {
        const cr = area.get_context();
        try {
            const [w, h] = area.get_surface_size();
            if (w < 4 || h < 4) return;
            const sf = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
            // (a grip capped smaller than the corner: the curve that still fits)
            const e = Math.min(this._gripE || Math.min(w, h), Math.min(w, h) / 0.56);
            // the corner's centre (the grip sits flush in the corner)
            const cx = w - e, cy = h - e;
            const d = Math.max(3.5 * sf, e * 0.2);
            const r = e - d;
            const pw = 2 / CORNER_N;
            const pt = th => [cx + r * Math.cos(th) ** pw, cy + r * Math.sin(th) ** pw];
            const a0 = Math.PI * 0.1, a1 = Math.PI * 0.4, N = 24;
            const path = () => {
                cr.newPath();
                for (let i = 0; i <= N; i++) {
                    const [x, y] = pt(a0 + (a1 - a0) * i / N);
                    if (i) cr.lineTo(x, y); else cr.moveTo(x, y);
                }
            };
            // fades in and out along the curve (it runs top-right to bottom-left)
            const [x0, y0] = pt(a0), [x1, y1] = pt(a1);
            const fade = (rgb, a) => {
                const g = new Cairo.LinearGradient(x0, y0, x1, y1);
                g.addColorStopRGBA(0, rgb, rgb, rgb, 0);
                g.addColorStopRGBA(0.3, rgb, rgb, rgb, a);
                g.addColorStopRGBA(0.7, rgb, rgb, rgb, a);
                g.addColorStopRGBA(1, rgb, rgb, rgb, 0);
                return g;
            };
            cr.setLineCap(Cairo.LineCap.ROUND);
            // a faint shade under it (readable on a bright picture), a soft
            // glow, then the line
            for (const [lw, c, a] of [[3.6 * sf, 0, 0.28], [3.2 * sf, 1, 0.16], [1.6 * sf, 1, 0.85]]) {
                path();
                cr.setSource(fade(c, a));
                cr.setLineWidth(lw);
                cr.stroke();
            }
        } finally {
            cr.$dispose();
        }
    }

    _gripPress(ev) {
        if (ev.get_button() !== 1 || this._grip) return Clutter.EVENT_STOP;
        const [px, py] = ev.get_coords();
        const yt = this._isYT();
        const g = this._growNow();
        this._grip = { px, py, yt, start: g, grow: g, ratio: Math.max(1, (this._pill.width || 1) / (this._pill.height || 1)) };
        this._gripGrab = global.stage.grab(this._cGrip);
        this._wake();
        return Clutter.EVENT_STOP;
    }

    _gripMotion(ev) {
        const d = this._grip;
        if (!d) return Clutter.EVENT_PROPAGATE;
        const [px, py] = ev.get_coords();
        const sf = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
        // down grows it; so does right (the pill is wider than tall: a
        // sideways drag counts as much as the height it takes to get there)
        const dy = (py - d.py) / sf, dx = (px - d.px) / sf / d.ratio;
        const delta = Math.abs(dy) >= Math.abs(dx) ? dy : dx;
        const g = this._clampGrow(d.start + delta, d.yt);
        if (g !== d.grow) {
            d.grow = g;
            this._wake();
        }
        return Clutter.EVENT_STOP;
    }

    _gripRelease(ev) {
        const d = this._grip;
        if (!d || ev.get_button() !== 1) return Clutter.EVENT_STOP;
        this._gripGrab?.dismiss();
        this._gripGrab = null;
        if (d.grow !== d.start) {
            // the new size first, then the settings: the settings round trip
            // then finds nothing changed (no shrink-and-grow again)
            const [sizeKey, growKey] = d.yt ? ['yt-size', 'yt-grow'] : ['video-size', 'video-grow'];
            this._config = d.yt
                ? { ...this._config, ytSize: 'custom', ytGrow: d.grow }
                : { ...this._config, videoSize: 'custom', videoGrow: d.grow };
            this._settings.set_int(growKey, d.grow);
            this._settings.set_string(sizeKey, 'custom');
        }
        this._grip = null;
        global.display.set_cursor(this._cGrip.hover
            ? (Meta.Cursor.SE_RESIZE ?? Meta.Cursor.NWSE_RESIZE ?? Meta.Cursor.DEFAULT) : Meta.Cursor.DEFAULT);
        this._wake();
        return Clutter.EVENT_STOP;
    }

    _pillBright() {
        return Math.max(30, Math.min(100, this._settings.get_int('pill-brightness')));
    }

    // brightness (hover slider and the settings window): the picture alone
    _applyBright(canvas = this._canvasShown) {
        const pct = this._pillBright();
        const on = !!canvas && pct < 100;
        for (const fx of this._brightFx) if (fx.enabled !== on) fx.enabled = on;
        if (on && this._brightPct !== pct) {
            this._brightPct = pct;
            const b = pct / 100 - 1;
            for (const fx of this._brightFx) fx.set_brightness_full(b, b, b);
        }
        if (!on) this._brightPct = undefined;
    }

    // The video pill under the pointer: its buttons, title and small
    // visualiser come up from a slight dim and get a soft glow, and the red
    // close button shows in the top-right corner (hidden otherwise).
    _stepHover(dt, ytv) {
        const want = this.hover || this._grip ? 1 : 0;
        this._closeK += (want - this._closeK) * Math.min(1, dt * (want ? 14 : 6));
        if (Math.abs(want - this._closeK) < 0.01) this._closeK = want;
        const k = this._closeK;
        const op = Math.round(255 * k);
        if (this._cClose.opacity !== op) this._cClose.opacity = op;
        if (this._cBright.opacity !== op) this._cBright.opacity = op;
        const vis = k > 0.02;
        if (this._cClose.visible !== vis) this._cClose.visible = vis;
        if (this._cBright.visible !== vis) this._cBright.visible = vis;
        if (this._cGrip.opacity !== op) this._cGrip.opacity = op;
        if (this._cGrip.visible !== vis) this._cGrip.visible = vis;
        this._applyBright();
        if (vis) {
            // inside the rounded corner, clear of the curve
            const sf = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
            const ph = this._pill.height || 28;
            const m = Math.round((pillRadius(ph) * 0.3 + ph * 0.05) / sf);
            const key = `${m}`;
            if (key !== this._closeKey) {
                this._closeKey = key;
                this._cClose.set_style(`margin-top: ${m}px; margin-right: ${Math.round(m * 1.1)}px;`);
                // the grip: the same distance in from the bottom-right corner
                // tucked into the corner: its longest line runs along the
                // corner's curve, just inside it (a continuous corner reaches
                // ~0.16 of its extent in from the corner at 45 degrees)
                // flush in the corner, as big as the corner's curve (at
                // least an easy target); its curve follows the pill's
                const ce = cornerExt(pillRadius(ph), ph);
                this._gripE = ce;
                // (the curve needs ~0.56 of the extent; kept off the tail's controls)
                const gs = Math.max(16, Math.min(30, Math.round(ce * 0.62 / sf)));
                this._cGrip.set_style(`width: ${gs}px; height: ${gs}px; margin-bottom: 0; margin-right: 0;`);
                this._cGrip.queue_repaint();
            }
            // the brightness slider: same height, just left of the close button
            const cw = Math.round((this._cClose.width || 16 * sf) / sf);
            const ch = Math.round((this._cClose.height || 16 * sf) / sf);
            const bkey = `${m}|${cw}|${ch}`;
            if (bkey !== this._brightKey) {
                this._brightKey = bkey;
                this._cBright.set_style(`margin-top: ${m}px; margin-right: ${Math.round(m * 1.1) + cw + 5}px; height: ${ch}px;`);
            }
        }
        // youtube.com has its own hover controls on the video: no dimming
        // there; the visualiser always stays as bright as the video
        // dims once the pointer leaves (about 1 s), lights up at once
        // when it comes back
        if (want) this._dimK = 1;
        else this._dimK = Math.max(0, (this._dimK ?? 0) - dt * 1.0);
        const dk = this._dimK;
        const dim = ytv || this._dimOn === false ? 255 : Math.round(120 + 135 * dk * dk * (3 - 2 * dk));
        for (const a of [this._canvasBar, this._cTitleBox])
            if (a.opacity !== dim) a.opacity = dim;
        if (want) this._pill.add_style_class_name('ytmusic-canvas-hot');
        else this._pill.remove_style_class_name('ytmusic-canvas-hot');
    }

    // Frosted edges on the pill's video while hovered: the same outline the
    // video's shader draws (video.js, canvas mode), melting into the tail.
    _readLook() {
        this._glassOn = this._settings.get_boolean('glass');
        this._dimOn = this._settings.get_boolean('dim-controls');
        if (this._pillDrops) this._pillDrops.overClear = !this._dimOn;
        // the plain pill gets the glass finish too (no rain there): its
        // buttons, the title and the poster each a small pane of glass
        if (this._glassOn) this._pillContent?.add_style_class_name('ytmusic-glass');
        else this._pillContent?.remove_style_class_name('ytmusic-glass');
        this._dropsOn = this._settings.get_boolean('condensation');
        this._rainGrow = this._settings.get_string('rain-strength');
    }

    _stepPillFrost(canvas) {
        const v = this._pillVideo;
        // the normal pill's condensation (while a song is loaded and playing:
        // drops stop with the music, the pill's clock sleeps then)
        const ph = this._pill.height || 28;
        const pR = cornerExt(pillRadius(ph), ph);
        // no rain on the plain pill (no video): too small to read as rain
        this._smallDrops.update(false && this._dropsOn && !canvas && !this._canvasShown && !!this._player?.metadata,
            { r: [pR, pR, pR, pR], pad: true, grow: this._rainGrow, amount: 0.8, unit: 130 * (St.ThemeContext.get_for_stage(global.stage).scale_factor || 1) });
        if (!canvas) { this._pillFrost.update(0, null); this._pillDrops.update(false, null); return; }
        const h = this._pill.height || 28;
        const sp = v._split;
        const R = cornerExt(pillRadius(h), h);
        const lead = (sp?.L ?? 0) > 0;
        const tail = sp && sp.W > sp.L + sp.vw + 0.5;
        const r = !sp || !tail ? [lead ? 0 : R, R, R, lead ? 0 : R] : (lead ? [0, 0, 0, 0] : [R, 0, 0, R]);
        const sf = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
        // the rain covers the whole pill (the video and the glowing tail
        // beside it are one pane of glass)
        const pw = this._pill.width || 0;
        const PR = cornerExt(pillRadius(h), h, pw || Infinity);
        this._pillDrops.update(this._dropsOn, {
            r: [PR, PR, PR, PR], full: true, vx0: sp?.L ?? 0, vw: sp?.vw ?? pw, pad: true,
            amount: 0.9, unit: 130 * sf, grow: this._rainGrow,
        });
        this._pillFrost.update(this._glassOn ? this._closeK : 0, {
            r, fadeR: tail ? sp?.fade ?? 0 : 0, fadeL: lead ? sp.fadeL ?? 0 : 0, pad: true,
            band: Math.max(4 * sf, Math.min(11 * sf, h * 0.11)),
            blur: Math.round(6 * sf),
        });
    }

    // The full visualiser: filled bars across the whole pill, rising from the
    // bottom in the song's colours, peak caps on top, a flash on every beat.
    _paintFullViz(area) {
        const cr = area.get_context();
        try {
            clearCr(cr);
            const [w, h] = area.get_surface_size();
            if (w < 20 || h < 8) return;
            const B = this._beat, n = B.lv.length;
            if (!n) return;
            const pal = this._bgPal ?? this._palette ?? DEFAULT_PALETTE;
            const c0 = vivid(pal[0], 0.58), c1 = vivid(pal[1] ?? pal[0], 0.7);
            const R = pillRadius(h);
            squirclePath(cr, 0.5, 0.5, w - 1, h - 1, R);
            cr.clip();
            const k = this._beatLive() ? Math.min(1, B.kick * this._fxCfg.strength) : 0;
            // the beat: a soft light rising from the bottom edge
            if (k > 0.02) {
                const gl = new Cairo.LinearGradient(0, h, 0, 0);
                gl.addColorStopRGBA(0, c0[0] / 255, c0[1] / 255, c0[2] / 255, 0.34 * k);
                gl.addColorStopRGBA(0.7, c0[0] / 255, c0[1] / 255, c0[2] / 255, 0);
                cr.setSource(gl);
                cr.paint();
            }
            // fewer, wider bars; strong at the bottom and fading out towards
            // the top, so the title over them stays easy to read
            const step = w / n, bw = Math.max(2, step * 0.58), r = Math.min(bw / 2, 3);
            const lift = 1 + 0.35 * k;
            const g = new Cairo.LinearGradient(0, h, 0, 0);
            g.addColorStopRGBA(0, c0[0] / 255, c0[1] / 255, c0[2] / 255, Math.min(0.85, 0.62 * lift));
            g.addColorStopRGBA(0.55, c1[0] / 255, c1[1] / 255, c1[2] / 255, Math.min(0.6, 0.34 * lift));
            g.addColorStopRGBA(1, 1, 1, 1, 0.12 * lift);
            cr.setSource(g);
            const floor = 0.08;         // always a little filled, even in a quiet bit
            const top = v => h - Math.max(2, (floor + (1 - floor) * v) * h * 0.9);
            for (let i = 0; i < n; i++) {
                const x = i * step + (step - bw) / 2, y = top(B.lv[i]);
                cr.newSubPath();
                cr.arc(x + r, y + r, r, Math.PI, 1.5 * Math.PI);
                cr.arc(x + bw - r, y + r, r, 1.5 * Math.PI, 2 * Math.PI);
                cr.lineTo(x + bw, h);
                cr.lineTo(x, h);
                cr.closePath();
            }
            cr.fill();
            // peak marks only where a bar has just dropped away from them
            cr.setSourceRGBA(1, 1, 1, 0.32);
            for (let i = 0; i < n; i++) {
                if (B.pk[i] < 0.12 || B.pk[i] - B.lv[i] < 0.06) continue;
                cr.rectangle(i * step + (step - bw) / 2, top(B.pk[i]) - 2, bw, 1);
            }
            cr.fill();
        } catch (e) {
            if (!this._fvErr) console.error('ytmusic: full visualiser draw error:', e.message);
            this._fvErr = true;
        } finally {
            cr.$dispose();
        }
    }

    // ---- animation loop -------------------------------------------------------

    // The loop runs on the screen's own frame clock (a timeline on the top bar),
    // so every update lands on a refresh: a free-running GLib timer drifts
    // against the refresh and judders, most of all on a mirrored second screen.
    // Every other refresh at 60 Hz (steady ~30 fps). A slow watchdog keeps it
    // going if the bar is momentarily on no screen (no frame clock).
    // The loop: a plain ~30 Hz timer. A running Clutter.Timeline makes the
    // whole shell compose a frame at EVERY refresh (60/s) even when nothing
    // changed; that alone was ~25% of gnome-shell's CPU. The frame-clock
    // timeline runs only while the Chrome tab's own frames are on show (they
    // need every refresh for their jitter buffer); stream frames go to the
    // screen by themselves.
    _wake() {
        if (this._frameTimer) return;
        this._lastTickUs = GLib.get_monotonic_time();
        if (!this._frameLine) {
            this._frameLine = new Clutter.Timeline({ actor: Main.panel, duration: 1000, repeat_count: -1 });
            this._frameLine.connect('new-frame', () => this._step(false));
        }
        this._frameTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FRAME_MS, () => {
            this._step(true);
            return this._frameTimer ? GLib.SOURCE_CONTINUE : GLib.SOURCE_REMOVE;
        });
    }

    _step(timer) {
        if (!this._frameTimer) return;
        const tabLive = !!(this._video?.live && !this._video.streaming);
        if (tabLive !== this._frameLine.is_playing()) {
            if (tabLive) this._frameLine.start();
            else this._frameLine.stop();
        }
        const gap = GLib.get_monotonic_time() - this._lastTickUs;
        // timeline ticks (tab video) run at every refresh; timer ticks are
        // skipped then, unless the timeline has gone quiet (no screen)
        const min = tabLive ? (timer ? 120000 : 4000) : FRAME_MS * 1000 - 9000;
        if (gap < min) return;
        if (!this._frame()) this._sleep();
    }

    // Video mode: whether the pill stays the video. It does while the song
    // plays or is paused, and between songs while the next song's video is
    // still coming (its cover shows meanwhile); it goes back to the normal
    // pill only when a song turns out to have no video, or playback stops.
    // a youtube.com tab is playing (not YT Music): the pill is a video player
    _isYT() {
        return this._siteNow === 'yt' && GLib.get_monotonic_time() - this._lastQueueAt < 15e6;
    }

    _canvasKeep(vid, now) {
        const st = this._player?.playbackStatus;
        // video switched off: the cover stands in for a moment, then the pill shrinks
        if (!this._config.playVideo && now < (this._coverOutUntil ?? 0) && this._song) return true;
        if (!this._config.playVideo || !this._song || (this._podcast && !this._isYT()) ||
            (st !== 'Playing' && st !== 'Paused')) {
            this._canvasSeenAt = 0;
            return false;
        }
        // paused: the video stays up, frozen on the paused picture (the player
        // keeps its last frame; after a long pause it lets go and the pill
        // goes back to normal by itself)
        if (vid) { this._canvasSeenAt = now; return true; }
        if (this._video.videoReadiness(songKey(this._song.title, this._song.artist)) === 'none') return false;
        if (this._canvasSeenAt) return now - this._canvasSeenAt < (VIDEO_HOLD_S + 8) * 1e6;
        // the video is on its way (switched on, or a new song): the pill grows
        // at once and the song's cover holds the place until the video plays
        if (!this._pillVideo?._art) return false;
        if (!this._coverWaitAt) this._coverWaitAt = now;
        return now - this._coverWaitAt < (VIDEO_HOLD_S + 8) * 1e6;
    }

    // The video pill's measures at pill height ph (no side effects): the
    // layout below uses them, and Maximum uses them to find how tall the bar
    // can grow while the pill still ends before the clock.
    _canvasMetrics(ph, yt) {
        const cl = (v, a, b) => Math.round(Math.max(a, Math.min(b, v)));
        const slim = false;
        const vw = Math.round(ph * CANVAS_ASPECT * (yt ? 1 : VIDEO_STRETCH));
        // compact tail: just the buttons + small visualiser (the title is on the video)
        // exactly the buttons + visualiser wide: the pill ends right after
        // them (same sizes as set below in the styling block)
        const tailW = () => {
            const ic = cl(ph * 0.13, 12, 17);
            const pS = cl(ph * 0.035, 2, 8), pB = cl(ph * 0.05, 2, 8);
            // float, prev, next + the bigger play, and the gaps between the four
            const btns = 3 * (ic + 2 * pS) + (ic + 4 + 2 * pB) + 3 * cl(ph * 0.025, 0, 6);
            const g = cl(ph * 0.06, 4, 10);
            const pr = cl(Math.max(ph * 0.08, pillRadius(ph) * 0.6), 6, 16);
            return g + btns + g + cl(ph * 0.42, 22, 44) + pr;
        };
        // the soft edges the video used to have (they faded ~35% of the
        // picture on each side away): kept only to measure how much glow the
        // eye saw there, so the pill can grow by that much instead
        const refl = this._config.tailStyle === 'reflection';
        const oldFade = yt ? 0 : refl ? cl(vw * 0.36, 20, 108) : cl(vw * 0.3, 20, 72);
        const oldLeadFade = yt ? 0 : cl(ph * 0.6, 24, 72);
        // short soft edges now (~14%): most of the picture stays fully clear
        const fade = yt ? 0 : cl(vw * 0.22, 24, 64);    // long enough to soften gradually into the glow
        // music: a short glowing lead-in left of the video, its edge soft
        // like the right one (youtube.com keeps the video flush: it is the point)
        const lead0 = yt ? 0 : cl(ph * 0.3, 14, 40);
        // the left blur in the glow starts at 1.6·lead: the video's fade must
        // reach past it, or the frame's dark edge column shows as a line
        const leadFade = yt ? 0 : Math.max(cl(vw * 0.18, 20, 52), Math.round(lead0 * 0.6) + 6);
        // the pill grows by what the fades gave back, on each side: the
        // reflection / lead-in glow keep the same visible length as before,
        // and the video sits between them whole
        const growR = Math.max(0, oldFade - fade);
        const lead = lead0 + Math.max(0, oldLeadFade - leadFade);
        const ext = yt ? 0 : tailW() + growR;
        return { slim, vw, fade, lead, leadFade, growR, ext, width: lead + vw + ext };
    }

    // Width (device px, like the layout) from the pill's left end to just short of the clock,
    // or 0 when unknown (pill on the right side / no clock). Measured at most
    // once a second: the clock stays centred, the pill's left end is fixed.
    _clockRoom() {
        const now = GLib.get_monotonic_time();
        if (this._roomAt && now - this._roomAt < 1000000) return this._room;
        this._roomAt = now;
        this._room = 0;
        try {
            const clock = Main.panel.statusArea.dateMenu;
            if (!clock?.visible || this._settings?.get_string?.('panel-position') === 'right') return 0;
            const [cx] = clock.get_transformed_position();
            const [px] = this._pill.get_transformed_position();
            const sf = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
            if (cx > px) this._room = Math.max(0, Math.floor(cx - px - 14 * sf));
        } catch (_e) {}
        return this._room;
    }

    // The pill as a music player (YT Music and youtube.com alike): the
    // video on the left, a little wider than 16:9 (cut evenly at the top and
    // bottom), its bottom going soft and its right edge melting into a tail
    // that glows with the video's own colours, slowly shifting. Nothing is
    // ever drawn over the video: the tail holds a row with a small
    // visualiser and the buttons, the rolling title + artist under it, and
    // the progress line along the bottom.
    _layoutCanvas(ph, dt) {
        const cl = (v, a, b) => Math.round(Math.max(a, Math.min(b, v)));
        const yt = this._isYT();
        // youtube.com = watching while working: the video is the point. It
        // gets the pill (whole 16:9 picture, nothing cut), with only a thin
        // strip for play/pause; title + prev/next appear while the mouse is
        // on the pill (the pill widens beside the video, never over it).
        const { slim, vw, fade, lead, leadFade, growR, ext } = this._canvasMetrics(ph, yt);
        const target = lead + vw + ext;
        this._cvW = this._cvW > 0 ? this._cvW + (target - this._cvW) * Math.min(1, dt * 9) : target;
        if (Math.abs(target - this._cvW) < 0.5) this._cvW = target;
        const W = Math.round(this._cvW);
        if (this._pill.width !== W) this._pill.width = W;
        this._pillVideo.setSplit(vw, fade, W, lead, leadFade);
        if (this._canvasBar.visible === yt) this._canvasBar.visible = !yt;
        if (this._cTitleBox.visible === yt) this._cTitleBox.visible = !yt;
        if (this._viz.visible === yt) this._viz.visible = !yt;
        if (this._ytOverlay.visible !== yt) this._ytOverlay.visible = yt;
        if (yt) {
            this._cvYT = true;
            this._cvVW = vw;
            this._pill.add_style_class_name('ytmusic-canvas-yt');
            const k2 = `yt|${ph}`;
            if (k2 !== this._cvKey) {
                this._cvKey = k2;
                const icon = cl(ph * 0.12, 14, 22), pad = cl(ph * 0.04, 3, 8);
                this._yPlay.child.icon_size = icon;
                this._yPlay.set_style(`padding: ${pad}px; border-radius: ${Math.round((icon + pad * 2) * 0.3)}px;`);
                const fi = Math.round(icon * 0.8);
                this._yFloat.child.icon_size = fi;
                this._yFloat.set_style(`padding: ${pad}px; border-radius: ${Math.round((fi + pad * 2) * 0.3)}px;`);
                // clear of the resize grip in the corner
                this._yTime.set_style(`font-size: ${cl(ph * 0.075, 10, 14)}px; margin-right: ${Math.max(14, Math.min(20, Math.round(ph / (St.ThemeContext.get_for_stage(global.stage).scale_factor || 1) * 0.13))) + 4}px;`);
                this._yTitle.set_style(`font-size: ${cl(ph * 0.085, 11, 15)}px;`);
                this._ytOverlay.set_style(`padding: 0 ${cl(ph * 0.05, 6, 14)}px ${cl(ph * 0.1, 10, 22)}px; spacing: ${cl(ph * 0.04, 4, 10)}px;`);
            }
            return;
        }
        const key = `${ph}x${vw}|${yt}|${slim}|${lead}|${growR}`;
        if (key === this._cvKey) return;
        this._cvKey = key;
        this._cvYT = yt;
        this._cvSlim = slim;
        this._cvVW = lead + vw;
        this._cvFade = fade;
        const R = pillRadius(ph);
        const tall = ph >= 56;
        this._cvProgH = cl(ph * 0.025, 2, 4);
        const padR = cl(Math.max(ph * 0.08, R * 0.6), 6, 16);
        const gap = cl(ph * 0.06, 4, 10);
        const padT = tall ? cl(ph * 0.08, 4, 12) : 0;
        // room under the title for the progress line
        this._cvProgY = tall ? cl(ph * 0.085, 5, 11) : cl(ph * 0.08, 3, 6);
        const padB = this._cvProgY + this._cvProgH + (tall ? cl(ph * 0.035, 2, 5) : 1);
        // small title (it rolls when it does not fit), buttons in its row
        const font = cl(ph * 0.105, 11, 14);
        const afont = cl(ph * 0.08, 9, 11);
        const icon = cl(ph * 0.13, 12, 17);
        // margins go in the inline style: St resets margin_left to the CSS
        // margin (0) whenever a widget's style is recomputed
        // the extra tail length sits right after the video (the reflection
        // shows there as before); buttons + visualiser move along with it
        this._viz.set_style(`margin-left: ${lead + vw + growR}px;`);
        const barML = lead + vw + growR + gap;
        // youtube.com: no visualiser (that is the music look). Music: a small
        // one right of the buttons, about one button tall.
        const viz = !yt && !slim;
        this._vizSlot.visible = viz;
        this._vizSlot.width = cl(ph * 0.42, 22, 44);
        this._vizSlot.height = cl(icon + 10, 16, 30);
        this._cText.y_align = Clutter.ActorAlign.END;
        // title along the bottom: from the pill's LEFT edge (over the lead-in
        // glow, clear of the rounded corner) to just short of the video's
        // right fade
        const tPad = cl(ph * 0.06, 4, 10);
        // (+3 px: the artist line, lower down, sat too near the bottom curve;
        // title and artist move in together so they still start level)
        const tLeft = cl(R * 0.8, 6, 14) + 3;
        this._cText.width = Math.max(20, lead + vw - fade * 0.5 - tLeft - tPad);
        this._cTitleBox.set_style(`margin-left: ${tLeft}px; padding-bottom: ${cl(ph * 0.07, 3, 10)}px;`);
        // everything packed at the bottom: [title | buttons | viz] with the
        // short timeline right under the buttons, the artist beside it
        this._cRow.y_align = slim ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.END;
        this._canvasCtl.y_align = Clutter.ActorAlign.CENTER;
        this._canvasBar.set_style(`margin-left: ${barML}px; padding: ${padT}px ${padR}px ${padB}px 0; spacing: ${cl(ph * 0.03, 2, 6)}px;`);
        this._cRow.set_style(`spacing: ${gap}px;`);
        if (yt) this._pill.add_style_class_name('ytmusic-canvas-yt');
        else this._pill.remove_style_class_name('ytmusic-canvas-yt');
        this._marqueeArtist.visible = tall;
        this._marquee.set_style(`font-size: ${font}px;`);
        const amt = cl(ph * 0.01, 0, 3);
        this._marqueeArtist.set_style(`font-size: ${afont}px; margin-top: ${amt}px;`);
        // the title sits on the buttons' centre line, the artist hangs under
        // it (centring title + artist as one block put the title too high)
        const ah = tall ? this._marqueeArtist.get_preferred_height(-1)[1] || Math.round(afont * 1.3) : 0;
        void ah;
        this._cText.translation_y = 0;
        this._canvasCtl.set_style(`spacing: ${cl(ph * 0.025, 0, 6)}px;`);
        for (const b of [this._cFloat, this._cPrev, this._cPlay, this._cNext]) {
            const big = b === this._cPlay;
            const sz = big ? icon + 4 : icon;
            b.child.icon_size = sz;
            const pad = cl(ph * (big ? 0.05 : 0.035), 2, 8);
            b.set_style(`padding: ${pad}px; border-radius: ${Math.round((sz + pad * 2) * 0.3)}px;`);
        }
        this._cFloat.visible = !slim;
        this._cPrev.visible = !slim;
        this._cNext.visible = !slim;
        this._cText.visible = !slim;
        this._canvasCtl.x_expand = slim;
        this._canvasCtl.x_align = slim ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.START;
        if (slim) this._canvasBar.set_style(`margin-left: ${barML}px; padding: 0 ${cl(ph * 0.04, 2, 6)}px 0 0;`);
    }

    // Visualiser: the song's 8 bands spread over the bars (more bars for the
    // lows), quick to rise, slow to fall, with peak caps that hang a moment.
    _stepViz(dt, playing, V = this._vz, w = null) {
        if (w === null) {
            this._measureVizZone();
            w = this._vizZone?.w || 0;
        }
        const n = Math.max(5, Math.min(10, Math.floor(w / 4)));
        if (V.lv.length !== n) { V.lv = new Array(n).fill(0); V.pk = new Array(n).fill(0); V.hold = new Array(n).fill(0); }
        // no live levels (no tab, sound reading off or not working): the same
        // gentle stand-in motion as the full visualiser, never dead bars
        V.t += dt;
        const raw = this._beatLive() ? this._bands.v : this._fakeBands(V.t);
        // auto range per band: each band keeps its own recent loudest (falls
        // back over ~4 s) and quietest (rises over ~3 s) level, and the bars
        // show where the band is between them. A loud or bass-heavy song no
        // longer pins every bar to the top; a quiet one still moves.
        if (!V.hi) { V.hi = new Array(8).fill(0.3); V.lo = new Array(8).fill(0); }
        const b = [];
        for (let i = 0; i < 8; i++) {
            const x = raw[i] ?? 0;
            if (playing) {
                V.hi[i] = x > V.hi[i] ? V.hi[i] + (x - V.hi[i]) * Math.min(1, dt * 12) : V.hi[i] - (V.hi[i] - x) * Math.min(1, dt * 0.25);
                V.lo[i] = x < V.lo[i] ? V.lo[i] + (x - V.lo[i]) * Math.min(1, dt * 8) : V.lo[i] + (x - V.lo[i]) * Math.min(1, dt * 0.3);
            }
            const span = Math.max(0.12, V.hi[i] - V.lo[i]);
            // a touch of headroom so only real peaks reach the top
            b.push(Math.max(0, Math.min(1, (x - V.lo[i]) / (span * 1.12))));
        }
        const band = x => {
            const p = Math.pow(x, 0.85) * 7, i = Math.floor(p), f = p - i;
            const k = (1 - Math.cos(f * Math.PI)) / 2;
            return (b[i] ?? 0) * (1 - k) + (b[Math.min(7, i + 1)] ?? 0) * k;
        };
        for (let i = 0; i < n; i++) {
            let v = playing ? band(i / (n - 1)) : 0;
            // a little life between neighbours, so bars are not flat steps
            v *= 0.82 + 0.18 * Math.sin(i * 2.3 + V.t * (4 + (i % 3)));
            // the boom: every bass hit kicks the bars (most of all the low ones)
            if (playing && this._beatLive()) v += this._beat.kick * this._fxCfg.strength * 0.4 * (1 - i / Math.max(1, n));
            v = Math.max(0, Math.min(1, v));
            V.lv[i] += (v - V.lv[i]) * Math.min(1, dt * (v > V.lv[i] ? 30 : 7));
            if (V.lv[i] >= V.pk[i]) { V.pk[i] = V.lv[i]; V.hold[i] = 0.32; }
            else if ((V.hold[i] -= dt) < 0) V.pk[i] = Math.max(V.lv[i], V.pk[i] - dt * 0.75);
        }
        const bass = playing ? ((b[0] ?? 0) + (b[1] ?? 0)) / 2 : 0;
        V.bass += (bass - V.bass) * Math.min(1, dt * (bass > V.bass ? 18 : 5));
    }

    // The tail's drawing (the video is never under it): the visualiser in
    // its slot beside the buttons, bars mirrored round a centre line, and
    // the progress line along the bottom.
    _paintViz(area) {
        const cr = area.get_context();
        try {
            const [w, h] = area.get_surface_size();
            if (w < 20 || h < 10) return;
            const V = this._vz;
            const pal = this._palette ?? DEFAULT_PALETTE;
            const acc = vivid(pal[0]), acc2 = vivid(pal[1] ?? pal[0], 0.48);
            const R = pillRadius(h);
            const gap = Math.max(0, this._canvasBar.margin_left - this._viz.margin_left);
            const right = Math.max(R * 0.6, 6);
            const z = this._vizZone;
            this._drawMirrorBars(cr, V, z, acc, acc2);
            // the progress line under the title (youtube.com: on the video instead)
            if (this._cvYT) return;
            const progH = this._cvProgH ?? 2;
            const len = this._player?.metadata?.length || 0;
            const pos = this._player?.isPlaying ? this._posEst ?? 0 : this._player?.position ?? 0;
            const pr = len > 0 ? Math.max(0, Math.min(1, pos / len)) : 0;
            const sp = this._progSpan;
            const px0 = sp ? sp[0] + progH : gap, px1 = sp ? Math.min(w - right, sp[1] - progH) : w - right;
            const py = h - (this._cvProgY ?? 6);
            cr.setLineCap(Cairo.LineCap.ROUND);
            cr.setLineWidth(progH);
            cr.setSourceRGBA(1, 1, 1, 0.16);
            cr.moveTo(px0, py); cr.lineTo(px1, py); cr.stroke();
            if (len > 0) {
                const hx = px0 + (px1 - px0) * pr;
                if (this._cvYT) cr.setSourceRGBA(1, 0, 0.2, 1);
                else {
                    const pg = new Cairo.LinearGradient(px0, 0, Math.max(px0 + 1, hx), 0);
                    pg.addColorStopRGBA(0, acc2[0] / 255, acc2[1] / 255, acc2[2] / 255, 1);
                    pg.addColorStopRGBA(1, acc[0] / 255, acc[1] / 255, acc[2] / 255, 1);
                    cr.setSource(pg);
                }
                cr.moveTo(px0, py); cr.lineTo(Math.max(px0 + 0.1, hx), py); cr.stroke();
                cr.setSourceRGBA(1, 1, 1, 1);
                cr.arc(hx, py, progH * (1.15 + 0.5 * V.bass), 0, 2 * Math.PI); cr.fill();
            }
        } catch (e) {
            if (!this._vizErr) console.error('ytmusic: visualiser draw error:', e.message);
            this._vizErr = true;
        } finally {
            cr.$dispose();
        }
    }

    // the visualiser's bars, mirrored round a centre line, peak dots above
    // and below (the video pill's tail and the compact pill share it)
    _drawMirrorBars(cr, V, z, acc, acc2) {
        const n = V.lv.length;
        if (!z || !n || z.w < 16 || z.h < 8) return;
        const step = z.w / n, bw = Math.max(1.5, step * 0.5);
        const cy = z.y + z.h / 2, maxH = z.h / 2;
        const g = new Cairo.LinearGradient(0, z.y, 0, z.y + z.h);
        g.addColorStopRGBA(0, acc2[0] / 255, acc2[1] / 255, acc2[2] / 255, 0.8);
        g.addColorStopRGBA(0.5, 1, 1, 1, 0.95);
        g.addColorStopRGBA(1, acc[0] / 255, acc[1] / 255, acc[2] / 255, 0.8);
        cr.setSource(g);
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.setLineWidth(bw);
        for (let i = 0; i < n; i++) {
            const x = z.x + i * step + step / 2;
            const hh = Math.max(0.6, V.lv[i] * maxH - bw / 2);
            cr.moveTo(x, cy - hh); cr.lineTo(x, cy + hh);
        }
        cr.stroke();
        cr.setSourceRGBA(1, 1, 1, 0.5);
        cr.setLineWidth(Math.max(1, bw * 0.8));
        for (let i = 0; i < n; i++) {
            if (V.pk[i] < 0.06) continue;
            const x = z.x + i * step + step / 2, y = V.pk[i] * maxH + 1.5;
            cr.moveTo(x, cy - y); cr.lineTo(x, cy - y + 0.1);
            cr.moveTo(x, cy + y); cr.lineTo(x, cy + y + 0.1);
        }
        cr.stroke();
    }

    // the compact visualiser in the normal pill
    _paintMiniViz(area) {
        const cr = area.get_context();
        try {
            clearCr(cr);
            const [w, h] = area.get_surface_size();
            const pal = this._bgPal ?? this._palette ?? DEFAULT_PALETTE;
            const acc = vivid(pal[0]), acc2 = vivid(pal[1] ?? pal[0], 0.48);
            this._drawMirrorBars(cr, this._vzMini, { x: 0, y: h * 0.16, w, h: h * 0.68 }, acc, acc2);
        } catch (e) {
            if (!this._miniErr) console.error('ytmusic: compact visualiser draw error:', e.message);
            this._miniErr = true;
        } finally {
            cr.$dispose();
        }
    }

    // where the visualiser goes inside _viz: the slot left of the buttons
    _measureVizZone() {
        // the timeline runs from the first visible button (float) to the end
        // of the visualiser (or of the buttons when there is none)
        this._progSpan = null;
        const [vx0] = this._viz.get_transformed_position();
        const first = [this._cFloat, this._cPrev, this._cPlay, this._cNext].find(b => b.visible);
        const last = this._vizSlot.visible ? this._vizSlot : this._canvasCtl;
        if (first && this._canvasCtl.visible) {
            const [fx] = first.get_transformed_position();
            const [lx] = last.get_transformed_position();
            const a = fx - vx0, b = lx - vx0 + last.width;
            if (b - a > 20) this._progSpan = [a, b];
        }
        if (!this._vizSlot.visible) { this._vizZone = null; return; }
        // screen positions: the slot can sit at any depth of boxes, and the
        // bars must never land over the video
        const [sx, sy] = this._vizSlot.get_transformed_position();
        const [vx, vy] = this._viz.get_transformed_position();
        const w = this._vizSlot.width, h = this._vizSlot.height;
        const x = sx - vx;
        // x is relative to the visualiser layer, which already starts
        // right after the video: anything left of 0 would be over it
        if (!(w > 8) || !(h > 8) || x < 0) { this._vizZone = null; return; }
        this._vizZone = { x, y: sy - vy, w, h };
    }

    // Song position (us) on the monotonic clock. The player's own position
    // arrives once a second and a bit late; snapping to it made the estimate
    // jump back and forth, and every jump made the video seek (and freeze).
    // Small differences are eased in; only a real jump (seek) snaps.
    _trackPos(playing) {
        const now = GLib.get_monotonic_time();
        // anchor moved up to now (it runs while playing, holds when paused)
        if (this._posPlaying) this._posA = (this._posA ?? 0) + (now - this._posAt);
        this._posAt = now;
        this._posPlaying = playing;
        const pos = this._player?.position ?? 0;
        if (pos !== this._lastPos) {
            this._lastPos = pos;
            const err = pos - (this._posA ?? 0);
            if (!playing || this._posA === undefined || Math.abs(err) > 700000) this._posA = pos;
            else this._posA += err * 0.25;
        }
        this._posEst = this._posA;
    }

    _sleep() {
        this._frameLine?.stop();
        if (this._frameTimer) GLib.source_remove(this._frameTimer);
        this._frameTimer = 0;
    }

    _frame() {
        const now = GLib.get_monotonic_time();
        const dt = Math.min(0.1, (now - this._lastTickUs) / 1e6);
        this._lastTickUs = now;
        const playing = !!this._player?.isPlaying;
        const live = this._beatLive();

        if (this._hold && now > this._hold.until) this._releaseHold();      // waited long enough
        this._card.equalizer.decay?.(dt);

        // the song's own video: kept where the song is (a livestream plays at its live point)
        const vidOn = this._config.playVideo;
        if (vidOn) {
            this._trackPos(playing);
            const len = (this._player?.metadata?.length || 0) / 1e6;
            this._video.tickStream((this._posEst ?? 0) / 1e6, len, playing);
            // the last 45 s of a song: get the next song's video ready (opening seconds downloaded)
            const n = this._nextSong;
            if (playing && n && !this._podcast && len > 60 &&
                len - (this._posEst ?? 0) / 1e6 < 45 && songKey(n.title, n.artist) !== songKey(this._song?.title, this._song?.artist))
                this._video.prefetch(songKey(n.title, n.artist), n.title, n.artist).catch(() => {});
            this._video.tickLive();
        }
        const vid = vidOn && this._video.showing;
        if (vid !== this._menuStage) this._syncMenu();
        const popup = vid && this.menu.isOpen;
        this._videoColours(dt, vid);
        if (this._hold?.video) {
            const r = !this._song || !vidOn ? 'none' : this._video.videoReadiness(songKey(this._song.title, this._song.artist));
            if (r !== 'wait') this._releaseHold();
        }
        // the pill stays the video through pauses and song changes (no
        // shrinking and growing again between songs)
        // the video goes either into the pill or into the floating window
        const keep = this._canvasKeep(vid, now);
        const floatMode = this._config.videoPlace === 'float';
        // paused (by you, not while a new song waits for its video): after a
        // moment the bar goes back to the normal pill; play grows it again
        if (this._player?.playbackStatus === 'Paused' && !this._hold) this._pausedAt ||= now;
        else this._pausedAt = 0;
        // a setting (Preferences, Video): some like the video to stay up on
        // the paused picture, in the top bar and in the floating window
        const pausedLong = this._pausedAt > 0 && now - this._pausedAt > 1e6
            && this._settings.get_boolean('float-hide-paused');
        this._canvasOn = keep && !floatMode && !pausedLong;
        const floatHide = pausedLong;
        const floatOn = this._float.update(dt, keep && floatMode && vid && !floatHide);
        this._popupVideo.update(dt, popup);
        if (popup) this._popupStage.queue_repaint();

        // the bar + pill grow taller for the video, then the pill becomes it
        this._growPanel(this._canvasOn);
        // the shrink was cut short (its onComplete never ran): finish it here
        if (!this._panelGrown && this._panelBaseH && !Main.panel.get_transition('height')) this._panelNormal();
        if (this._panelBaseH) {
            if (!this._pillNatH) this._pillNatH = this._pill.height || 24;
            const progH = this._canvasShown ? 0 : this._panelProgress.height || 0;
            const room = this._panelGrown ? this._ambRoom() * St.ThemeContext.get_for_stage(global.stage).scale_factor : 0;
            const ph = Math.round(Math.max(this._pillNatH, Main.panel.height - progH - 6 - 2 * room));
            if (this._pill.height !== ph) this._pill.height = ph;
        }
        // Video: the pill is the video (see _layoutCanvas).
        const canvas = this._canvasOn && this._panelGrown;
        const layoutKey = canvas ? 'canvas' : '';
        if (layoutKey !== this._layoutKey) {
            this._layoutKey = layoutKey;
            this._canvasShown = canvas;
            // the width glides from the normal pill's to the video's
            this._cvW = canvas ? this._pill.get_allocation_box().get_width() || 0 : 0;
            this._pillContent.visible = !canvas;
            this._canvasBar.visible = canvas;
            this._cTitleBox.visible = canvas && !this._cvYT;
            this._viz.visible = canvas;
            if (!canvas) { this._closeK = 0; this._cClose.visible = false; this._cClose.opacity = 0; this._cBright.visible = false; this._cBright.opacity = 0; this._cGrip.visible = false; this._cGrip.opacity = 0; }
            this._applyBright(canvas);
            if (!canvas) { this._ytOverlay.visible = false; this._ytOverlay.opacity = 0; this._ytK = 0; }
            // the video and its glow cover the whole pill: the normal background would peek out
            this._bg.visible = !canvas;
            this._panelProgress.visible = !canvas && !!this._player?.metadata;
            if (canvas) this._pill.add_style_class_name('ytmusic-canvas');
            else this._pill.remove_style_class_name('ytmusic-canvas');
            if (!canvas) { this._pill.width = -1; this._cvKey = null; this._pill.remove_style_class_name('ytmusic-canvas-yt'); }
            this._fxDirty = true;
            this._bgDirty = true;
        }
        if (canvas) this._layoutCanvas(this._pill.height || 28, dt);
        const len = this._player?.metadata?.length || 0;
        const pos = playing ? this._posEst ?? 0 : this._player?.position ?? 0;
        if (canvas) {
            this._stepViz(dt, playing);
            // the tail's light drifts slowly between the song's two colours
            const pal = this._palette ?? DEFAULT_PALETTE;
            this._ambT = (this._ambT ?? 0) + dt;
            const k = 0.5 + 0.5 * Math.sin(this._ambT * 0.42);
            this._pillVideo.setReflection(this._config.tailStyle === 'reflection');
            if (this._cvYT) this._pillVideo.setMood(0, [14, 14, 14]);
            else this._pillVideo.setMood(this._vz.bass, mix(mix(pal[0], pal[1] ?? pal[0], k), [0, 0, 0], 0.5).map(Math.round));
            // the tail is a Cairo surface (uploaded on every draw): 30 a second is plenty
            this._vizAcc = (this._vizAcc ?? 0) + dt;
            if (this._vizAcc >= 0.033) { this._vizAcc = 0; this._viz.queue_repaint(); }
        }
        const ytv = canvas && this._cvYT;
        if (ytv) {
            // controls show while the mouse is on the video (and when paused)
            const want = this.hover || !playing ? 1 : 0;
            this._ytK += (want - this._ytK) * Math.min(1, dt * (want ? 12 : 5));
            if (Math.abs(want - this._ytK) < 0.01) this._ytK = want;
            const op = Math.round(255 * this._ytK);
            if (this._ytOverlay.opacity !== op) this._ytOverlay.opacity = op;
            if (this._ytK > 0) {
                // a livestream has no length: just "LIVE"
                const t = len > 0 ? `${clock(pos / 1e6)} / ${clock(len / 1e6)}` : 'LIVE';
                if (this._yTime.text !== t) this._yTime.text = t;
                const ic = this._panelPlay.child.icon_name;
                if (this._yPlay.child.icon_name !== ic) this._yPlay.child.icon_name = ic;
            }
        } else this._ytK = 0;
        if (canvas) this._stepHover(dt, ytv);
        const yk = Math.round(this._ytK * 20) / 20;
        this._pillVideo.update(dt, canvas, !canvas ? null : ytv
            ? { scrim: 0.6 * yk, prog: len > 0 ? Math.max(0, Math.min(1, pos / len)) : -1, progH: Math.round(2 + 2 * yk), progColor: [255, 0, 51], vib: 0.06, con: 0.04, blurB: 0 }
            : { scrim: 0, prog: -1, progH: 0, vib: 0.3, con: 0.14, blurB: 0.18 });
        // a glitch in the glass/rain layers must never stop the video
        try { this._stepPillFrost(canvas); } catch (e) {
            if (!this._frostErr) { this._frostErr = true; console.warn('ytmusic: glass layer:', e.message); }
        }
        // ambient light around the pill, from the video's own colours
        this._ytAmbient.update(this._pill, pillRadius(this._pill.height || 28),
            canvas && this._config.ambient !== false && vidOn && playing && this._video.hasFrame);

        // the card's bars follow the real song when the beat link is live
        if (live && playing && this.menu.isOpen) this._card.equalizer.setLevels(this._bands.v, dt);

        // the full visualiser (normal pill) and the beat effects
        const fullViz = !this._canvasShown && this._fxCfg.visualizer === 'full' && !!this._player?.metadata;
        if (this._vizFull.visible !== fullViz) this._vizFull.visible = fullViz;
        const beatBusy = this._stepBeatFx(dt, playing);
        // the compact visualiser (normal pill): the video pill's bars
        const mini = !this._canvasShown && this._miniViz.visible && !!this._player?.metadata;
        let miniBusy = false;
        if (mini) {
            this._stepViz(dt, playing, this._vzMini, this._miniViz.width || 0);
            miniBusy = playing || this._vzMini.lv.some(v => v > 0.004) || this._vzMini.pk.some(v => v > 0.004);
            this._mvAcc = (this._mvAcc ?? 0) + dt;
            if (this._mvAcc >= 0.033 || !playing) { this._mvAcc = 0; this._miniViz.queue_repaint(); }
        }
        if (fullViz) {
            this._fvAcc = (this._fvAcc ?? 0) + dt;
            if (this._fvAcc >= 0.033) { this._fvAcc = 0; this._vizFull.queue_repaint(); }
        }

        // the normal pill's background: redrawn when its colours or size change
        const fading = this._stepBgPalette(dt);
        if (!this._canvasShown) {
            const bb = this._bg.get_allocation_box();
            const bk = `${Math.round(bb.get_width())}x${Math.round(bb.get_height())}`;
            if (bk !== this._bgSizeKey) { this._bgSizeKey = bk; this._bgDirty = true; }
            if (this._bgDirty || fading) { this._bgDirty = false; this._bg.queue_repaint(); }
        }
        // the edge layer is a Cairo surface: redraw it whenever the pill's size
        // changes (else the old, smaller drawing sits centred, its outline a
        // few px inside the video's real edge)
        const fb = this._fx.get_allocation_box();
        const fk = `${Math.round(fb.get_width())}x${Math.round(fb.get_height())}`;
        if (fk !== this._fxSizeKey) { this._fxSizeKey = fk; this._fxDirty = true; }
        if (this._fxDirty) { this._fxDirty = false; this._fx.queue_repaint(); }

        // keep running while anything moves, a video plays or is on its way
        return fading || (!this._panelGrown && this._panelBaseH > 0) || popup || this._panelGrown || vid ||
            (playing && vidOn && this._video.busy) || this._pillVideo.alpha > 0 || this._popupVideo.alpha > 0 ||
            !!this._hold || this._ytAmbient.visible || floatOn ||
            ((fullViz || this._fxCfg.glow || this._fxCfg.shake || this._fxCfg.pulse) && (playing || beatBusy)) ||
            miniBusy || (this._canvasShown && this._closeK !== (this.hover ? 1 : 0)) ||
            // water runs while the music plays
            ((this._smallDrops.visible || this._pillDrops.visible) && playing);
    }

    // The background colours fade to a new song's over 0.8 s.
    _stepBgPalette(dt) {
        if (!this._bgPalTo) return false;
        if (this._bgPalT >= 1) return false;
        this._bgPalT = Math.min(1, this._bgPalT + dt / 0.8);
        const t = this._bgPalT * this._bgPalT * (3 - 2 * this._bgPalT);
        this._bgPal = this._bgPalFrom.map((c, i) => c.map((v, k) => v + (this._bgPalTo[i][k] - v) * t));
        return true;
    }

    // The normal pill: a soft gradient in the song's colours and a quiet rim.
    _paintBack(area) {
        const cr = area.get_context();
        try {
            const [w, h] = area.get_surface_size();
            clearCr(cr);
            const pal = this._bgPal ?? this._palette ?? DEFAULT_PALETTE;
            if (w > 2 && h > 2) {
                const R = pillRadius(h);
                squirclePath(cr, 0.5, 0.5, w - 1, h - 1, R);
                const g = new Cairo.LinearGradient(0, 0, w, 0);
                const c0 = pal[0], c1 = pal[1] ?? pal[0];
                g.addColorStopRGBA(0, c0[0] / 255, c0[1] / 255, c0[2] / 255, 0.45);
                g.addColorStopRGBA(1, c1[0] / 255, c1[1] / 255, c1[2] / 255, 0.32);
                cr.setSource(g);
                cr.fillPreserve();
                const rim = mix(c0, [255, 255, 255], 0.35);
                cr.setSourceRGBA(rim[0] / 255, rim[1] / 255, rim[2] / 255, 0.5);
                cr.setLineWidth(1);
                cr.stroke();
            }
        } catch (e) {
            if (!this._bgErr) console.error('ytmusic: background draw error:', e.message);
            this._bgErr = true;
        }
        cr.$dispose();
    }

    _paintTop(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        try {
            clearCr(cr);
            this._paintLights(cr, w, h);
        } catch (e) {
            if (!this._lightErr) console.error('ytmusic: lights draw error:', e.message);
            this._lightErr = true;
        }
        cr.$dispose();
    }

    // Lights on the pill's own rounded outline: a quiet edge on the video,
    // and the hover glow on the normal pill.
    _paintLights(cr, w, h) {
        if (w < 8 || h < 8) return;
        const R = pillRadius(h);             // same outline as the pill background and the video
        // the beat: the pill's edge lights up in the song's colour
        const gk = this._glowK ?? 0;
        if (gk > 0.01) {
            const pal = (this._canvasShown ? null : this._bgPal) ?? this._palette ?? DEFAULT_PALETTE;
            const c = vivid(pal[0], 0.66).map(v => v / 255);
            const ring = inset => squirclePath(cr, inset, inset, w - 2 * inset, h - 2 * inset, Math.max(0, R - inset / 1.9));
            for (const [inset, lw, a] of [[4, 8, 0.12], [2.5, 5, 0.22], [1.2, 2.4, 0.45], [0.6, 1.2, 0.8]]) {
                ring(inset);
                cr.setSourceRGBA(c[0], c[1], c[2], a * gk);
                cr.setLineWidth(lw);
                cr.stroke();
            }
        }
        if (this._canvasShown) {
            // the video needs no made-up lights, only a quiet edge so the
            // pill's rounded outline reads against the black bar: a soft
            // inner glow in the song's colour, a thin glass line on it, and a
            // faint highlight along the top. A little brighter under the pointer.
            const ring = (inset) => squirclePath(cr, inset, inset, w - 2 * inset, h - 2 * inset, Math.max(0, R - inset / 1.9));
            const pal = this._palette ?? DEFAULT_PALETTE;
            const c = pal[0].map(v => (v + (255 - v) * 0.55) / 255);   // the song's colour, lightened
            const k = this.hover ? 1.12 : 1;
            if (!this._glassOn) {
                // glass off: just the plain edge
                ring(0.5);
                cr.setSourceRGBA(c[0], c[1], c[2], 0.14);
                cr.setLineWidth(1);
                cr.stroke();
                return;
            }
            // inner glow: two soft strokes just inside the edge
            for (const [inset, lw, a] of [[2.75, 4.5, 0.03], [1.9, 2.75, 0.045]]) {
                ring(inset);
                cr.setSourceRGBA(c[0], c[1], c[2], a * k);
                cr.setLineWidth(lw);
                cr.stroke();
            }
            // the edge itself
            ring(0.5);
            cr.setSourceRGBA(c[0], c[1], c[2], 0.12 * k);
            cr.setLineWidth(1);
            cr.stroke();
            // glass highlight: brighter along the top, fading down the sides
            ring(0.5);
            const hl = new Cairo.LinearGradient(0, 0, 0, h);
            hl.addColorStopRGBA(0, 1, 1, 1, 0.13 * k);
            hl.addColorStopRGBA(0.3, 1, 1, 1, 0.0);
            cr.setSource(hl);
            cr.setLineWidth(1);
            cr.stroke();
            // specular catch like Apple's glass: light from the top-left,
            // a softer one bottom-right (stronger under the pointer)
            ring(1);
            const sp = new Cairo.LinearGradient(0, 0, Math.min(w, h * 3), h);
            sp.addColorStopRGBA(0, 1, 1, 1, 0.22 * k);
            sp.addColorStopRGBA(0.35, 1, 1, 1, 0.0);
            cr.setSource(sp);
            cr.setLineWidth(1);
            cr.stroke();
            ring(1);
            const sp2 = new Cairo.LinearGradient(w, h, w - Math.min(w, h * 3), 0);
            sp2.addColorStopRGBA(0, 1, 1, 1, 0.12 * k);
            sp2.addColorStopRGBA(0.35, 1, 1, 1, 0.0);
            cr.setSource(sp2);
            cr.setLineWidth(1);
            cr.stroke();
            return;
        }
        // the normal pill: the same rounded outline as its background
        const ring = inset => squirclePath(cr, inset, inset, w - 2 * inset, h - 2 * inset, Math.max(0, R - inset / 1.9));
        const hv = this.hover ? 1 : 0;
        if (this._glassOn) {
            // glass: a sheen on the upper half, a bright specular catch
            // top-left and a softer one bottom-right, a faint inner glow in
            // the song's colour; a little brighter under the pointer
            const k = 1 + 0.35 * hv;
            cr.save();
            ring(0.5);
            cr.clip();
            const sh = new Cairo.LinearGradient(0, 0, 0, h);
            sh.addColorStopRGBA(0, 1, 1, 1, 0.13 * k);
            sh.addColorStopRGBA(0.45, 1, 1, 1, 0.03 * k);
            sh.addColorStopRGBA(0.55, 1, 1, 1, 0);
            sh.addColorStopRGBA(1, 1, 1, 1, 0.025 * k);
            cr.setSource(sh);
            cr.paint();
            cr.restore();
            const pal = this._bgPal ?? this._palette ?? DEFAULT_PALETTE;
            const c = pal[0].map(v => (v + (255 - v) * 0.55) / 255);
            ring(1.6);
            cr.setSourceRGBA(c[0], c[1], c[2], 0.07 * k);
            cr.setLineWidth(2.4);
            cr.stroke();
            ring(1);
            const sp = new Cairo.LinearGradient(0, 0, Math.min(w, h * 3), h);
            sp.addColorStopRGBA(0, 1, 1, 1, 0.42 * k);
            sp.addColorStopRGBA(0.4, 1, 1, 1, 0.0);
            cr.setSource(sp);
            cr.setLineWidth(1);
            cr.stroke();
            ring(1);
            const sp2 = new Cairo.LinearGradient(w, h, w - Math.min(w, h * 3), 0);
            sp2.addColorStopRGBA(0, 1, 1, 1, 0.2 * k);
            sp2.addColorStopRGBA(0.4, 1, 1, 1, 0.0);
            cr.setSource(sp2);
            cr.setLineWidth(1);
            cr.stroke();
            return;
        }
        // hover: a soft light on the pill's own shape (the top bar's own
        // round highlight is switched off in the stylesheet)
        if (hv) {
            cr.save();
            ring(0.5);
            cr.clip();
            const hg = new Cairo.LinearGradient(0, 0, 0, h);
            hg.addColorStopRGBA(0, 1, 1, 1, 0.1);
            hg.addColorStopRGBA(1, 1, 1, 1, 0.04);
            cr.setSource(hg);
            cr.paint();
            cr.restore();
            cr.setSourceRGBA(1, 1, 1, 0.28);
            cr.setLineWidth(1);
            ring(0.5);
            cr.stroke();
        }
    }

    // The pill's colours follow the video while it plays (a frame looked at
    // twice a second, colours eased toward it); the album art's again after.
    _videoColours(dt, showing) {
        this._palTick += dt;
        if (this._palTick < 0.5) return;
        this._palTick = 0;
        const target = showing && this._video.pixbuf ? paletteFromPixbuf(this._video.pixbuf) : this._artPalette;
        if (!target) return;
        if (!showing && !this._palFromVideo) return;      // art colours already on
        const cur = this._palette ?? DEFAULT_PALETTE;
        let diff = 0;
        const next = cur.map((c, i) => {
            const t = target[i] ?? target[0];
            return c.map((v, k) => {
                const nv = Math.round(v + (t[k] - v) * 0.4);
                diff = Math.max(diff, Math.abs(nv - v));
                return nv;
            });
        });
        if (diff >= 3) this._setPalette(next);
        else if (!showing) this._palFromVideo = false;      // back on the art's colours
        if (showing) this._palFromVideo = true;
    }

    // ---- settings / layout ------------------------------------------------------

    _applySettings() {
        const showLabel = this._settings.get_boolean('show-track-label');
        const showControls = this._settings.get_boolean('show-panel-controls');
        this._panelText.visible = showLabel;
        this._panelControls.visible = showControls;
        // Width budget scales with the "max title length" setting (approx 7px/char).
        const maxChars = this._settings.get_int('max-title-length');
        let px = Math.round(maxChars * 7);
        // The extension works out how much room the top bar really has.
        if (this._textCap !== undefined)
            px = Math.max(60, this._textCap);
        this._panelTitle.set_style(`max-width: ${Math.round(px * 0.62)}px;`);
        this._panelArtist.set_style(`max-width: ${Math.round(px * 0.38)}px;${this._artistColor ?? ''}`);
    }

    // Largest width the title+artist text may take; null removes the cap.
    setTextCap(px) {
        // Snap to 20px steps so the title does not jitter as numbers change.
        const cap = px === null ? undefined : Math.floor(px / 20) * 20;
        if (cap === this._textCap) return;
        this._textCap = cap;
        this._applySettings();
    }

    // Width of the widget without its text, used to work out the cap.
    get chromeWidth() {
        // the video pill (or any grown pill) is not the normal pill: measuring
        // it would squeeze the title once the pill goes back to normal
        if (this._canvasShown || this._panelBaseH) return null;
        const [, total] = this.container.get_preferred_width(-1);
        const [, text] = this._panelText.visible
            ? this._panelText.get_preferred_width(-1) : [0, 0];
        return total - text;
    }

    // New song colours. The pill background fades smoothly inside the Cairo
    // drawing (no restyling); everything else is restyled once.
    _setPalette(pal) {
        this._palette = pal;
        this._fxDirty = true;           // the edge line takes the song's colour
        // the background fades over to it (_stepBgPalette)
        if (!this._bgPal) this._bgPal = pal.map(c => [...c]);
        this._bgPalFrom = this._bgPal.map(c => [...c]);
        this._bgPalTo = pal;
        this._bgPalT = 0;
        const [a, b] = pal;
        this._artistColor = `color: ${rgb(mix(b, [255, 255, 255], 0.55))};`;
        this._applySettings();
        this._panelPlay.set_style(`background-color: ${rgb(a, 0.9)}; color: #fff;`);
        // the progress line along the video's bottom: the song's colour, kept bright
        this._progColor = mix(a, [255, 255, 255], 0.3);
        this._panelArt.set_style(`border: 1px solid ${rgb(mix(a, [255, 255, 255], 0.3), 0.8)};`);
        this._panelProgress.setPalette(pal);
        if (this.menu.isOpen) this._card.setPalette(pal);
        else this._cardPalDirty = true;          // done when the menu opens
        this._wake();
    }

    // Follow this player (null = none): its changes refresh the pill.
    setPlayer(player) {
        if (this._player !== player) {
            for (const p of [this._player, player]) {
                if (!p) continue;
                p.onMetadataChanged = p.onPlaybackStatusChanged = p.onVolumeChanged = null;
            }
            this._player = player;
            if (player) {
                player.onMetadataChanged = player.onPlaybackStatusChanged = () => this._refresh();
                player.onVolumeChanged = v => this._card.setVolume(v);
            }
        }
        this._card.setVolumeEnabled(!!player && !player.isBrowserPlayer);
        this._refresh();
        this._startPolling();
    }

    // Chrome writes every song's art into the same temp file, sometimes a moment
    // after the title changes: reload per track, and look again shortly after.
    async _loadArt(url, key) {
        key = `${url}|${key}`;
        if (key === this._artKey) return;
        this._artKey = key;
        const token = ++this._artToken;
        if (this._artRecheck) GLib.source_remove(this._artRecheck);
        this._artRecheck = 0;

        if (!url) {
            this._artSum = null;
            this._panelArt.setPixbuf(null);
            this._card.setArt(null);
            this._artSq = null;
            this._pillVideo.setArt(null);
            this._setPalette(DEFAULT_PALETTE);
            return;
        }
        // a player that names a web address for its cover (Spotify): fetch it
        if (/^https?:\/\//.test(url)) {
            this._webArtFor = null;
            await this._loadWebArt(url);
            return;
        }
        if (url.startsWith('file://')) {
            // Chrome can be many seconds late writing the new song's picture:
            // re-read whenever the file changes, and every 700 ms for 28 s
            let tries = 0;
            this._artRecheck = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 700, () => {
                if (token !== this._artToken) return GLib.SOURCE_REMOVE;
                this._readArt(url, token).catch(() => {});
                if (++tries < 40) return GLib.SOURCE_CONTINUE;
                this._artRecheck = 0;
                return GLib.SOURCE_REMOVE;
            });
            if (this._artMonUrl !== url) {
                this._artMon?.cancel();
                this._artMon = null;
                this._artMonUrl = url;
                try {
                    this._artMon = Gio.File.new_for_uri(url).monitor_file(Gio.FileMonitorFlags.NONE, null);
                    this._artMon.connect('changed', (_m, _f, _o, ev) => {
                        if (ev !== Gio.FileMonitorEvent.CHANGES_DONE_HINT && ev !== Gio.FileMonitorEvent.CREATED &&
                            ev !== Gio.FileMonitorEvent.CHANGED) return;
                        const tk = this._artToken;
                        this._readArt(url, tk).catch(() => {});
                    });
                } catch (_e) {
                    this._artMon = null;
                }
            }
        }
        await this._readArt(url, token);
    }

    // The YT Music tab names the playing song's own cover (its media session
    // artwork link). That is always the right picture for the right song,
    // unlike Chrome's shared temp file, which can lag behind or keep the last
    // song's cover: when it comes, it wins.
    async _loadWebArt(url) {
        const forKey = this._trackKey;
        if (!url || (this._webArtUrl === url && this._webArtFor === forKey)) return;
        this._webArtUrl = url;
        try {
            this._soup ??= new Soup.Session({ timeout: 10, max_conns: 2 });
            const msg = Soup.Message.new('GET', url);
            if (!msg) return;
            const bytes = await new Promise((resolve, reject) => {
                this._soup.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null, (sess, res) => {
                    try { resolve(sess.send_and_read_finish(res)); } catch (e) { reject(e); }
                });
            });
            if (forKey !== this._trackKey || this._webArtUrl !== url) return;    // the song moved on
            if (msg.get_status() !== 200) throw new Error(`HTTP ${msg.get_status()}`);
            const data = bytes.get_data();
            if (!data || data.length < 100 || data.length > 4 << 20) throw new Error('bad size');
            const stream = Gio.MemoryInputStream.new_from_bytes(bytes);
            const pixbuf = GdkPixbuf.Pixbuf.new_from_stream_at_scale(stream, 256, 256, true, null);
            if (!pixbuf) throw new Error('decode failed');
            this._webArtFor = forKey;
            this._artFor = forKey;
            let sum = data.length;
            for (let i = 0; i < data.length; i += 61) sum = (sum * 31 + data[i]) >>> 0;
            this._artSum = sum;
            const sz = Math.min(pixbuf.get_width(), pixbuf.get_height());
            const sq = pixbuf.new_subpixbuf(
                Math.floor((pixbuf.get_width() - sz) / 2),
                Math.floor((pixbuf.get_height() - sz) / 2), sz, sz);
            this._panelArt.setPixbuf(sq);
            this._card.setArt(sq);
            this._artSq = sq;
            this._pillVideo.setArt(sq);
            this._artPalette = paletteFromPixbuf(sq);
            if (!this._palFromVideo) this._setPalette(this._artPalette);
        } catch (e) {
            this._webArtUrl = null;     // Chrome's own file stays in charge
            console.warn('ytmusic: cover from the tab failed:', e.message);
        }
    }

    // the playing song's YouTube video id, if known yet (the tab names it,
    // or our own lookup found it)
    _knownVid() {
        if (!this._song) return null;
        const key = songKey(this._song.title, this._song.artist);
        const ok = v => /^[A-Za-z0-9_-]{11}$/.test(v ?? '') ? v : null;
        const t = this._tabNow;
        if (t?.vid && t.title === this._song.title) return ok(t.vid);
        return ok(this._vids.get(key)) ??
            (this._video._infoKey === key ? ok(this._video._info?.videoId ?? this._video._infoVid) : null);
    }

    // Chrome gave its logo for the cover: show the video's thumbnail instead
    // (the big one when YouTube has it, else the medium one: no black bars)
    async _thumbFallback() {
        const vid = this._knownVid();
        const forKey = this._trackKey;
        if (!vid || this._webArtFor === forKey || this._thumbBusy === `${forKey}|${vid}`) return;
        this._thumbBusy = `${forKey}|${vid}`;
        try {
            for (const q of ['hq720', 'mqdefault']) {
                await this._loadWebArt(`https://i.ytimg.com/vi/${vid}/${q}.jpg`);
                if (this._webArtFor === forKey || forKey !== this._trackKey) break;
            }
        } finally {
            if (this._webArtFor !== forKey) this._thumbBusy = null;    // try again later
        }
    }

    async _readArt(url, token) {
        try {
            // the tab already named this song's own cover: Chrome's shared
            // temp file (maybe still the last song's) is not needed
            if (this._webArtFor && this._webArtFor === this._trackKey) return;
            const file = Gio.File.new_for_uri(url);
            const [contents] = await file.load_contents_async(null);
            if (token !== this._artToken) return;
            if (this._webArtFor && this._webArtFor === this._trackKey) return;
            // Same picture as the one already shown: nothing to do. This also
            // covers Chrome still holding the previous song's art for a moment,
            // so the colours change once (to the right song), not twice.
            let sum = contents.length;
            for (let i = 0; i < contents.length; i += 61) sum = (sum * 31 + contents[i]) >>> 0;
            if (sum === this._artSum) {
                if (this._artSq) this._pillVideo.setArt(this._artSq);   // same cover as the last song
                return;
            }
            const stream = Gio.MemoryInputStream.new_from_bytes(GLib.Bytes.new(contents));
            const pixbuf = GdkPixbuf.Pixbuf.new_from_stream_at_scale(stream, 256, 256, true, null);
            if (!pixbuf) throw new Error('decode failed');
            // no artwork on the page: Chrome names its own logo instead. Not
            // the song's: take the video's YouTube thumbnail (until then the
            // plain note icon, never the logo)
            if (isAppLogo(pixbuf)) {
                if (!this._artSq || this._artFor !== this._trackKey) {
                    this._panelArt.setPixbuf(null);
                    this._card.setArt(null);
                    this._pillVideo.setArt(null);
                }
                this._logoFor = this._trackKey;
                this._thumbFallback().catch(() => {});
                return;
            }
            this._artSum = sum;
            this._artFor = this._trackKey;
            // Center-crop to square
            const s = Math.min(pixbuf.get_width(), pixbuf.get_height());
            const sq = pixbuf.new_subpixbuf(
                Math.floor((pixbuf.get_width() - s) / 2),
                Math.floor((pixbuf.get_height() - s) / 2), s, s);
            this._panelArt.setPixbuf(sq);
            this._card.setArt(sq);
            this._artSq = sq;
            this._pillVideo.setArt(sq);
            this._artPalette = paletteFromPixbuf(sq);
            if (!this._palFromVideo) this._setPalette(this._artPalette);
        } catch (e) {
            if (token !== this._artToken || this._artSum) return;
            console.warn('ytmusic: album art load failed:', e.message);
            this._panelArt.setPixbuf(null);
            this._card.setArt(null);
            this._artSq = null;
            this._pillVideo.setArt(null);
            this._setPalette(DEFAULT_PALETTE);
        }
    }

    _refresh() {
        const player = this._player;
        const meta = player?.metadata ?? null;
        const status = player?.playbackStatus ?? 'Stopped';
        const playing = status === 'Playing';

        const maxChars = this._settings.get_int('max-title-length');
        const title = meta?.title || (player ? '' : 'YouTube Music');
        const artist = meta?.artist || '';
        this._panelTitle.text = shorten(title || artist || 'YouTube Music', maxChars);
        this._panelArtist.text = title && artist ? `  ·  ${shorten(artist, Math.round(maxChars * 0.6))}` : '';
        this._panelArtist.visible = !!this._panelArtist.text;

        this._panelPlay.child.icon_name = playing || this._hold
            ? 'media-playback-pause-symbolic'
            : 'media-playback-start-symbolic';
        this._cPlay.child.icon_name = this._panelPlay.child.icon_name;
        const esc = t => GLib.markup_escape_text(t, -1);
        const mt = title || artist || 'YouTube Music';
        this._marquee.setMarkup(`<b>${esc(mt)}</b>`);
        this._marqueeArtist.setMarkup(title && artist ? esc(artist) : '');
        this._yTitle.setMarkup(title ? `<b>${esc(title)}</b>` : '');

        // new song: look for its video
        const tk = `${meta?.trackId ?? ''}|${meta?.title ?? ''}`;
        if (meta && tk !== this._trackKey) {
            this._trackKey = tk;
            this._song = { title: meta.title ?? '', artist: meta.artist ?? '', album: meta.album ?? '' };
            this._bands.reset();
            this._beat.reset();
            this._hold = null;
            this._coverWaitAt = 0;
            this._podcast = isPodcast(meta);
            this._posEst = 0; this._lastPos = -1; this._posA = undefined;
            this._video.newSong();          // drop the last song's picture
            // the glass is wiped: the water gathers again over this song
            this._pillDrops.restart();
            this._smallDrops.restart();
            this._float?.newSong();
            this._pillVideo.setArt(null);   // its cover too, until this song's comes
            // its video got ready during the last song: plays at once (else dropped)
            if (this._config.playVideo && !this._podcast)
                this._video.usePrefetch(songKey(this._song.title, this._song.artist));
            else this._video.usePrefetch(null);
            this._requestVideo();
            this._startVideoHold();
            if (this._tabNow?.art && this._tabNow.title === this._song.title)
                this._loadWebArt(this._tabNow.art).catch(() => {});
        } else if (meta && !this._podcast && isPodcast(meta)) {
            // the length (or a better title) arrived after the song started: it is a podcast after all
            this._podcast = true;
            this._releaseHold();
        } else if (this._hold && playing && !this._hold.pausedByUs) {
            // the song started playing during the wait (not by us): pause it again
            this._hold.pausedByUs = true;
            player.pause();
        }
        // Chrome often names the artist a moment after the title (same track):
        // take it, else the whole song keeps an empty artist, the tab's own
        // video is ignored ("fast|" vs "fast|jordan feliz") and the search
        // guesses by title alone. Look the video up again under the full key.
        if (meta && this._song && meta.artist && meta.artist !== this._song.artist &&
            (meta.title ?? '') === this._song.title) {
            const oldKey = songKey(this._song.title, this._song.artist);
            this._song.artist = meta.artist;
            if (meta.album) this._song.album = meta.album;
            if (songKey(this._song.title, this._song.artist) !== oldKey && this._config.playVideo)
                this._requestVideo();
        }

        this._loadArt(meta?.artUrl ?? null, tk).catch(() => {});
        // the cover was Chrome's logo: the thumbnail as soon as the video is known
        if (this._logoFor && this._logoFor === this._trackKey) this._thumbFallback().catch(() => {});
        this._card.update(meta, status, player?.position ?? 0, player?.volume);

        const dur = meta?.length || 0;
        this._panelProgress.setFraction(dur > 0 ? (player?.position ?? 0) / dur : 0);
        this._panelProgress.visible = !!meta && !this._canvasShown;

        this._tapControl();
        if (playing) this.add_style_pseudo_class('playing');
        else this.remove_style_pseudo_class('playing');
        this._wake();
    }

    // Stand-in bar motion when the beat link is not live.
    _startBarTimer() {
        this._idleTicks = 0;
        this._barTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, BAR_TICK_MS, () => {
            const playing = !!this._player?.isPlaying;
            if (playing && this._beatLive()) return GLib.SOURCE_CONTINUE;
            this._idleTicks = playing ? 0 : this._idleTicks + 1;
            // Keep animating while playing; when paused, a few ticks to settle then rest.
            if (this.menu.isOpen && (playing || this._idleTicks < 4 || this._menuJustOpened)) {
                this._card.equalizer.tick(playing);
                this._menuJustOpened = false;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    // Once a second: re-read the player's whole state (a missed signal can
    // never leave the pill frozen) and, while playing, its position.
    _startPolling() {
        this._stopPolling();
        this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_MS, () => {
            this._poll();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _poll() {
        this._tapControl();
        const p = this._player;
        if (p && !this._polling) {
            this._polling = true;
            p.refreshAll().catch(() => {}).finally(() => { this._polling = false; });
        }
        if (p?.isPlaying) {
            p.refreshPosition().then(() => {
                if (p !== this._player) return;
                const meta = p.metadata, len = meta?.length || 0;
                this._card.update(meta, p.playbackStatus, p.position, p.volume);
                this._panelProgress.setFraction(len > 0 ? p.position / len : 0);
            });
            this._wake();
        }
        if (this.menu.isOpen) this._syncMenu();
    }

    _stopPolling() {
        if (this._pollId) GLib.source_remove(this._pollId);
        this._pollId = 0;
    }

    destroy() {
        if (this._gripGrab) { this._gripGrab.dismiss(); this._gripGrab = null; }
        if (this._grip || this._cGrip?.hover) global.display.set_cursor(Meta.Cursor.DEFAULT);
        this._grip = null;
        this._stopPolling();
        if (this._artRecheck) GLib.source_remove(this._artRecheck);
        this._artRecheck = 0;
        this._artMon?.cancel();
        this._artMon = null;
        this._soup?.abort();
        this._soup = null;
        if (this._barTimer) {
            GLib.source_remove(this._barTimer);
            this._barTimer = null;
        }
        this._sleep();
        this._frameLine = null;
        if (this._cfgTimer) GLib.source_remove(this._cfgTimer);
        this._cfgTimer = 0;
        Main.panel.remove_style_class_name('ytmusic-tall-bar');
        if (this._panelBaseH || this._panelGrown) {
            Main.panel.remove_transition('height');
            Main.panel.height = -1;
            this._panelGrown = false;
            this._panelBaseH = 0;
        }
        if (this._lookupTimer) GLib.source_remove(this._lookupTimer);
        this._lookupTimer = 0;
        if (this._ytAmbient) {
            Main.layoutManager.removeChrome(this._ytAmbient);
            this._ytAmbient.destroy();
            this._ytAmbient = null;
        }
        this._tap?.destroy();
        this._tap = null;
        this._float?.destroy();
        this._float = null;
        this._video?.destroy();
        this._video = null;
        this._bridge?.destroy();
        this._bridge = null;
        if (this._settingsChangedId) {
            this._settings.disconnect(this._settingsChangedId);
            this._settingsChangedId = null;
        }
        super.destroy();
    }
});
