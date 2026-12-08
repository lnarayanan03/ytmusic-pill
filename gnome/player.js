'use strict';

// Media players on the session bus (MPRIS 2): YouTube Music in a browser
// tab, the youtube-music desktop app, any other player. Each player is a
// cached D-Bus proxy; the watcher keeps the list current and names the one
// the pill should follow.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const MPRIS_PREFIX = 'org.mpris.MediaPlayer2';
const MPRIS_PATH = '/org/mpris/MediaPlayer2';
const PLAYER_IFACE = 'org.mpris.MediaPlayer2.Player';
const PROPS_IFACE = 'org.freedesktop.DBus.Properties';

// never music: phone bridges and the like
const SKIP_RE = /kdeconnect|gsconnect|gnome\.settings/i;
// browsers publish MPRIS but ignore volume writes and Raise
const BROWSER_RE = /chrom|brave|firefox|edge|opera|vivaldi|epiphany|webkit/i;

const PlayerProxy = Gio.DBusProxy.makeProxyWrapper(`
<node>
  <interface name="${PLAYER_IFACE}">
    <method name="PlayPause"/>
    <method name="Play"/>
    <method name="Pause"/>
    <method name="Next"/>
    <method name="Previous"/>
    <method name="SetPosition">
      <arg direction="in" type="o" name="track"/>
      <arg direction="in" type="x" name="position"/>
    </method>
    <property name="PlaybackStatus" type="s" access="read"/>
    <property name="Metadata" type="a{sv}" access="read"/>
    <property name="Position" type="x" access="read"/>
    <property name="Volume" type="d" access="readwrite"/>
  </interface>
</node>`);

// One plain object from MPRIS metadata (a{sv}, already unpacked).
function readMetadata(m) {
    if (!m || !Object.keys(m).length) return null;
    const artist = m['xesam:artist'];
    return {
        title: String(m['xesam:title'] ?? ''),
        artist: Array.isArray(artist) ? artist.join(', ') : String(artist ?? ''),
        album: String(m['xesam:album'] ?? ''),
        artUrl: m['mpris:artUrl'] || null,
        length: Number(m['mpris:length'] ?? 0) || 0,      // microseconds
        trackId: m['mpris:trackid'] ?? null,
    };
}

function sameTrack(a, b) {
    if (!a || !b) return a === b;
    return a.title === b.title && a.artist === b.artist && a.album === b.album &&
        a.artUrl === b.artUrl && a.length === b.length && a.trackId === b.trackId;
}

// Promise around one D-Bus call on the session bus.
function busCall(name, path, iface, method, params = null, timeout = 2000) {
    return new Promise((resolve, reject) => {
        Gio.DBus.session.call(name, path, iface, method, params, null,
            Gio.DBusCallFlags.NONE, timeout, null, (conn, res) => {
                try {
                    resolve(conn.call_finish(res));
                } catch (e) {
                    reject(e);
                }
            });
    });
}

export class Player {
    constructor(busName) {
        this.busName = busName;
        this.isBrowserPlayer = BROWSER_RE.test(busName);
        this.lastActive = 0;          // monotonic µs it last started playing
        this._proxy = null;
        this._meta = null;
        this._status = 'Stopped';
        this._position = 0;
        this._volume = 1;

        // the pill's hooks
        this.onMetadataChanged = null;
        this.onPlaybackStatusChanged = null;
        this.onVolumeChanged = null;
        // the watcher's hook (any change that may move the active player)
        this._onStateChanged = null;
    }

    // Resolves true once the proxy is up and its properties are loaded.
    start() {
        return new Promise(resolve => {
            new PlayerProxy(Gio.DBus.session, this.busName, MPRIS_PATH, (proxy, error) => {
                if (error) {
                    console.warn(`ytmusic-pill: cannot follow ${this.busName}: ${error.message}`);
                    resolve(false);
                    return;
                }
                this._proxy = proxy;
                this._readCache();
                if (this.isPlaying) this.lastActive = GLib.get_monotonic_time();
                this._changedId = proxy.connect('g-properties-changed', (_p, changed) =>
                    this._apply(Object.keys(changed.deepUnpack())));
                resolve(true);
            }, null, Gio.DBusProxyFlags.GET_INVALIDATED_PROPERTIES);
        });
    }

    stop() {
        if (this._proxy && this._changedId) this._proxy.disconnect(this._changedId);
        this._proxy = null;
        this._changedId = 0;
        this.onMetadataChanged = this.onPlaybackStatusChanged = this.onVolumeChanged = null;
        this._onStateChanged = null;
    }

    _cached(name) {
        return this._proxy?.get_cached_property(name)?.recursiveUnpack();
    }

    _readCache() {
        this._meta = readMetadata(this._cached('Metadata'));
        this._status = this._cached('PlaybackStatus') ?? 'Stopped';
        this._position = Number(this._cached('Position') ?? 0) || 0;
        const v = this._cached('Volume');
        if (typeof v === 'number') this._volume = v;
    }

    // Read the cache again and tell everyone what really changed.
    _apply(keys) {
        const meta = this._meta, status = this._status, volume = this._volume;
        this._readCache();
        const metaChanged = !sameTrack(meta, this._meta);
        const statusChanged = status !== this._status;
        if (statusChanged && this.isPlaying) this.lastActive = GLib.get_monotonic_time();
        if (metaChanged) this.onMetadataChanged?.(this._meta);
        if (statusChanged) this.onPlaybackStatusChanged?.(this._status);
        if (volume !== this._volume || keys?.includes('Volume')) this.onVolumeChanged?.(this._volume);
        if (metaChanged || statusChanged) this._onStateChanged?.();
    }

