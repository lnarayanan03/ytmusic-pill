'use strict';

// The song's video in its own small window over the desktop ("Floating
// window" in settings): drag it anywhere, drag any border or corner to
// resize, and a slider on it sets how see-through it is. Hover shows the controls; a
// click on the picture plays / pauses; the red cross turns the video off. Plays the same video as the pill
// (nothing extra is downloaded). Where it was and how big are remembered.

import St from 'gi://St';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Slider from 'resource:///org/gnome/shell/ui/slider.js';

import Cairo from 'cairo';

import { FrostEdge, GlassRim, FloatAmbient, WaterDrops } from './glass.js';
import { squirclePath, cornerExt, pillRadius } from './shape.js';
import { FloatPill } from './floatpill.js';
import { addTip } from './tip.js';

const MIN_W = 220;
const MARGIN = 24;
const EDGE = 14;        // how close to the border a press resizes instead of moves
const CORNER = 28;      // corners get a bigger zone: easy to find
const TR_EDGE = 8;      // a corner with a button or the slider in it: only a thin outer strip
const CLOSE_GAP = 6;    // no resizing this close to any button or the see-through slider

// resize cursor per border (GNOME 46 names, newer ones as fallback)
function edgeCursor(ex, ey) {
    const C = Meta.Cursor;
    const pick = (...n) => n.map(k => C[k]).find(v => v !== undefined) ?? C.DEFAULT;
    if (ex && ey) {
        const diag = (ex < 0) === (ey < 0);
        return diag ? pick('SE_RESIZE', 'NWSE_RESIZE') : pick('NE_RESIZE', 'NESW_RESIZE');
    }
    if (ex) return pick('EAST_RESIZE', 'E_RESIZE', 'EW_RESIZE');
    if (ey) return pick('SOUTH_RESIZE', 'S_RESIZE', 'NS_RESIZE');
    return C.DEFAULT;
}

function iconButton(icon, size, styleClass, onClick) {
    const b = new St.Button({
        style_class: `ytmusic-float-btn ${styleClass}`, can_focus: false, reactive: true,
        child: new St.Icon({ icon_name: icon, icon_size: size }),
        y_align: Clutter.ActorAlign.CENTER,
    });
    b.connect('clicked', () => onClick());
    return b;
}

