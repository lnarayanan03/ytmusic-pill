'use strict';

// The floating window's "pill" style: the top bar's video pill itself, off
// the bar. The video on the left melting into its glowing tail, the title
// rolling along the bottom, the buttons and the small visualiser in the
// tail, the progress line under them: drawn with the same measures as the
// top bar's pill (indicator.js _canvasMetrics / _layoutCanvas), at the
// window's height, so it looks the same at any size.
//
// On hover: the red cross (video off), the opacity slider (the whole pill
// see-through over the desktop) and the switch to the video alone, in the top-right
// corner, like the top bar's pill.

import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Cairo from 'cairo';
import * as Slider from 'resource:///org/gnome/shell/ui/slider.js';

import { FrostEdge, WaterDrops } from './glass.js';
import { pillRadius, squirclePath, cornerExt } from './shape.js';
import { addTip } from './tip.js';

const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
const cl = (v, a, b) => Math.round(Math.max(a, Math.min(b, v)));

// how far in from the side the pill's continuous corner (extent e, the
// superellipse of shape.js) is, y in from the top or bottom edge
function cornerIn(e, y) {
    if (!(e > 0) || y >= e) return 0;
    const t = (e - Math.max(0, y)) / e;
    return e * (1 - Math.pow(Math.max(0, 1 - t ** 4), 0.25));
}

// the title, buttons, gaps and the hover corner keep the top bar's sizes
// at every window size (the user's choice: no growing in a big window)
const BASE = 130;
function bigScale(_ph) {
    return 1;
}

// the tail's width (buttons + visualiser + gaps + right padding) at height
// ph, scaled by s: the same sums as the top bar's (indicator.js
// _canvasMetrics tailW), which it equals when s = 1
function tailWidth(ph, s) {
    const p = Math.min(ph, BASE);
    const q = (v, a, b) => Math.round(cl(v, a, b) * s);
    const ic = q(p * 0.13, 12, 17);
    const btns = 3 * (ic + 2 * q(p * 0.035, 2, 8)) + (ic + 4 + 2 * q(p * 0.05, 2, 8)) + 3 * q(p * 0.025, 0, 6);
    const g = q(p * 0.06, 4, 10);
    const pr = q(Math.max(p * 0.08, pillRadius(p) * 0.6), 6, 16);
    return g + btns + g + q(p * 0.42, 22, 44) + pr;
}

function pressButton(icon, styleClass, size, onClick) {
    const b = new St.Button({
        style_class: styleClass, can_focus: false, reactive: true,
        child: new St.Icon({ icon_name: icon, icon_size: size }),
        y_align: Clutter.ActorAlign.CENTER,
    });
    b.connect('clicked', () => onClick());
    return b;
}