    // Browsers can drop change signals (around a lock/unlock, say): ask for
    // the real state now and then, so the pill can never freeze on an old
    // song or on "paused".
    async refreshAll() {
        if (!this._proxy) return;
        const reply = await busCall(this.busName, MPRIS_PATH, PROPS_IFACE, 'GetAll',
            new GLib.Variant('(s)', [PLAYER_IFACE]));
        const [props] = reply.deepUnpack();         // { name: GVariant }
        for (const [name, value] of Object.entries(props))
            this._proxy?.set_cached_property(name, value);
        this._apply(Object.keys(props));
    }

    // Position is not signalled while playing: read it when needed.
    async refreshPosition() {
        if (!this._proxy) return;
        try {
            const reply = await busCall(this.busName, MPRIS_PATH, PROPS_IFACE, 'Get',
                new GLib.Variant('(ss)', [PLAYER_IFACE, 'Position']));
            this._position = Number(reply.recursiveUnpack()[0]) || 0;
        } catch (_e) {}
    }

    // ---- controls ----

    _send(method, ...args) {
        this._proxy?.[`${method}Remote`](...args, (_r, err) => {
            if (err) console.warn(`ytmusic-pill: ${method} failed: ${err.message}`);
        });
    }

    playPause() { this._send('PlayPause'); }
    play() { this._send('Play'); }
    pause() { this._send('Pause'); }
    next() { this._send('Next'); }
    previous() { this._send('Previous'); }

    // micros from the start of the track (MPRIS needs the track's object path)
    seekTo(micros) {
        const track = this._meta?.trackId;
        if (!track || !GLib.Variant.is_object_path(track)) return;
        const pos = Math.max(0, Math.round(micros));
        this._send('SetPosition', track, pos);
        this._position = pos;
    }

    setVolume(level) {
        if (!this._proxy) return;
        const v = Math.min(1, Math.max(0, level));
        this._proxy.Volume = v;
        this._volume = v;
    }

    // Bring the player forward; a browser tab can't be raised, so open the site.
    raise() {
        if (this.isBrowserPlayer) {
            Gio.AppInfo.launch_default_for_uri('https://music.youtube.com', null);
            return;
        }
        busCall(this.busName, MPRIS_PATH, MPRIS_PREFIX, 'Raise').catch(() => {});
    }

    // ---- state ----

    get metadata() { return this._meta; }
    get playbackStatus() { return this._status; }
    get isPlaying() { return this._status === 'Playing'; }
    get position() { return this._position; }
    get volume() { return this._volume; }
}

// Keeps the players on the bus in a map and tells the pill when the one it
// should follow (playing, else the one that played last) changes.
export class PlayerWatcher {
    constructor() {
        this._players = new Map();     // bus name -> Player
        this._active = null;
        this._ownerSub = 0;
        this.onActiveChanged = null;   // (player | null)
    }

    async start() {
        // only names under org.mpris.MediaPlayer2 (arg0 namespace match)
        this._ownerSub = Gio.DBus.session.signal_subscribe('org.freedesktop.DBus',
            'org.freedesktop.DBus', 'NameOwnerChanged', '/org/freedesktop/DBus',
            MPRIS_PREFIX, Gio.DBusSignalFlags.MATCH_ARG0_NAMESPACE,
            (_c, _s, _p, _i, _sig, params) => {
                const [name, oldOwner, newOwner] = params.deepUnpack();
                if (newOwner && !oldOwner) this._add(name);
                else if (oldOwner && !newOwner) this._remove(name);
            });
        try {
            const reply = await busCall('org.freedesktop.DBus', '/org/freedesktop/DBus',
                'org.freedesktop.DBus', 'ListNames');
            const [names] = reply.deepUnpack();
            await Promise.all(names.filter(n => n.startsWith(`${MPRIS_PREFIX}.`)).map(n => this._add(n)));
        } catch (e) {
            console.error('ytmusic-pill: cannot list media players:', e.message);
        }
        this._pick();
    }

    stop() {
        if (this._ownerSub) Gio.DBus.session.signal_unsubscribe(this._ownerSub);
        this._ownerSub = 0;
        for (const p of this._players.values()) p.stop();
        this._players.clear();
        this._active = null;
        this.onActiveChanged = null;
    }

    get activePlayer() { return this._active; }

    async _add(name) {
        if (this._players.has(name) || SKIP_RE.test(name)) return;
        const player = new Player(name);
        this._players.set(name, player);
        if (!await player.start() || this._players.get(name) !== player) {
            if (this._players.get(name) === player) this._players.delete(name);
            return;
        }
        player._onStateChanged = () => this._pick();
        this._pick();
    }

    _remove(name) {
        const player = this._players.get(name);
        if (!player) return;
        this._players.delete(name);
        player.stop();
        this._pick();
    }

    _pick() {
        const ready = [...this._players.values()].filter(p => p._proxy);
        const best = ready.find(p => p.isPlaying) ??
            ready.sort((a, b) => b.lastActive - a.lastActive)[0] ?? null;
        if (best === this._active) return;
        this._active = best;
        this.onActiveChanged?.(best);
    }
}
