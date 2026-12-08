'use strict';

import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const SIZES = [['small', 'Small'], ['medium', 'Medium'], ['large', 'Large'], ['huge', 'Huge (as big as fits before the clock)']];
const YT_SIZES = [['same', 'Same as songs'], ['large', 'Large'], ['bigger', 'Bigger'], ['max', 'Biggest']];
const TAILS = [['glow', 'Soft colour glow'], ['reflection', 'Blurred reflection']];
const POSITIONS = [['left', 'Left (next to the clock)'], ['right', 'Right']];

// A combo row kept in step with a string setting (both ways).
function comboRow(settings, key, title, subtitle, items) {
    const row = new Adw.ComboRow({ title, subtitle, model: Gtk.StringList.new(items.map(i => i[1])) });
    const load = () => {
        const i = items.findIndex(it => it[0] === settings.get_string(key));
        if (i >= 0 && row.selected !== i) row.selected = i;
    };
    load();
    const id = settings.connect(`changed::${key}`, load);
    row.connect('notify::selected', () => {
        const v = items[row.selected]?.[0];
        if (v && v !== settings.get_string(key)) settings.set_string(key, v);
    });
    row.connect('destroy', () => settings.disconnect(id));
    return row;
}

function switchRow(settings, key, title, subtitle) {
    const row = new Adw.SwitchRow({ title, subtitle });
    settings.bind(key, row, 'active', 0);
    return row;
}

export default class YTMusicPillPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(620, 640);

        // ---------------- Video ----------------
        const videoPage = new Adw.PreferencesPage({ title: 'Video', icon_name: 'video-display-symbolic' });
        window.add(videoPage);

        const videoGroup = new Adw.PreferencesGroup({
            title: 'Song video',
            description: 'While a song (or a youtube.com video) plays, the pill becomes its video and the top bar grows taller to fit it. Livestreams play at their live point.',
        });
        videoPage.add(videoGroup);
        const playRow = switchRow(settings, 'play-video', 'Play the video in the pill',
            'Off = always the small music pill. Also in quick settings ("Song video").');
        videoGroup.add(playRow);
        const sizeRow = comboRow(settings, 'video-size', 'Video size (songs)',
            'How much taller the top bar gets while a song\'s video plays', SIZES);
        videoGroup.add(sizeRow);
        const ytRow = comboRow(settings, 'yt-size', 'Video size (youtube.com)',
            'How much taller the top bar gets while a youtube.com video plays (windows move down, nothing is covered)', YT_SIZES);
        videoGroup.add(ytRow);

        const lookGroup = new Adw.PreferencesGroup({ title: 'Look' });
        videoPage.add(lookGroup);
        lookGroup.add(comboRow(settings, 'tail-style', 'Video extension style',
            'How the part of the pill to the right of the video looks', TAILS));
        lookGroup.add(switchRow(settings, 'ambient', 'Ambient light',
            'A soft glow in the video\'s colours around the pill while the video plays'));

        for (const w of [sizeRow, ytRow, lookGroup])
            settings.bind('play-video', w, 'sensitive', 0);

        // ---------------- Panel ----------------
        const panelPage = new Adw.PreferencesPage({ title: 'Panel', icon_name: 'preferences-system-symbolic' });
        window.add(panelPage);

        const panelGroup = new Adw.PreferencesGroup({ title: 'Panel' });
        panelPage.add(panelGroup);
        panelGroup.add(switchRow(settings, 'show-track-label', 'Show track name in panel',
            'Artist and title next to the pill\'s buttons'));
        panelGroup.add(switchRow(settings, 'show-panel-controls', 'Show playback buttons in panel',
            'Previous, play/pause and next inline'));
        panelGroup.add(comboRow(settings, 'panel-position', 'Panel position',
            'Applies after logging out and back in', POSITIONS));

        const displayGroup = new Adw.PreferencesGroup({ title: 'Display' });
        panelPage.add(displayGroup);
        const titleLenRow = new Adw.SpinRow({
            title: 'Maximum title length',
            subtitle: 'Characters shown in the panel before the title is cut',
            adjustment: new Gtk.Adjustment({ lower: 10, upper: 100, step_increment: 5 }),
        });
        settings.bind('max-title-length', titleLenRow, 'value', 0);
        displayGroup.add(titleLenRow);
    }
}