export class FloatPill {
    // ctl: the float's controls plus the top bar pill's own measures and
    // drawing (metrics, stepViz, drawBars, vivid, progress, marquee, reflection)
    constructor(feed, settings, ctl) {
        this._settings = settings;
        this._ctl = ctl;
        this._V = { lv: [], pk: [], hold: [], bass: 0, t: 0 };
        this._dimK = 1;

        // the pill: every layer fills it (BinLayout), like the top bar's.
        // actor = [body: the picture and its glow, faded by the opacity
        // slider | frost, rain, visualiser, buttons, title, edge: dim and
        // follow the opacity off hover, fully there on hover (like the
        // floating video) | the hover corner (solid on hover)]
        const fill = () => ({
            layout_manager: new Clutter.BinLayout(),
            x_expand: true, y_expand: true, x_align: Clutter.ActorAlign.FILL, y_align: Clutter.ActorAlign.FILL,
        });
        this.actor = new St.Widget({ ...fill(), visible: false });
        this._body = new St.Widget(fill());
        this.actor.add_child(this._body);
        this.view = feed.attach(this._body, 'canvas');
        // the frost and the rain: made beside the picture (they insert
        // themselves above it, so they must start as its siblings in the
        // body), then lifted out of the body to sit just above it: the
        // opacity slider fades the picture, never the glass
        this._frost = new FrostEdge(this._body, this.view);
        this._drops = new WaterDrops(this._body, this.view, this._frost.actor);
        for (const a of [this._frost.actor, this._drops.actor]) this._body.remove_child(a);
        this.actor.insert_child_above(this._frost.actor, this._body);
        this.actor.insert_child_above(this._drops.actor, this._frost.actor);

        // the tail's drawing: the visualiser and the progress line
        this._viz = new St.DrawingArea({
            reactive: false,
            x_expand: true, y_expand: true, x_align: Clutter.ActorAlign.FILL, y_align: Clutter.ActorAlign.FILL,
        });
        this._viz.connect('repaint', a => this._paintViz(a));
        this.actor.add_child(this._viz);

        // the tail: [back to the top bar, prev, play, next | visualiser]
        this._bar = new St.BoxLayout({
            style_class: 'ytmusic-canvas-bar', reactive: false, vertical: true,
            x_expand: true, y_expand: true, x_align: Clutter.ActorAlign.FILL, y_align: Clutter.ActorAlign.FILL,
        });
        this._row = new St.BoxLayout({ x_expand: true, y_expand: true, x_align: Clutter.ActorAlign.START, y_align: Clutter.ActorAlign.END });
        this._ctlBox = new St.BoxLayout({ style_class: 'ytmusic-canvas-controls', y_align: Clutter.ActorAlign.CENTER });
        // where the top bar's pill has "down to a floating window"
        this._dock = pressButton('go-top-symbolic', 'ytmusic-canvas-btn', 14, () => ctl.dock?.());
        this._dock.accessible_name = 'Back to the top bar';
        this._prev = pressButton('media-skip-backward-symbolic', 'ytmusic-canvas-btn', 14, () => ctl.previous?.());
        this._play = pressButton('media-playback-start-symbolic', 'ytmusic-canvas-btn ytmusic-canvas-play', 14, () => ctl.playPause?.());
        this._next = pressButton('media-skip-forward-symbolic', 'ytmusic-canvas-btn', 14, () => ctl.next?.());
        this._btns = [this._dock, this._prev, this._play, this._next];
        for (const b of this._btns) this._ctlBox.add_child(b);
        this._vizSlot = new St.Widget({ reactive: false, y_align: Clutter.ActorAlign.CENTER });
        this._row.add_child(this._ctlBox);
        this._row.add_child(this._vizSlot);
        this._bar.add_child(this._row);
        this.actor.add_child(this._bar);

        // the rolling title + artist, on the video along its bottom
        this._cText = new St.BoxLayout({
            vertical: true, x_expand: true, y_align: Clutter.ActorAlign.END, clip_to_allocation: true,
        });
        this._title = ctl.marquee('ytmusic-canvas-title');
        this._artist = ctl.marquee('ytmusic-canvas-artist');
        this._cText.add_child(this._title);
        this._cText.add_child(this._artist);
        this._titleBox = new St.Bin({
            reactive: false, x_expand: true, y_expand: true,
            x_align: Clutter.ActorAlign.START, y_align: Clutter.ActorAlign.END,
        });
        this._titleBox.set_child(this._cText);
        this.actor.add_child(this._titleBox);

        // a quiet edge on the pill's outline (glass line, highlights)
        this._edge = new St.DrawingArea({
            reactive: false,
            x_expand: true, y_expand: true, x_align: Clutter.ActorAlign.FILL, y_align: Clutter.ActorAlign.FILL,
        });
        this._edge.connect('repaint', a => this._paintEdge(a));
        this.actor.add_child(this._edge);

        // hover, top-right: [video alone | opacity | red cross]
        this._hot = new St.BoxLayout({
            reactive: true, visible: false, opacity: 0, style: 'spacing: 6px;',
            x_expand: true, y_expand: true, x_align: Clutter.ActorAlign.END, y_align: Clutter.ActorAlign.START,
        });
        this._swap = pressButton('video-x-generic-symbolic', 'ytmusic-canvas-btn ytmusic-float-pswap', 12,
            () => this._settings.set_string('float-style', 'video'));
        this._swap.accessible_name = 'Show the video alone';
        this._opBox = new St.BoxLayout({ style_class: 'ytmusic-canvas-bright', reactive: true, y_align: Clutter.ActorAlign.CENTER });
        this._opIcon = new St.Icon({
            icon_name: 'view-reveal-symbolic', icon_size: 10, style_class: 'ytmusic-canvas-bright-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._opBox.add_child(this._opIcon);
        this.slider = new Slider.Slider((this._opacity() - 20) / 80);
        this.slider.add_style_class_name('ytmusic-canvas-bright-slider');
        this.slider.y_align = Clutter.ActorAlign.CENTER;
        this.slider.accessible_name = 'Opacity of the floating video';
        this.slider.connect('notify::value', () => {
            const pct = Math.round(20 + this.slider.value * 80);
            if (pct !== this._opacity()) this._settings.set_int('float-opacity', pct);
        });
        this._opBox.add_child(this.slider);
        this._close = pressButton('window-close-symbolic', 'ytmusic-canvas-close', 10, () => ctl.close?.());
        this._close.accessible_name = 'Turn the video off';
        this._close.y_align = Clutter.ActorAlign.CENTER;
        for (const a of [this._swap, this._opBox, this._close]) this._hot.add_child(a);
        this.actor.add_child(this._hot);

        // hover labels: each button's name
        addTip(this._dock, 'Back to the top bar');
        addTip(this._prev, 'Previous');
        addTip(this._play, () => (ctl.playing?.() ? 'Pause' : 'Play'));
        addTip(this._next, 'Next');
        addTip(this._swap, 'Show the video alone');
        addTip(this._opBox, 'Opacity');
        addTip(this._close, 'Turn the video off');

        // the title and buttons sit UNDER the glass, as on the top bar's pill
        for (const a of [this._bar, this._titleBox, this._hot]) this._drops.addOver(a);

        // opacity: the picture and its glow. Their shaders ignore paint
        // opacity, so the body is drawn offscreen first and that image is
        // faded (only while below 100%).
        this._body.set_offscreen_redirect(Clutter.OffscreenRedirect.AUTOMATIC_FOR_OPACITY);
        // brightness: the picture alone
        this._brightFx = new Clutter.BrightnessContrastEffect();
        this._brightFx.enabled = false;
        this.view.actor.add_effect(this._brightFx);
        this._applyLook();
    }

    // every control a press must stay a click on (never a drag or resize)
    get controls() {
        return [...this._btns, ...(this._hot.visible ? [this._swap, this.slider, this._close] : [])];
    }

    _opacity() {
        return Math.max(20, Math.min(100, this._settings.get_int('float-opacity')));
    }

    // the settings: opacity slider kept in step, brightness, opacity
    syncOpacity() {
        const v = (this._opacity() - 20) / 80;
        if (Math.abs(this.slider.value - v) > 0.01) this.slider.value = v;
        this._applyLook();
    }

    _applyLook() {
        const pct = Math.max(30, Math.min(100, this._settings.get_int('pill-brightness')));
        const on = pct < 100;
        if (this._brightFx.enabled !== on) this._brightFx.enabled = on;
        if (on) { const b = pct / 100 - 1; this._brightFx.set_brightness_full(b, b, b); }
        const op = Math.round(255 * this._opacity() / 100);
        if (this._body.opacity !== op) this._body.opacity = op;
    }

    // the pill's height for a window width W (device px): the tallest
    // whose whole pill (lead-in + video + tail) still fits in W
    // the top bar's measures, with the tail grown to the scaled buttons
    _metrics(ph) {
        const m = this._ctl.metrics(ph);
        const s = bigScale(ph);
        if (s === 1) return m;
        const extra = Math.max(0, tailWidth(ph, s) - (m.ext - m.growR));
        return { ...m, ext: m.ext + extra, width: m.width + extra };
    }

    heightFor(W) {
        const key = `${Math.round(W)}|${this._ctl.reflection()}`;
        if (this._hfKey === key) return this._hf;
        let lo = 40, hi = 1200;
        while (hi - lo > 1) {
            const m = (lo + hi) >> 1;
            if (this._metrics(m).width <= W) lo = m; else hi = m;
        }
        this._hfKey = key;
        this._hf = lo;
        return lo;
    }

    widthFor(ph) {
        return this._metrics(Math.round(ph)).width;
    }

    // the top bar pill's layout (music), at height ph, width W
    _layout(W, ph) {
        const { vw, fade, lead, leadFade, growR } = this._metrics(ph);
        this.view.setSplit(vw, fade, W, lead, leadFade);
        const sf = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
        const key = `${W}x${ph}|${sf}`;
        if (key === this._key) return;
        this._key = key;
        this._lead = lead; this._vw = vw; this._fade = fade;
        const R = pillRadius(ph);
        const tall = ph >= 56;
        const p = Math.min(ph, BASE);
        const s = bigScale(ph);
        const pR = pillRadius(p);
        const E = cornerExt(R, ph, W);
        this._E = E;
        const c = (v, a, b) => Math.round(cl(v, a, b) * s);
        this._progH = c(p * 0.025, 2, 4);
        const gap = c(p * 0.06, 4, 10);
        const padT = tall ? c(p * 0.08, 4, 12) : 0;
        this._progY = tall ? c(p * 0.085, 5, 11) : c(p * 0.08, 3, 6);
        const padB = this._progY + this._progH + (tall ? c(p * 0.035, 2, 5) : 1);
        // the visualiser's lower right corner sits inside the curve
        const padR = Math.max(c(Math.max(p * 0.08, pR * 0.6), 6, 16), Math.ceil(cornerIn(E, padB) + 4));
        const font = c(p * 0.105, 11, 14);
        const afont = c(p * 0.08, 9, 11);
        const icon = c(p * 0.13, 12, 17);
        this._viz.set_style(`margin-left: ${lead + vw + growR}px;`);
        const barML = lead + vw + growR + gap;
        this._vizSlot.width = c(p * 0.42, 22, 44);
        this._vizSlot.height = Math.round(cl(icon / s + 10, 16, 30) * s);
        const tPad = c(p * 0.06, 4, 10);
        const tBot = c(p * 0.07, 3, 10);
        const tLeft = Math.max(c(pR * 0.8, 6, 14) + 3, Math.ceil(cornerIn(E, tBot) + 5));
        this._cText.width = Math.max(20, lead + vw - fade * 0.5 - tLeft - tPad);
        this._titleBox.set_style(`margin-left: ${tLeft}px; padding-bottom: ${tBot}px;`);
        this._bar.set_style(`margin-left: ${barML}px; padding: ${padT}px ${padR}px ${padB}px 0; spacing: ${c(p * 0.03, 2, 6)}px;`);
        this._row.set_style(`spacing: ${gap}px;`);
        this._artist.visible = tall;
        this._title.set_style(`font-size: ${font}px;`);
        this._artist.set_style(`font-size: ${afont}px; margin-top: ${c(p * 0.01, 0, 3)}px;`);
        this._ctlBox.set_style(`spacing: ${c(p * 0.025, 0, 6)}px;`);
        for (const b of this._btns) {
            const big = b === this._play;
            const sz = big ? icon + 4 : icon;
            b.child.icon_size = sz;
            const pad = c(p * (big ? 0.05 : 0.035), 2, 8);
            b.set_style(`padding: ${pad}px; border-radius: ${Math.round((sz + pad * 2) * 0.3)}px;`);
        }
        // the hover corner: inside the rounded corner, clear of the curve
        const m = Math.round((R * 0.3 + ph * 0.05) / sf);
        const hi = c(p / sf * 0.085, 12, 16);
        // the cluster's top-right corner inside the curve
        const mR = Math.max(Math.round(m * 1.1), Math.ceil(cornerIn(E / sf, m) + 3));
        this._close.child.icon_size = hi;
        this._swap.child.icon_size = hi;
        { const sp = Math.round(hi * 0.3); this._swap.set_style(`padding: ${sp}px; border-radius: ${Math.round((hi + sp * 2) * 0.3)}px;`); }
        this._opIcon.icon_size = hi;
        { const k = hi / 12;
          this._opBox.set_style(`padding: 0 ${Math.round(7 * k)}px; spacing: ${Math.round(4 * k)}px; border-radius: ${Math.round(6 * k)}px;`);
          this.slider.set_style(`width: ${Math.round(56 * k)}px; -barlevel-height: ${Math.max(3, Math.round(3 * k))}px; -slider-handle-radius: ${Math.max(5, Math.round(5 * k))}px;`);
          const cp = Math.round(3 * k);
          this._close.set_style(`padding: ${cp}px; border-radius: ${Math.round((hi + cp * 2) * 0.3)}px;`); }
        this._hot.set_style(`margin-top: ${m}px; margin-right: ${mR}px; spacing: ${Math.round(hi * 0.45)}px;`);
        this._edge.queue_repaint();
    }

    // per tick: want = on show; hover 0..1 (the window's)
    update(dt, want, hoverK) {
        if (this.actor.visible !== want) this.actor.visible = want;
        if (!want) {
            this.view.update(dt, false);
            this._frost.update(0, null);
            this._drops.update(false, null);
            return;
        }
        const box = this.actor.get_allocation_box();
        const W = Math.round(box.get_width()), ph = Math.round(box.get_height());
        if (W > 20 && ph > 20) this._layout(W, ph);
        const ctl = this._ctl;
        const playing = !!ctl.playing?.();

        // the song: title, artist, play icon, cover
        const song = ctl.song?.();
        const t = song?.title ?? '', ar = song?.artist ?? '';
        const mk = `${t}\n${ar}`;
        if (mk !== this._songKey) {
            this._songKey = mk;
            const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            this._title.setMarkup(`<b>${esc(t || ar || 'YouTube Music')}</b>`);
            this._artist.setMarkup(t && ar ? esc(ar) : '');
        }
        const ic = playing ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic';
        if (this._play.child.icon_name !== ic) this._play.child.icon_name = ic;
        this.view.setArt(ctl.art?.() ?? null);

        // the visualiser and the tail's light (the song's two colours, slowly)
        this._measureVizZone();
        ctl.stepViz(dt, playing, this._V, this._vizZone?.w || 0);
        const pal = ctl.palette();
        this._ambT = (this._ambT ?? 0) + dt;
        const k = 0.5 + 0.5 * Math.sin(this._ambT * 0.42);
        this.view.setReflection(ctl.reflection());
        this.view.setMood(this._V.bass, mix(mix(pal[0], pal[1] ?? pal[0], k), [0, 0, 0], 0.5));
        this._vizAcc = (this._vizAcc ?? 0) + dt;
        if (this._vizAcc >= 0.033) { this._vizAcc = 0; this._viz.queue_repaint(); }
        this.view.update(dt, true, { scrim: 0, prog: -1, progH: 0, vib: 0.3, con: 0.14, blurB: 0.18 });

        // hover: the corner controls come in; the title and buttons dim
        // about a second after the pointer leaves
        const op = Math.round(255 * hoverK);
        const vis = hoverK > 0.02;
        if (this._hot.visible !== vis) this._hot.visible = vis;
        if (this._hot.opacity !== op) this._hot.opacity = op;
        if (hoverK > 0.5) this._dimK = 1;
        else this._dimK = Math.max(0, this._dimK - dt * 1.0);
        const dk = this._dimK;
        // the title and buttons only (Preferences: 'Dim title and buttons');
        // the visualiser and the progress line always stay bright
        const dimOn = this._settings.get_boolean('dim-controls');
        this._drops.overClear = !dimOn;
        const dim = dimOn
            ? (120 + 135 * dk * dk * (3 - 2 * dk)) / 255 : 1;
        // off hover they fade with the picture; on hover fully there
        const opF = this._opacity() / 100;
        const show = opF + (1 - opF) * hoverK;
        const co = Math.round(255 * dim * show);
        for (const a of [this._bar, this._titleBox]) if (a.opacity !== co) a.opacity = co;
        const eo = Math.round(255 * show);
        if (this._viz.opacity !== eo) this._viz.opacity = eo;
        if (this._edge.opacity !== eo) this._edge.opacity = eo;
        if (hoverK > 0.5) this.actor.add_style_class_name('ytmusic-canvas-hot');
        else this.actor.remove_style_class_name('ytmusic-canvas-hot');
        const hk = hoverK > 0.5;
        if (hk !== this._edgeHot) { this._edgeHot = hk; this._edge.queue_repaint(); }
        const pk = String(pal[0]) + this._settings.get_boolean('glass');
        if (pk !== this._edgeKey) { this._edgeKey = pk; this._edge.queue_repaint(); }

        try { this._stepGlass(W, ph, hoverK); } catch (e) {
            if (!this._glassErr) { this._glassErr = true; console.warn('ytmusic: float pill glass:', e.message); }
        }
    }

    // frosted edges on hover and the rain: as on the top bar's pill
    _stepGlass(W, h, hoverK) {
        const sf = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
        const sp = this.view._split;
        const R = cornerExt(pillRadius(h), h);
        const lead = (sp?.L ?? 0) > 0;
        const r = lead ? [0, 0, 0, 0] : [R, 0, 0, R];
        const PR = cornerExt(pillRadius(h), h, W || Infinity);
        const grow = this._settings.get_string('rain-strength');
        this._drops.update(this._settings.get_boolean('condensation'), {
            r: [PR, PR, PR, PR], full: true, vx0: sp?.L ?? 0, vw: sp?.vw ?? W, pad: true,
            amount: 0.9, unit: 130 * sf, grow,
        });
        this._frost.update(this._settings.get_boolean('glass') ? hoverK : 0, {
            r, fadeR: sp?.fade ?? 0, fadeL: lead ? sp.fadeL ?? 0 : 0, pad: true,
            band: Math.max(4 * sf, Math.min(11 * sf, h * 0.11)),
            blur: Math.round(6 * sf),
        });
    }

    // a new song: its condensation starts over
    restart() { this._drops.restart(); }

    // where the visualiser goes inside _viz, and the progress line's span
    _measureVizZone() {
        this._progSpan = null;
        this._vizZone = null;
        if (!this._viz.mapped) return;
        const [vx, vy] = this._viz.get_transformed_position();
        const [fx] = this._dock.get_transformed_position();
        const [lx] = this._vizSlot.get_transformed_position();
        const a = fx - vx, b = lx - vx + this._vizSlot.width;
        if (b - a > 20) this._progSpan = [a, b];
        const [sx, sy] = this._vizSlot.get_transformed_position();
        const w = this._vizSlot.width, h = this._vizSlot.height;
        const x = sx - vx;
        if (!(w > 8) || !(h > 8) || x < 0) return;
        this._vizZone = { x, y: sy - vy, w, h };
    }

    _paintViz(area) {
        const cr = area.get_context();
        try {
            const [w, h] = area.get_surface_size();
            if (w < 20 || h < 10) return;
            const ctl = this._ctl;
            const pal = ctl.palette();
            const acc = ctl.vivid(pal[0]), acc2 = ctl.vivid(pal[1] ?? pal[0], 0.48);
            ctl.drawBars(cr, this._V, this._vizZone, acc, acc2);
            const R = pillRadius(h);
            const progH = this._progH ?? 2;
            const right = Math.max(R * 0.6, 6, cornerIn(this._E ?? 0, (this._progY ?? 6) - progH / 2) + progH + 3);
            const pr = ctl.progress();
            const sp = this._progSpan;
            if (!sp) return;
            const px0 = sp[0] + progH, px1 = Math.min(w - right, sp[1] - progH);
            const py = h - (this._progY ?? 6);
            cr.setLineCap(Cairo.LineCap.ROUND);
            cr.setLineWidth(progH);
            cr.setSourceRGBA(1, 1, 1, 0.16);
            cr.moveTo(px0, py); cr.lineTo(px1, py); cr.stroke();
            if (pr >= 0) {
                const hx = px0 + (px1 - px0) * pr;
                const pg = new Cairo.LinearGradient(px0, 0, Math.max(px0 + 1, hx), 0);
                pg.addColorStopRGBA(0, acc2[0] / 255, acc2[1] / 255, acc2[2] / 255, 1);
                pg.addColorStopRGBA(1, acc[0] / 255, acc[1] / 255, acc[2] / 255, 1);
                cr.setSource(pg);
                cr.moveTo(px0, py); cr.lineTo(Math.max(px0 + 0.1, hx), py); cr.stroke();
                cr.setSourceRGBA(1, 1, 1, 1);
                cr.arc(hx, py, progH * (1.15 + 0.5 * this._V.bass), 0, 2 * Math.PI); cr.fill();
            }
        } catch (e) {
            if (!this._vizErr) console.error('ytmusic: float pill visualiser:', e.message);
            this._vizErr = true;
        } finally {
            cr.$dispose();
        }
    }

    // the quiet edge the top bar's video pill has (indicator.js _paintLights)
    _paintEdge(area) {
        const cr = area.get_context();
        try {
            const [w, h] = area.get_surface_size();
            if (w < 8 || h < 8) return;
            const R = pillRadius(h);
            const ring = inset => squirclePath(cr, inset, inset, w - 2 * inset, h - 2 * inset, Math.max(0, R - inset / 1.9));
            const pal = this._ctl.palette();
            const c = pal[0].map(v => (v + (255 - v) * 0.55) / 255);
            const k = this._edgeHot ? 1.12 : 1;
            if (!this._settings.get_boolean('glass')) {
                ring(0.5);
                cr.setSourceRGBA(c[0], c[1], c[2], 0.14);
                cr.setLineWidth(1);
                cr.stroke();
                return;
            }
            for (const [inset, lw, a] of [[2.75, 4.5, 0.03], [1.9, 2.75, 0.045]]) {
                ring(inset);
                cr.setSourceRGBA(c[0], c[1], c[2], a * k);
                cr.setLineWidth(lw);
                cr.stroke();
            }
            ring(0.5);
            cr.setSourceRGBA(c[0], c[1], c[2], 0.12 * k);
            cr.setLineWidth(1);
            cr.stroke();
            ring(0.5);
            const hl = new Cairo.LinearGradient(0, 0, 0, h);
            hl.addColorStopRGBA(0, 1, 1, 1, 0.13 * k);
            hl.addColorStopRGBA(0.3, 1, 1, 1, 0.0);
            cr.setSource(hl);
            cr.stroke();
            ring(1);
            const sp = new Cairo.LinearGradient(0, 0, Math.min(w, h * 3), h);
            sp.addColorStopRGBA(0, 1, 1, 1, 0.22 * k);
            sp.addColorStopRGBA(0.35, 1, 1, 1, 0.0);
            cr.setSource(sp);
            cr.stroke();
            ring(1);
            const sp2 = new Cairo.LinearGradient(w, h, w - Math.min(w, h * 3), 0);
            sp2.addColorStopRGBA(0, 1, 1, 1, 0.12 * k);
            sp2.addColorStopRGBA(0.35, 1, 1, 1, 0.0);
            cr.setSource(sp2);
            cr.stroke();
        } catch (e) {
            if (!this._edgeErr) console.error('ytmusic: float pill edge:', e.message);
            this._edgeErr = true;
        } finally {
            cr.$dispose();
        }
    }
}
