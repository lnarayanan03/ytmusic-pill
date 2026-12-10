'use strict';

// Hover labels: rest the pointer on a button of the video (top bar video
// pill, floating pill, floating video) and its name shows just above it
// (below it when there is no room above, e.g. in the top bar). One shared
// label for the whole extension; not used on the plain music pill.

import St from 'gi://St';
import GLib from 'gi://GLib';
import Clutter from 'gi://Clutter';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const DELAY = 450;   // ms of hovering before the name shows

let label = null;
let timer = 0;
let owner = null;

function cancel() {
    if (timer) { GLib.source_remove(timer); timer = 0; }
}

function hide(actor = null) {
    if (actor && owner !== actor) return;
    cancel();
    owner = null;
    if (label) {
        label.remove_all_transitions();
        label.ease({ opacity: 0, duration: 100, onComplete: () => label?.hide() });
    }
}

function show(actor, text) {
    if (!actor.mapped || !text) return;
    if (!label) {
        label = new St.Label({ style_class: 'ytmusic-tip', opacity: 0, visible: false });
        Main.layoutManager.uiGroup.add_child(label);
    }
    owner = actor;
    label.text = text;
    label.show();
    Main.layoutManager.uiGroup.set_child_above_sibling(label, null);
    const [x, y] = actor.get_transformed_position();
    const [w, h] = actor.get_transformed_size();
    const [, , lw, lh] = label.get_preferred_size();
    const mon = Main.layoutManager.findMonitorForActor(actor) ?? Main.layoutManager.primaryMonitor;
    const gap = 6;
    let ty = y - lh - gap;
    if (ty < mon.y + Main.panel.height + 2 || y < mon.y + Main.panel.height) ty = y + h + gap;
    let tx = Math.round(x + w / 2 - lw / 2);
    tx = Math.max(mon.x + 4, Math.min(mon.x + mon.width - lw - 4, tx));
    label.set_position(tx, Math.round(ty));
    label.remove_all_transitions();
    label.ease({ opacity: 255, duration: 120, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
}

// text: a string, or a function giving it at the moment it shows (e.g.
// Play / Pause)
export function addTip(actor, text) {
    actor.track_hover = true;
    const get = () => (typeof text === 'function' ? text() : text);
    actor.connect('notify::hover', () => {
        if (actor.hover) {
            cancel();
            timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, DELAY, () => {
                timer = 0;
                if (actor.hover) show(actor, get());
                return GLib.SOURCE_REMOVE;
            });
        } else {
            hide(actor);
        }
    });
    actor.connect('button-press-event', () => { hide(actor); return Clutter.EVENT_PROPAGATE; });
    actor.connect('notify::mapped', () => { if (!actor.mapped) hide(actor); });
    actor.connect('destroy', () => hide(actor));
}

// extension disabled: the shared label goes too
export function destroyTips() {
    cancel();
    owner = null;
    label?.destroy();
    label = null;
}