export class FloatPlayer {
    // feed = VideoFeed; ctl = {playPause, next, previous, dock, close, playing(),
    // title(), song(), art(), palette()} plus, for the pill style, the top
    // bar pill's measures and drawing (see floatpill.js)
    constructor(feed, settings, ctl) {
        this._settings = settings;
        this._ctl = ctl;
        this._feed = feed;
        this._k = 0;           // 0 hidden .. 1 shown
        this._hoverK = 0;
        this._placed = false;

        this.actor = new St.Widget({
            style_class: 'ytmusic-float', reactive: true, track_hover: true, visible: false,
            layout_manager: new Clutter.BinLayout(), opacity: 0,
        });
        // drawn as ONE picture, then made see-through as a whole: the video's
        // shader ignores its parent's opacity (it stayed solid while the
        // controls faded), and the dark backing would show through the video
        this.actor.set_offscreen_redirect(Clutter.OffscreenRedirect.ALWAYS);
        this._box = new St.Widget({
            layout_manager: new Clutter.BinLayout(), x_expand: true, y_expand: true,
            x_align: Clutter.ActorAlign.FILL, y_align: Clutter.ActorAlign.FILL,
        });
        this._bg = new St.Widget({ style_class: 'ytmusic-float-bg', x_expand: true, y_expand: true });
        this._box.add_child(this._bg);
        // the picture (and its frosted edge) on a layer of its own: the
        // see-through slider fades only this, the glass stays on (its rim,
        // the rain on it, a faint frosting), like a real pane in front of a
        // dimmed picture. Drawn as one picture: the video's shader ignores
        // its parent's opacity.
        this._vid = new St.Widget({
            layout_manager: new Clutter.BinLayout(), x_expand: true, y_expand: true,
            x_align: Clutter.ActorAlign.FILL, y_align: Clutter.ActorAlign.FILL,
        });
        this._vid.set_offscreen_redirect(Clutter.OffscreenRedirect.ALWAYS);
        this._box.add_child(this._vid);
        this._view = feed.attach(this._vid, 'plain');
        // glass finish: frosted edges on hover, a thin glass rim on top
        this._frost = new FrostEdge(this._vid, this._view);
        // rain on the glass, over the picture, under the rim
        this._drops = new WaterDrops(this._box, this._view, this._vid);
        this._rim = new GlassRim(feed);
        this._box.add_child(this._rim.actor);
        this.actor.add_child(this._box);

        // controls: title + "back to the top bar" along the top, buttons and
        // the see-through slider along the bottom, over a soft shade
        // the controls' dark shades, drawn in the video's own outline (CSS
        // rounds with circles: a sliver of bright video showed in each corner)
        this._shade = new St.DrawingArea({
            reactive: false, opacity: 0, x_expand: true, y_expand: true,
            x_align: Clutter.ActorAlign.FILL, y_align: Clutter.ActorAlign.FILL,
        });
        this._shade.connect('repaint', a => this._paintShade(a));
        this.actor.add_child(this._shade);
        this._ui = new St.BoxLayout({
            vertical: true, x_expand: true, y_expand: true, opacity: 0,
            x_align: Clutter.ActorAlign.FILL, y_align: Clutter.ActorAlign.FILL,
        });
        const top = this._top = new St.BoxLayout({ style_class: 'ytmusic-float-top', x_expand: true });
        this._title = new St.Label({ style_class: 'ytmusic-float-title', x_expand: true, y_align: Clutter.ActorAlign.CENTER });
        this._title.clutter_text.ellipsize = 3;     // Pango END
        top.add_child(this._title);
        // red cross: video off (the song keeps playing, like any song) until
        // "Show the video" is switched on again
        const close = this._close = iconButton('window-close-symbolic', 14, 'ytmusic-float-close', () => this._ctl.close?.());
        close.accessible_name = 'Turn the video off';
        top.add_child(close);
        this._ui.add_child(top);
        this._controls = [close];
        this._ui.add_child(new St.Widget({ y_expand: true }));

        const bottom = this._bottom = new St.BoxLayout({ style_class: 'ytmusic-float-bottom', x_expand: true });
        const prev = iconButton('media-skip-backward-symbolic', 14, '', () => this._ctl.previous?.());
        bottom.add_child(prev);
        this._play = iconButton('media-playback-pause-symbolic', 16, 'ytmusic-float-play', () => this._ctl.playPause?.());
        bottom.add_child(this._play);
        const next = iconButton('media-skip-forward-symbolic', 14, '', () => this._ctl.next?.());
        bottom.add_child(next);
        bottom.add_child(new St.Widget({ x_expand: true }));
        // the other style: the whole video pill (it has its own switch back)
        const swap = this._swap = iconButton('audio-x-generic-symbolic', 14, '', () => {
            this._settings.set_string('float-style', 'pill');
        });
        swap.accessible_name = 'Show as the video pill';
        bottom.add_child(swap);
        // "back to the top bar" sits just left of the opacity slider
        const dock = iconButton('go-top-symbolic', 14, '', () => this._ctl.dock?.());
        dock.accessible_name = 'Back to the top bar';
        bottom.add_child(dock);
        bottom.add_child(new St.Icon({
            icon_name: 'view-reveal-symbolic', icon_size: 13, style_class: 'ytmusic-float-icon',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._slider = new Slider.Slider((this._opacitySetting() - 20) / 80);
        this._slider.add_style_class_name('ytmusic-float-slider');
        this._slider.y_align = Clutter.ActorAlign.CENTER;
        this._slider.connect('notify::value', () => {
            const pct = Math.round(20 + this._slider.value * 80);
            if (pct !== this._opacitySetting()) this._settings.set_int('float-opacity', pct);
        });
        bottom.add_child(this._slider);
        this._controls.push(prev, this._play, next, swap, dock, this._slider);
        // hover labels: each button's name
        addTip(close, 'Turn the video off');
        addTip(prev, 'Previous');
        addTip(this._play, () => (this._ctl.playing?.() ? 'Pause' : 'Play'));
        addTip(next, 'Next');
        addTip(swap, 'Show as the video pill');
        addTip(dock, 'Back to the top bar');
        addTip(this._slider, 'Opacity');
        this._ui.add_child(bottom);
        this.actor.add_child(this._ui);

        // pill style: the top bar's whole video pill, floating
        this._fp = new FloatPill(feed, settings, ctl);
        this.actor.add_child(this._fp.actor);
        this._applyStyle();
        this._applyBright();
        // the title and buttons sit UNDER the glass: the rain's drops bend
        // them and catch the light on them, the mist veils them
        this._drops.addOver(this._ui);

        this.actor.connect('button-press-event', (_a, ev) => this._press(ev, 'move'));
        this.actor.connect('motion-event', (_a, ev) => this._motion(ev));
        // any border or corner of the window resizes it too
        this.actor.connect('captured-event', (_a, ev) => {
            const t = ev.type();
            if (t === Clutter.EventType.BUTTON_PRESS && !this._drag) {
                const [ex, ey] = this._onControl(ev) ? [0, 0] : this._edgeAt(ev);
                if (ex || ey) return this._press(ev, 'size', ex, ey);
            } else if (t === Clutter.EventType.MOTION && !this._drag) {
                this._setCursor(this._onControl(ev) ? Meta.Cursor.DEFAULT : edgeCursor(...this._edgeAt(ev)));
            } else if (t === Clutter.EventType.LEAVE && !this._drag) {
                this._setCursor(Meta.Cursor.DEFAULT);
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this.actor.connect('button-release-event', (_a, ev) => this._release(ev));
        this.actor.connect('scroll-event', (_a, ev) => {
            const d = ev.get_scroll_direction();
            const step = d === Clutter.ScrollDirection.UP ? 5 : d === Clutter.ScrollDirection.DOWN ? -5 : 0;
            if (!step) return Clutter.EVENT_PROPAGATE;
            this._settings.set_int('float-opacity', Math.max(20, Math.min(100, this._opacitySetting() + step)));
            return Clutter.EVENT_STOP;
        });
        this._setId = settings.connect('changed', (_s, key) => {
            if (key === 'float-opacity') {
                const v = (this._opacitySetting() - 20) / 80;
                if (Math.abs(this._slider.value - v) > 0.01) this._slider.value = v;
                this._fp.syncOpacity();
            } else if (key === 'float-width' || key === 'float-x' || key === 'float-y') {
                if (!this._drag && !this._saving) this._place();
            } else if (key === 'float-style') {
                this._applyStyle();
                if (this.actor.visible) this._place();
            } else if (key === 'pill-brightness') {
                this._applyBright();
                this._fp.syncOpacity();
            }
        });

        // ambient light + shadow round the window, under it, click-through
        this._amb = new FloatAmbient(feed);
        Main.layoutManager.addTopChrome(this._amb.actor, { affectsInputRegion: false, trackFullscreen: false });
        Main.layoutManager.addTopChrome(this.actor, { affectsInputRegion: true, trackFullscreen: false });
        this._monId = Main.layoutManager.connect('monitors-changed', () => this._place());
    }

    // the style setting: the video alone, or the top bar's whole video pill
    _applyStyle() {
        this._pill = this._settings.get_string('float-style') === 'pill';
        for (const a of [this._box, this._shade, this._ui]) a.visible = !this._pill;
        this._fp.actor.visible = this._pill;
        this._shapeKey = null;
    }

    // the video's brightness (a setting, shared with the pill): the picture alone
    _applyBright() {
        if (!this._brightFx) {
            this._brightFx = new Clutter.BrightnessContrastEffect();
            this._brightFx.enabled = false;
            this._view.actor.add_effect(this._brightFx);
        }
        const pct = Math.max(30, Math.min(100, this._settings.get_int('pill-brightness')));
        const on = pct < 100;
        if (this._brightFx.enabled !== on) this._brightFx.enabled = on;
        if (on) { const b = pct / 100 - 1; this._brightFx.set_brightness_full(b, b, b); }
    }

    // the whole window's shape: the video's, or the video pill's
    _shapeAspect() {
        if (!this._pill) return this._aspect();
        const sf = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
        const W = this.actor.visible && this.actor.width > 0 ? this.actor.width : this._settings.get_int('float-width') * sf;
        const ph = this._fp.heightFor(W);
        return this._fp.widthFor(ph) / ph;
    }

    _opacitySetting() {
        return Math.max(20, Math.min(100, this._settings.get_int('float-opacity')));
    }

    // picture shape: the video's own (without bars), kept sane
    _aspect() {
        const a = this._feed.aspect;
        return a > 0.45 && a < 2.6 ? a : 16 / 9;
    }

    _workArea() {
        const i = Main.layoutManager.primaryIndex;
        return Main.layoutManager.getWorkAreaForMonitor(i);
    }

    // size and place from the settings, always kept on the screen
    _place(w = null, x = null, y = null) {
        const wa = this._workArea();
        const sf = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
        let W = w ?? this._settings.get_int('float-width') * sf;
        W = Math.max(MIN_W * sf, Math.min(wa.width * 0.9, W));
        let H;
        if (this._pill) {
            // the video pill: as tall as fits the width (its own measures),
            // then exactly as wide as that pill
            let ph = Math.max(56 * sf, Math.min(wa.height * 0.85, this._fp.heightFor(W)));
            ph = Math.round(ph);
            W = this._fp.widthFor(ph);
            H = ph;
        } else {
            const a = this._shapeAspect();
            H = W / a;
            if (H > wa.height * 0.85) { H = wa.height * 0.85; W = H * a; }
            W = Math.round(W); H = Math.round(H);
        }
        let X = x ?? this._settings.get_int('float-x');
        let Y = y ?? this._settings.get_int('float-y');
        // -1 = never placed: bottom right, clear of the edges
        if (x === null && X < 0) X = wa.x + wa.width - W - MARGIN * sf;
        if (y === null && Y < 0) Y = wa.y + wa.height - H - MARGIN * sf;
        X = Math.round(Math.max(wa.x, Math.min(wa.x + wa.width - W, X)));
        Y = Math.round(Math.max(wa.y, Math.min(wa.y + wa.height - H, Y)));
        this.actor.set_position(X, Y);
        this.actor.set_size(W, H);
        this._placedAspect = this._pill ? null : this._shapeAspect();
    }

    // which border the pointer is on: -1 left/top, 1 right/bottom, 0 none
    _edgeAt(ev) {
        const [px, py] = ev.get_coords();
        const [ok, lx, ly] = this.actor.transform_stage_point(px, py);
        if (!ok) return [0, 0];
        const sf = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
        const e = EDGE * sf, w = this.actor.width, h = this.actor.height;
        const ui = !this._pill && this._ui.opacity > 0;
        // around any button or the slider: never a resize, so a click or an
        // opacity drag is never taken for a resize (and the other way round)
        const g = CLOSE_GAP * sf;
        const boxes = [];
        const ctls = this._pill ? this._fp.controls : ui ? this._controls : [];
        if (ctls.length) {
            for (const a of ctls) {
                if (!a.visible) continue;
                const [ok2, bx, by] = a.transform_stage_point(px, py);
                if (ok2 && bx > -g && by > -g && bx < a.width + g && by < a.height + g)
                    return [0, 0];
                const [ax, ay] = a.get_transformed_position();
                const [, x0, y0] = this.actor.transform_stage_point(ax, ay);
                boxes.push([x0, y0, x0 + a.width, y0 + a.height]);
            }
        }
        const c = CORNER * sf;
        const cx = lx < c ? -1 : lx > w - c ? 1 : 0;
        const cy = ly < c ? -1 : ly > h - c ? 1 : 0;
        if (cx && cy) {
            // a corner with a control in it: just the outer strip resizes
            const zx0 = cx < 0 ? 0 : w - c, zy0 = cy < 0 ? 0 : h - c;
            const busy = boxes.some(([x0, y0, x1, y1]) =>
                x1 > zx0 - g && x0 < zx0 + c + g && y1 > zy0 - g && y0 < zy0 + c + g);
            if (busy) {
                const t = TR_EDGE * sf;
                const onX = cx < 0 ? lx < t : lx > w - t;
                const onY = cy < 0 ? ly < t : ly > h - t;
                return onX || onY ? [cx, cy] : [0, 0];
            }
        }
        if (cx && cy) return [cx, cy];
        const ex = lx < e ? -1 : lx > w - e ? 1 : 0;
        const ey = ly < e ? -1 : ly > h - e ? 1 : 0;
        return [ex, ey];
    }

    // a button or the slider: a press there stays a click
    _onControl(ev) {
        for (let a = ev.get_source(); a && a !== this.actor; a = a.get_parent())
            if (a instanceof St.Button || a instanceof Slider.Slider) return true;
        return false;
    }

    _setCursor(c) {
        if (this._cursor === c) return;
        this._cursor = c;
        global.display.set_cursor(c);
    }

    _press(ev, mode, ex = 0, ey = 0) {
        if (ev.get_button() !== 1 || this._drag) return Clutter.EVENT_PROPAGATE;
        const [px, py] = ev.get_coords();
        this._drag = {
            mode, ex, ey, px, py, moved: false,
            x: this.actor.x, y: this.actor.y, w: this.actor.width, h: this.actor.height,
        };
        this._grab = global.stage.grab(this.actor);
        return Clutter.EVENT_STOP;
    }

    _motion(ev) {
        const d = this._drag;
        if (!d) return Clutter.EVENT_PROPAGATE;
        const [px, py] = ev.get_coords();
        const dx = px - d.px, dy = py - d.py;
        if (!d.moved && Math.hypot(dx, dy) < 4) return Clutter.EVENT_STOP;
        d.moved = true;
        if (d.mode === 'move') this._place(d.w, d.x + dx, d.y + dy);
        else {
            // the dragged border follows the pointer, the opposite one stays
            // put, the shape stays the video's
            const a = this._shapeAspect();
            const ww = d.w + dx * d.ex, wh = (d.h + dy * d.ey) * a;
            const w = d.ex && d.ey ? Math.max(ww, wh) : d.ex ? ww : wh;
            this._place(w, d.x, d.y);
            const W = this.actor.width, H = this.actor.height;
            if (d.ex < 0 || d.ey < 0 || !d.ex || !d.ey) {
                // left/top borders: keep the right/bottom fixed; one-border
                // drags: keep the other axis centred
                const x = d.ex < 0 ? d.x + d.w - W : d.ex ? d.x : d.x + (d.w - W) / 2;
                const y = d.ey < 0 ? d.y + d.h - H : d.ey ? d.y : d.y + (d.h - H) / 2;
                this._place(W, x, y);
            }
        }
        return Clutter.EVENT_STOP;
    }

    _release(ev) {
        const d = this._drag;
        if (!d || ev.get_button() !== 1) return Clutter.EVENT_PROPAGATE;
        this._drag = null;
        this._grab?.dismiss();
        this._grab = null;
        this._setCursor(Meta.Cursor.DEFAULT);
        if (d.moved) {
            // read all three first: saving one used to re-place the window
            // from the others' OLD values (it jumped back up, or back to its
            // old size)
            const sf = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
            const x = Math.round(this.actor.x), y = Math.round(this.actor.y);
            const w = Math.round(this.actor.width / sf);
            this._saving = true;
            try {
                this._settings.set_int('float-x', x);
                this._settings.set_int('float-y', y);
                this._settings.set_int('float-width', w);
            } finally {
                this._saving = false;
            }
        } else if (d.mode === 'move') {
            this._ctl.playPause?.();       // a click on the picture
        }
        return Clutter.EVENT_STOP;
    }

    // per animation tick; want = the video should be on show here
    update(dt, want) {
        want = want && this._feed.hasFrame;
        const target = want ? 1 : 0;
        this._k += (target - this._k) * Math.min(1, dt * 7);
        if (Math.abs(target - this._k) < 0.01) this._k = target;
        const show = this._k > 0;
        if (show && !this.actor.visible) {
            this._place();
            this.actor.show();
        }
        if (!show) {
            if (this.actor.visible) this.actor.hide();
            this._amb.update(this.actor, 0, false);
            this._frost.update(0, null);
            this._drops.update(false, null);
            this._view.update(dt, false);
            this._fp.update(dt, false, 0);
            return false;
        }
        // the video's shape changed (another video): keep its proportions
        if (!this._drag && !this._pill && Math.abs(this._shapeAspect() - (this._placedAspect ?? 0)) > 0.02) this._place();
        // the window fades in/out as a whole; the slider fades the picture
        const op = Math.round(255 * this._k);
        if (this.actor.opacity !== op) this.actor.opacity = op;
        const vo = Math.round(255 * this._opacitySetting() / 100);
        if (this._vid.opacity !== vo) this._vid.opacity = vo;
        const hv = this.actor.hover || !!this._drag ? 1 : 0;
        this._hoverK += (hv - this._hoverK) * Math.min(1, dt * (hv ? 12 : 5));
        if (Math.abs(hv - this._hoverK) < 0.01) this._hoverK = hv;
        const uo = Math.round(255 * this._hoverK);
        this._drops.overClear = !this._settings.get_boolean('dim-controls');
        if (this._ui.opacity !== uo) this._ui.opacity = uo;
        if (this._shade.opacity !== uo) this._shade.opacity = uo;
        if (this._hoverK > 0) {
            const t = this._ctl.title?.() ?? '';
            if (this._title.text !== t) this._title.text = t;
            const ic = this._ctl.playing?.() ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic';
            if (this._play.child.icon_name !== ic) this._play.child.icon_name = ic;
        }
        this._fp.update(dt, this._pill, this._hoverK);
        if (this._pill) {
            this._view.update(dt, false);
            this._frost.update(0, null);
            this._drops.update(false, null);
            const W = this.actor.width, H = this.actor.height;
            this._amb.update(this.actor, this._k, this._settings.get_boolean('ambient'), this._hoverK,
                this._opacitySetting() / 100, cornerExt(pillRadius(H), H, W));
            return true;
        }
        this._view.update(dt, want);
        try { this._stepGlass(); } catch (e) {
            if (!this._glassErr) { this._glassErr = true; console.warn('ytmusic: float glass:', e.message); }
        }
        return true;
    }

    // the glass finish: same outline as the video (video.js, plain mode)
    _stepGlass() {
        const box = this._box.get_allocation_box();
        const w = box.get_width(), h = box.get_height();
        const sf = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
        const e = Math.max(0, Math.min(Math.min(16, h * 0.1) * 1.9, h / 2, w / 2));
        const vis = this._opacitySetting() / 100;
        this._amb.update(this.actor, this._k, this._settings.get_boolean('ambient'), this._hoverK, vis);
        // hover: a narrow, light frost and a soft glow in the video's own
        // colour, both along the video's exact outline
        const glass = this._settings.get_boolean('glass');
        if (this._rim.actor.visible !== glass) this._rim.actor.visible = glass;
        // the opacity slider is for the video alone (like the pill's
        // brightness): the glass (rim) and the rain stay as they are
        if (this._rim.actor.opacity !== 255) this._rim.actor.opacity = 255;
        if (glass) this._rim.update(this._hoverK, 1);
        this._drops.update(this._settings.get_boolean('condensation'),
            { r: [e, e, e, e], amount: 1.0, alpha: 1, vis: 1, pad: true, grow: this._settings.get_string('rain-strength') });
        this._frost.update(glass ? this._hoverK : 0, {
            r: [e, e, e, e], fadeR: 0, pad: true,
            band: Math.max(9 * sf, Math.min(20 * sf, Math.min(w, h) * 0.06)),
            blur: Math.round(6 * sf),
            glow: 0.35, glowW: Math.round(8 * sf), glowColour: this._rim.colour,
        });
        const sk = `${Math.round(w)}x${Math.round(h)}|${Math.round(this._top.height)}|${Math.round(this._bottom.height)}`;
        if (sk !== this._shadeKey) {
            this._shadeKey = sk;
            this._shade.queue_repaint();
        }
    }

    // a new song: its condensation starts over
    newSong() { this._drops.restart(); this._fp.restart(); }

    get visible() { return this.actor.visible; }

    // top and bottom shades under the controls, clipped to the video's outline
    _paintShade(area) {
        const cr = area.get_context();
        try {
            const [w, h] = area.get_surface_size();
            if (w < 8 || h < 8) return;
            squirclePath(cr, 0, 0, w, h, Math.min(16, h * 0.1));
            cr.clip();
            const th = Math.min(h / 2, this._top.height || 0);
            const bh = Math.min(h / 2, this._bottom.height || 0);
            if (th > 1) {
                const g = new Cairo.LinearGradient(0, 0, 0, th);
                g.addColorStopRGBA(0, 0, 0, 0, 0.72);
                g.addColorStopRGBA(1, 0, 0, 0, 0);
                cr.setSource(g);
                cr.rectangle(0, 0, w, th);
                cr.fill();
            }
            if (bh > 1) {
                const g = new Cairo.LinearGradient(0, h - bh, 0, h);
                g.addColorStopRGBA(0, 0, 0, 0, 0);
                g.addColorStopRGBA(1, 0, 0, 0, 0.78);
                cr.setSource(g);
                cr.rectangle(0, h - bh, w, bh);
                cr.fill();
            }
        } finally {
            cr.$dispose();
        }
    }

    destroy() {
        if (this._cursor !== undefined && this._cursor !== Meta.Cursor.DEFAULT)
            global.display.set_cursor(Meta.Cursor.DEFAULT);
        this._grab?.dismiss();
        this._grab = null;
        if (this._setId) this._settings.disconnect(this._setId);
        this._setId = 0;
        if (this._monId) Main.layoutManager.disconnect(this._monId);
        this._monId = 0;
        Main.layoutManager.removeChrome(this.actor);
        this.actor.destroy();
        Main.layoutManager.removeChrome(this._amb.actor);
        this._amb.destroy();
    }
}
