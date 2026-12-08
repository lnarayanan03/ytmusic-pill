// Measures the song playing in this YouTube Music tab and sends ~30 small
// frames per second (8 band levels + loudness) to the pill. No audio leaves
// the page: only these numbers.
(() => {
    'use strict';
    const EDGES = [40, 90, 180, 350, 700, 1400, 2800, 5600, 12000];
    const FRAME_MS = 33;

    let ctx = null, analyser = null, hooked = null;
    let freq = null, wave = null;
    let port = null, portBlockedUntil = 0;
    let wasPlaying = false;
    let onTick = null;       // the background's steady clock (see the video part)

    function send(msg) {
        if (!port) {
            if (Date.now() < portBlockedUntil) return;
            try {
                port = chrome.runtime.connect({ name: 'pill' });
                port.onDisconnect.addListener(() => { port = null; portBlockedUntil = Date.now() + 2000; });
                port.onMessage.addListener(m => { if (m === 'vtick') onTick?.(); });
            } catch (_e) {           // extension was reloaded: this copy is orphaned
                portBlockedUntil = Infinity;
                return;
            }
        }
        try { port.postMessage(msg); } catch (_e) { port = null; }
    }

    // Route the <video>'s sound through an analyser on its way to the speakers.
    // Only done once the page is allowed to play audio (the AudioContext is
    // "running"); otherwise hooking would silence the song.
    function tryHook() {
        const video = document.querySelector('video');
        if (!video || video === hooked) return;
        if (!navigator.userActivation?.hasBeenActive) return;
        try {
            if (!ctx) {
                ctx = new AudioContext({ latencyHint: 'playback' });
                ctx.addEventListener('statechange', () => {
                    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
                });
            }
            if (ctx.state !== 'running') {
                ctx.resume().catch(() => {});
                return;          // try again on the next tick / click
            }
            const src = ctx.createMediaElementSource(video);
            src.connect(ctx.destination);            // the song keeps playing as before
            if (!analyser) {
                analyser = ctx.createAnalyser();
                analyser.fftSize = 2048;
                analyser.smoothingTimeConstant = 0.45;
                analyser.minDecibels = -90;
                analyser.maxDecibels = -20;
                freq = new Uint8Array(analyser.frequencyBinCount);
                wave = new Float32Array(analyser.fftSize);
            }
            src.connect(analyser);
            hooked = video;
        } catch (e) {
            // e.g. this element was already hooked by an earlier copy of the script
            hooked = video;
            console.debug('[yt-music-pill] could not attach:', e?.message);
        }
    }

    function frame() {
        if (!analyser || !hooked) return null;
        analyser.getByteFrequencyData(freq);
        analyser.getFloatTimeDomainData(wave);
        const binHz = ctx.sampleRate / analyser.fftSize;
        const b = [];
        for (let i = 0; i < 8; i++) {
            const lo = Math.max(1, Math.floor(EDGES[i] / binHz));
            const hi = Math.max(lo + 1, Math.floor(EDGES[i + 1] / binHz));
            let s = 0;
            for (let k = lo; k < hi && k < freq.length; k++) s += freq[k];
            b.push(+(s / (hi - lo) / 255).toFixed(3));
        }
        let sq = 0;
        for (let k = 0; k < wave.length; k += 2) sq += wave[k] * wave[k];
        const r = +Math.sqrt(sq / (wave.length / 2)).toFixed(4);
        return { b, r };
    }

    // The next songs in YT Music's queue, so the pill can get their videos ready.
    let lastQueue = '';
    function readQueue() {
        const cur = navigator.mediaSession?.metadata;
        if (!cur?.title) return;
        const items = [...document.querySelectorAll('ytmusic-player-queue-item')].map(el => ({
            t: el.querySelector('.song-title')?.textContent?.trim() ?? '',
            a: (el.querySelector('.byline')?.textContent ?? '').split('•')[0].trim(),
        })).filter(x => x.t);
        let i = items.findIndex(x => x.t === cur.title);
        const next = i >= 0 ? items.slice(i + 1, i + 3) : [];
        // the playing video's id, so the pill can look at the video itself
        // (youtube.com shorts carry it in the path)
        const v = new URLSearchParams(location.search).get('v') ??
            (location.pathname.match(/^\/(?:shorts|live)\/([A-Za-z0-9_-]{11})/)?.[1] ?? '');
        // the song's own cover (the biggest one the page offers)
        const arts = [...(cur.artwork ?? [])].filter(x => /^https:/.test(x?.src ?? ''));
        const size = x => parseInt(String(x.sizes ?? '').split('x')[0], 10) || 0;
        arts.sort((x, y) => size(y) - size(x));
        const art = arts[0]?.src ?? '';
        // which site: YT Music (a song: music player look) or youtube.com (a video: video player look)
        const site = location.hostname === 'music.youtube.com' ? 'ytm' : 'yt';
        const msg = { now: { t: cur.title, a: cur.artist ?? '', v: /^[A-Za-z0-9_-]{11}$/.test(v) ? v : '', art, s: site }, q: next };
        // only the tab that is actually playing speaks (a paused or idle
        // YouTube tab must not take the pill over), and it repeats itself
        // every few seconds so the pill knows it is still this site
        const playing = !!hooked && !hooked.paused && !hooked.ended;
        if (!playing) return;
        const sig = JSON.stringify(msg);
        if (sig !== lastQueue || Date.now() - lastQueueAt > 4000) { lastQueue = sig; lastQueueAt = Date.now(); send(msg); }
    }
    let lastQueueAt = 0;
    setInterval(readQueue, 1000);

    setInterval(() => {
        tryHook();
        const playing = !!hooked && !hooked.paused && !hooked.ended;
        if (playing) {
            const f = frame();
            if (f) send({ ...f, p: true });
        } else if (wasPlaying) {
            send({ b: [0, 0, 0, 0, 0, 0, 0, 0], r: 0, p: false });
        }
        wasPlaying = playing;
    }, FRAME_MS);

    // The video itself, for the pill: small JPEG frames taken from the <video>
    // that is already playing here, one per real video frame (requestVideoFrameCallback),
    // up to ~30 a second. Each carries its video time (vt) so the pill can play
    // them back evenly, in step, even when they arrive in bursts. Encoding is
    // async (OffscreenCanvas.convertToBlob), so the page is never blocked.
    // Nothing is sent when the picture is not moving (audio-only songs, Chrome
    // not decoding it).
    const VID_MIN_MS = 30, VID_W = 384;
    let vcan = null, vctx = null, lastDecoded = -1, lastMt = -1, vidOff = false;
    let busy = false, lastGrab = 0, rvfcFor = null;

    function grab(v, mt) {
        if (vidOff || busy) return;
        if (!v || v.paused || v.ended || !v.videoWidth || !v.videoHeight) return;
        const now = performance.now();
        if (now - lastGrab < VID_MIN_MS) return;
        const q = v.getVideoPlaybackQuality?.();
        const decoded = q ? q.totalVideoFrames : -2;
        const t = mt ?? v.currentTime;
        if (decoded === lastDecoded && Math.abs(t - lastMt) < 0.001) return;   // picture not moving
        lastDecoded = decoded; lastMt = t; lastGrab = now;
        const w = VID_W, h = Math.max(2, Math.round(VID_W * v.videoHeight / v.videoWidth));
        if (!vcan) { vcan = new OffscreenCanvas(w, h); vctx = vcan.getContext('2d', { alpha: false }); }
        if (vcan.width !== w || vcan.height !== h) { vcan.width = w; vcan.height = h; }
        try {
            vctx.filter = 'saturate(1.35) contrast(1.08) brightness(1.04)';   // a bit more vivid
            vctx.drawImage(v, 0, 0, w, h);
        } catch (e) {              // picture is protected (tainted canvas): stop trying
            vidOff = true;
            console.debug('[yt-music-pill] cannot read the video picture:', e?.message);
            return;
        }
        busy = true;
        const rate = v.playbackRate || 1;
        vcan.convertToBlob({ type: 'image/jpeg', quality: 0.72 }).then(blob => {
            const r = new FileReader();
            r.onload = () => {
                busy = false;
                const url = String(r.result);
                send({ vf: url.slice(url.indexOf(',') + 1), vw: w, vh: h, vt: t, vr: rate });
            };
            r.onerror = () => { busy = false; };
            r.readAsDataURL(blob);
        }).catch(e => {
            busy = false;
            if (String(e?.name) === 'SecurityError') vidOff = true;
        });
    }

    // one grab per decoded video frame while the page is drawn
    function watchFrames() {
        const v = document.querySelector('video');
        if (!v || v === rvfcFor || !v.requestVideoFrameCallback) return;
        rvfcFor = v;
        const onFrame = (_now, meta) => {
            if (rvfcFor !== v) return;
            grab(v, meta?.mediaTime);
            v.requestVideoFrameCallback(onFrame);
        };
        v.requestVideoFrameCallback(onFrame);
    }
    // fallback clock (no requestVideoFrameCallback, or Chrome not drawing the page)
    setInterval(() => { watchFrames(); grab(document.querySelector('video')); }, 40);
    // the extension's background sends a tick too: page timers get slowed to
    // 1 a second when the window is out of sight, the background's are not
    onTick = () => grab(document.querySelector('video'));

    // a click/key on the page lets a suspended AudioContext start
    for (const ev of ['pointerdown', 'keydown'])
        window.addEventListener(ev, () => { if (ctx && ctx.state !== 'running') ctx.resume().catch(() => {}); tryHook(); }, true);
})();
