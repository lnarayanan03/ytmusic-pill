'use strict';

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import { QuickToggle, SystemIndicator } from 'resource:///org/gnome/shell/ui/quickSettings.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

import { PlayerWatcher } from './player.js';
import { YTMusicIndicator } from './indicator.js';
import { destroyTips } from './tip.js';

// Quick settings: the song's video in the pill, on or off. Bound to the
// play-video setting, so the pill and the settings window follow at once.
const VideoToggle = GObject.registerClass(
class VideoToggle extends QuickToggle {
    _init(settings) {
        super._init({ title: 'Song video', subtitle: 'In the music pill', iconName: 'video-x-generic-symbolic', toggleMode: true });
        settings.bind('play-video', this, 'checked', Gio.SettingsBindFlags.DEFAULT);
    }
});

const VideoIndicator = GObject.registerClass(
class VideoIndicator extends SystemIndicator {
    _init(settings) {
        super._init();
        this.quickSettingsItems.push(new VideoToggle(settings));
    }
});

export default class YTMusicPillExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._qs = new VideoIndicator(this._settings);
        Main.panel.statusArea.quickSettings.addExternalIndicator(this._qs);

        this._indicator = new YTMusicIndicator(this._settings);
        // left = the end of the left box, in the empty run up to the clock
        // (the clock stays centred, the right side keeps its full width)
        const side = this._settings.get_string('panel-position') === 'right' ? 'right' : 'left';
        Main.panel.addToStatusArea(this.uuid, this._indicator, 99, side);
        if (side === 'left') {
            this._fitToPanel();
            // other left-side items come and go: look again every 2 s
            this._fitId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 2, () => {
                this._fitToPanel();
                return GLib.SOURCE_CONTINUE;
            });
        }

        // going to sleep: pause the music (locking the screen does it in
        // disable(), which GNOME calls when the lock screen comes up)
        this._sleepId = Gio.DBus.system.signal_subscribe(
            'org.freedesktop.login1', 'org.freedesktop.login1.Manager', 'PrepareForSleep',
            '/org/freedesktop/login1', null, Gio.DBusSignalFlags.NONE,
            (_c, _s, _p, _i, _n, params) => {
                const [sleeping] = params.deepUnpack();
                if (sleeping) this._pauseMusic();
            });

        this._players = new PlayerWatcher();
        this._players.onActiveChanged = player => this._indicator?.setPlayer(player);
        this._players.start()
            .then(() => this._indicator?.setPlayer(this._players?.activePlayer ?? null))
            .catch(e => console.error('ytmusic-pill: start failed:', e));
    }

    // The title gets what is left between the other left items and the
    // centred clock, minus a little breathing room.
    _fitToPanel() {
        if (!this._indicator) return;
        const panel = Main.panel, box = panel._leftBox, mine = this._indicator.container;
        if (mine.get_parent() === box && box.get_last_child() !== mine)
            box.set_child_above_sibling(mine, null);        // stay last, next to the clock
        const others = box.get_children()
            .filter(c => c !== mine && c.visible)
            .reduce((sum, c) => sum + c.get_preferred_width(-1)[1], 0);
        const [, clockW] = panel._centerBox.get_preferred_width(-1);
        const chrome = this._indicator.chromeWidth;
        // null = the pill is grown (video): keep the last cap
        if (chrome !== null) this._indicator.setTextCap((panel.width - clockW) / 2 - others - 28 - chrome);
    }

    // pause whatever is playing (Caffeine or not: it only keeps the screen awake)
    _pauseMusic() {
        const p = this._players?.activePlayer;
        if (p?.isPlaying) p.pause();
    }

    disable() {
        destroyTips();
        // the screen is being locked (not the extension switched off or a
        // log out): pause the music before the player is let go
        if (Main.sessionMode.isLocked) this._pauseMusic();
        if (this._sleepId) Gio.DBus.system.signal_unsubscribe(this._sleepId);
        this._sleepId = 0;
        if (this._fitId) GLib.source_remove(this._fitId);
        this._fitId = 0;
        this._players?.stop();
        this._players = null;
        this._indicator?.destroy();
        this._indicator = null;
        this._qs?.quickSettingsItems.forEach(i => i.destroy());
        this._qs?.destroy();
        this._qs = null;
        this._settings = null;
    }
}
