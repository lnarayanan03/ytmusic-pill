'use strict';

// Settings window: three pages, each about one thing.
//   Video       - the song's video: on/off, where it plays, its size and look
//   Visualiser  - the bars, the beat effects (glow, shake, size), sound source
//   Panel       - what the pill shows in the top bar

import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const PLACES = [['pill', 'In the top bar'], ['float', 'In a floating window']];
const SIZES = [['small', 'Small'], ['medium', 'Medium'], ['large', 'Large'], ['huge', 'Huge (as big as fits before the clock)'], ['custom', 'Custom (drag the pill\'s corner)']];
const YT_SIZES = [['same', 'Same as songs'], ['large', 'Large'], ['bigger', 'Bigger'], ['max', 'Biggest'], ['custom', 'Custom (drag the pill\'s corner)']];
const FLOAT_STYLES = [['video', 'Video alone'], ['pill', 'Pill with the video below']];
const TAILS = [['glow', 'Soft colour glow'], ['reflection', 'Blurred reflection']];
const VIZ = [['full', 'Full (bars across the whole pill)'], ['compact', 'Compact (small bars at the left)'], ['off', 'Off']];
const STRENGTHS = [['soft', 'Soft'], ['medium', 'Medium'], ['strong', 'Strong']];
const RAIN = [['same', 'Stays light'], ['more', 'A bit stronger'], ['most', 'Stronger']];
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

// a percent slider row kept in step with an int setting (both ways)
function percentRow(settings, key, title, subtitle, min, max) {
    const row = new Adw.ActionRow({ title, subtitle });
    const scale = Gtk.Scale.new_with_range(Gtk.Orientation.HORIZONTAL, min, max, 5);
    scale.set_hexpand(true);
    scale.set_size_request(220, -1);
    scale.set_value(settings.get_int(key));
    scale.set_format_value_func((_s, v) => `${Math.round(v)}%`);
    scale.set_draw_value(true);
    scale.connect('value-changed', () => {
        const v = Math.round(scale.get_value());
        if (v !== settings.get_int(key)) settings.set_int(key, v);
    });
    const id = settings.connect(`changed::${key}`, () => {
        const v = settings.get_int(key);
        if (Math.round(scale.get_value()) !== v) scale.set_value(v);
    });
    scale.connect('destroy', () => settings.disconnect(id));
    row.add_suffix(scale);
    return row;
}

// a group shown only while a string setting has one of the given values
function showWhen(settings, key, values, ...widgets) {
    const sync = () => {
        const on = values.includes(settings.get_string(key));
        for (const w of widgets) w.visible = on;
    };
    sync();
    const id = settings.connect(`changed::${key}`, sync);
    widgets[0].connect('destroy', () => settings.disconnect(id));
}

