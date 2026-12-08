// Relays frames from the YouTube Music tab to the local bridge script
// (native messaging host com.ytmusic_pill.bridge).
const HOST = 'com.ytmusic_pill.bridge';
let native = null;
let retryAt = 0;

function getNative() {
    if (native) return native;
    if (Date.now() < retryAt) return null;
    try {
        native = chrome.runtime.connectNative(HOST);
        native.onDisconnect.addListener(() => {
            const err = chrome.runtime.lastError?.message;
            if (err) console.warn('[yt-music-pill] bridge stopped:', err);
            native = null;
            retryAt = Date.now() + 5000;     // don't respawn it 30 times a second
        });
    } catch (e) {
        native = null;
        retryAt = Date.now() + 5000;
    }
    return native;
}

chrome.runtime.onConnect.addListener(port => {
    if (port.name !== 'pill') return;
    // a steady clock for the tab: its own timers are slowed to once a second
    // when the window is out of sight, an extension's background is not
    const tick = setInterval(() => { try { port.postMessage('vtick'); } catch (_e) { clearInterval(tick); } }, 40);
    port.onDisconnect.addListener(() => clearInterval(tick));
    port.onMessage.addListener(msg => {
        const n = getNative();
        if (!n) return;
        try { n.postMessage(msg); } catch (_e) { native = null; }
    });
});