export default class YTMusicPillPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(640, 720);
        window.search_enabled = false;

        // ================= Video =================
        const videoPage = new Adw.PreferencesPage({ title: 'Video', icon_name: 'video-display-symbolic' });
        window.add(videoPage);

        const main = new Adw.PreferencesGroup({
            title: 'Song video',
            description: 'The video of the song that is playing (YouTube Music, YouTube, Spotify or any other player). '
                + 'For songs without their own video, it is found on YouTube by the song\'s name and artist.',
        });
        videoPage.add(main);
        main.add(switchRow(settings, 'play-video', 'Show the video',
            'Off = the plain music pill. Also in quick settings ("Song video").'));
        const placeRow = comboRow(settings, 'video-place', 'Where it plays',
            'In the top bar: the pill becomes the video. Floating window: the pill stays small and the video gets its own window you can move anywhere.',
            PLACES);
        main.add(placeRow);
        settings.bind('play-video', placeRow, 'sensitive', 0);
        const brRow = percentRow(settings, 'pill-brightness', 'Brightness',
            'How bright the video is, in the top bar and the floating window (only the picture, the glass and controls stay as they are). Also the slider on the top bar video while you hover it.', 30, 100);
        main.add(brRow);
        settings.bind('play-video', brRow, 'sensitive', 0);
        const hpRow = switchRow(settings, 'float-hide-paused', 'Hide while paused',
            'On = the video goes away when you pause (the top bar goes back to the small pill, the floating window closes) and comes back when you play. Off = it stays on the paused picture.');
        main.add(hpRow);
        settings.bind('play-video', hpRow, 'sensitive', 0);
        const dimRow = switchRow(settings, 'dim-controls', 'Dim title and buttons',
            'On = the title and buttons on the video fade down about a second after the pointer leaves, and light up when you hover. Off = they always stay bright. The visualiser and the progress line are always bright.');
        main.add(dimRow);
        settings.bind('play-video', dimRow, 'sensitive', 0);

        // --- in the top bar
        const barGroup = new Adw.PreferencesGroup({ title: 'In the top bar' });
        videoPage.add(barGroup);
        barGroup.add(comboRow(settings, 'video-size', 'Size for songs',
            'How much taller the top bar gets while a song\'s video plays. Or hover the video and drag its bottom-right corner.', SIZES));
        barGroup.add(comboRow(settings, 'yt-size', 'Size for youtube.com',
            'Windows move down, nothing is covered', YT_SIZES));
        barGroup.add(comboRow(settings, 'tail-style', 'Beside the video',
            'How the part of the pill right of the video looks', TAILS));
        barGroup.add(switchRow(settings, 'ambient', 'Ambient light',
            'A soft glow in the video\'s colours around the pill'));
        settings.bind('play-video', barGroup, 'sensitive', 0);

        // --- floating window
        const floatGroup = new Adw.PreferencesGroup({
            title: 'Floating window',
            description: 'Drag the video to move it, drag its corner to resize. Hover for the controls; '
                + 'click the picture to play or pause; scroll on it to change how see-through it is.',
        });
        videoPage.add(floatGroup);
        floatGroup.add(comboRow(settings, 'float-style', 'Style',
            'Video alone, or the whole video pill from the top bar (video, rolling title, buttons, visualiser), floating. The button on the window switches too.',
            FLOAT_STYLES));
        const opRow = new Adw.ActionRow({ title: 'Opacity', subtitle: 'Lower = see through it to your work' });
        const opScale = Gtk.Scale.new_with_range(Gtk.Orientation.HORIZONTAL, 20, 100, 5);
        opScale.set_hexpand(true);
        opScale.set_size_request(220, -1);
        opScale.set_value(settings.get_int('float-opacity'));
        opScale.set_format_value_func((_s, v) => `${Math.round(v)}%`);
        opScale.set_draw_value(true);
        opScale.connect('value-changed', () => {
            const v = Math.round(opScale.get_value());
            if (v !== settings.get_int('float-opacity')) settings.set_int('float-opacity', v);
        });
        const opId = settings.connect('changed::float-opacity', () => {
            const v = settings.get_int('float-opacity');
            if (Math.round(opScale.get_value()) !== v) opScale.set_value(v);
        });
        opScale.connect('destroy', () => settings.disconnect(opId));
        opRow.add_suffix(opScale);
        floatGroup.add(opRow);
        const resetRow = new Adw.ActionRow({ title: 'Position and size', subtitle: 'Put it back in the bottom-right corner at its normal size' });
        const resetBtn = new Gtk.Button({ label: 'Reset', valign: Gtk.Align.CENTER });
        resetBtn.connect('clicked', () => {
            for (const k of ['float-x', 'float-y', 'float-width']) settings.reset(k);
        });
        resetRow.add_suffix(resetBtn);
        floatGroup.add(resetRow);
        settings.bind('play-video', floatGroup, 'sensitive', 0);

        showWhen(settings, 'video-place', ['pill'], barGroup);
        showWhen(settings, 'video-place', ['float'], floatGroup);

        // ================= Visualiser =================
        const vizPage = new Adw.PreferencesPage({ title: 'Visualiser', icon_name: 'audio-x-generic-symbolic' });
        window.add(vizPage);

        const barsGroup = new Adw.PreferencesGroup({
            title: 'Bars',
            description: 'Shown in the pill when it is not playing a video. With a video, small bars sit next to the buttons.',
        });
        vizPage.add(barsGroup);
        barsGroup.add(comboRow(settings, 'visualizer', 'Style', 'Full is the big one', VIZ));

        const beatGroup = new Adw.PreferencesGroup({
            title: 'Beat effects',
            description: 'What the pill does on every bass hit. Turn on only what you like.',
        });
        vizPage.add(beatGroup);
        beatGroup.add(switchRow(settings, 'beat-glow', 'Glow', 'The pill\'s edge lights up in the song\'s colour'));
        beatGroup.add(switchRow(settings, 'beat-shake', 'Vibration', 'A light shake, a pixel or two'));
        beatGroup.add(switchRow(settings, 'beat-pulse', 'Size pulse', 'The pill grows a little and springs back'));
        beatGroup.add(comboRow(settings, 'beat-strength', 'Strength', 'How hard all of the above hit', STRENGTHS));

        const srcGroup = new Adw.PreferencesGroup({ title: 'Sound' });
        vizPage.add(srcGroup);
        srcGroup.add(switchRow(settings, 'listen-system', 'Follow any app\'s sound',
            'Needed for Spotify and other apps. Reads the sound going to your speakers or headphones (never the microphone); only levels, nothing is recorded. '
            + 'YouTube and YouTube Music use the browser link instead.'));

        // ================= Panel =================
        const panelPage = new Adw.PreferencesPage({ title: 'Panel', icon_name: 'preferences-system-symbolic' });
        window.add(panelPage);

        const lookGroup = new Adw.PreferencesGroup({
            title: 'Look',
            description: 'For the pill, the video in the top bar and the floating window alike.',
        });
        panelPage.add(lookGroup);
        lookGroup.add(switchRow(settings, 'glass', 'Glass',
            'A glass finish: a thin bright rim, a soft sheen, and on hover frosted edges with a gentle glow'));
        lookGroup.add(switchRow(settings, 'condensation', 'Condensation',
            'Like a glass of cold water: a fine mist of droplets, and now and then a drop running down. Small and subtle'));
        const rainRow = comboRow(settings, 'rain-strength', 'Rain over a song',
            'Every song starts with barely any rain. Then it stays that light, gets a bit stronger, or builds to a proper shower. A change applies from the next song', RAIN);
        settings.bind('condensation', rainRow, 'sensitive', 0);
        lookGroup.add(rainRow);

        const panelGroup = new Adw.PreferencesGroup({ title: 'In the pill' });
        panelPage.add(panelGroup);
        panelGroup.add(switchRow(settings, 'show-track-label', 'Song name',
            'Title and artist next to the buttons'));
        panelGroup.add(switchRow(settings, 'show-panel-controls', 'Buttons',
            'Previous, play/pause and next'));
        const titleLenRow = new Adw.SpinRow({
            title: 'Longest title',
            subtitle: 'Characters shown before the title is cut',
            adjustment: new Gtk.Adjustment({ lower: 10, upper: 100, step_increment: 5 }),
        });
        settings.bind('max-title-length', titleLenRow, 'value', 0);
        panelGroup.add(titleLenRow);

        const placeGroup = new Adw.PreferencesGroup({ title: 'Place' });
        panelPage.add(placeGroup);
        placeGroup.add(comboRow(settings, 'panel-position', 'Side of the top bar',
            'Applies after logging out and back in', POSITIONS));
    }
}
