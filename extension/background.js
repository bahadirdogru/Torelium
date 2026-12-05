// Torelium background service worker.
//
// Two launch modes, told apart by the constants the launcher writes into spoof.js:
//  * torelium (Rust, Linux/macOS): __TORE_NATIVE__ = true. Proxy, timezone and
//    languages are set natively by the launcher; Tor is reached through the
//    native messaging host "com.torelium.bridge".
//  * Torelium.ps1 (Windows): legacy mode. HTTP bridge on 127.0.0.1:9060, PAC
//    proxy and CDP timezone override.
// In both modes spoof.js is also injected into workers over CDP (see below).

importScripts('probe.js');

const NATIVE_HOST = 'com.torelium.bridge';
const HTTP_BRIDGE = 'http://127.0.0.1:9060';
const SKIP_URL = /^(chrome|chrome-extension|helium|devtools|about|edge):/;
const LOCATIONS = [
    ['en-US', 'America/New_York'], ['en-GB', 'Europe/London'], ['de-DE', 'Europe/Berlin'],
    ['fr-FR', 'Europe/Paris'], ['ja-JP', 'Asia/Tokyo'], ['es-ES', 'Europe/Madrid'],
    ['it-IT', 'Europe/Rome'], ['nl-NL', 'Europe/Amsterdam']
];

chrome.privacy.network.webRTCIPHandlingPolicy.set({ value: 'disable_non_proxied_udp' });

// ===== CONFIG (read once from the launcher-patched spoof.js) =====
const configReady = (async () => {
    const src = await (await fetch(chrome.runtime.getURL('spoof.js'))).text();
    const num = (name, dflt) => {
        const m = src.match(new RegExp(`const ${name} = (\\w+);`));
        return m ? m[1] : dflt;
    };
    const loc = LOCATIONS[parseInt(num('__TORE_LOC__', '0'), 10)] || LOCATIONS[0];
    return {
        native: num('__TORE_NATIVE__', 'false') === 'true',
        locale: loc[0], timezone: loc[1], country: loc[0].split('-')[1]
    };
})();

// ===== PERSISTENT STATE =====
// MV3 workers are torn down after ~30s idle; anything kept only in globals is lost.
const state = {
    get: (keys) => chrome.storage.local.get(keys),
    set: (obj) => chrome.storage.local.set(obj),
    async bump(key) {
        const cur = (await chrome.storage.local.get(key))[key] || 0;
        await chrome.storage.local.set({ [key]: cur + 1 });
        return cur + 1;
    }
};

// ===== LEGACY MODE (Torelium.ps1) =====
let legacyToken = null;

async function initLegacy() {
    // The PS1 bridge lives on loopback, so loopback must bypass Tor here.
    chrome.proxy.settings.set({
        scope: 'regular',
        value: {
            mode: 'pac_script',
            pacScript: {
                data: `function FindProxyForURL(url, host) {
                    if (host === "127.0.0.1" || host === "localhost") return "DIRECT";
                    return "SOCKS5 127.0.0.1:9050";
                }`
            }
        }
    });
    try {
        legacyToken = (await (await fetch(chrome.runtime.getURL('bridge_config.json'))).json()).token || null;
    } catch (e) { /* bridge features just report "down" */ }
}

configReady.then((cfg) => { if (!cfg.native) initLegacy(); });

// ===== WORKER INJECTION (CDP auto-attach) =====
// Content scripts never run in workers, so a Worker would report the real GPU
// (OffscreenCanvas WebGL) and, in PS1 mode, the real CPU/memory. Each tab gets
// a debugger session with Target.setAutoAttach + waitForDebuggerOnStart: every
// new worker is paused before its first line, receives the same spoof.js (same
// seed), then resumes. Unlike wrapping the Worker constructor in a blob, this
// keeps self.location, relative URLs, module workers and CSP untouched. Only
// the Target domain is used on the page itself (no Runtime.enable), and the
// launchers pass --silent-debugger-extension-api to hide the infobar.
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
const WORKER_TYPES = new Set(['worker', 'shared_worker', 'service_worker']);
const attachedTabs = new Set();
let workerSource = null;

const cdp = (target, method, params = {}) => chrome.debugger.sendCommand(target, method, params);

async function getWorkerSource() {
    if (!workerSource) {
        const { spoofFile } = await chrome.storage.session.get('spoofFile');
        workerSource = await (await fetch(chrome.runtime.getURL(spoofFile || 'spoof.js'))).text();
    }
    return workerSource;
}

async function applyLegacyEmulation(target) {
    const cfg = await configReady;
    if (cfg.native) return;
    await cdp(target, 'Emulation.setTimezoneOverride', { timezoneId: cfg.timezone });
    await cdp(target, 'Emulation.setLocaleOverride', { locale: cfg.locale });
}

async function attachTab(tabId, url) {
    if (attachedTabs.has(tabId) || !url || SKIP_URL.test(url)) return;
    attachedTabs.add(tabId);
    const target = { tabId };
    try {
        await chrome.debugger.attach(target, '1.3');
    } catch (e) {
        // After a service worker restart our own session is still attached.
        if (!/already attached/i.test(String(e && e.message))) { attachedTabs.delete(tabId); return; }
    }
    try {
        await cdp(target, 'Target.setAutoAttach', AUTO_ATTACH);
        await applyLegacyEmulation(target);
    } catch (e) { /* tab closed or navigated to a restricted page */ }
}

chrome.debugger.onEvent.addListener((source, method, params) => {
    if (method !== 'Target.attachedToTarget') return;
    const child = { tabId: source.tabId, sessionId: params.sessionId };
    (async () => {
        try {
            const type = params.targetInfo.type;
            if (WORKER_TYPES.has(type)) {
                await cdp(child, 'Runtime.evaluate', { expression: await getWorkerSource(), silent: true });
                // Workers can spawn nested workers of their own.
                await cdp(child, 'Target.setAutoAttach', AUTO_ATTACH).catch(() => {});
            } else if (type === 'iframe') {
                // Out-of-process iframes have their own workers and emulation state.
                await cdp(child, 'Target.setAutoAttach', AUTO_ATTACH);
                await applyLegacyEmulation(child);
            }
        } catch (e) { /* target went away */ }
        finally {
            // Never leave a target paused, whatever happened above.
            if (params.waitingForDebugger) cdp(child, 'Runtime.runIfWaitingForDebugger').catch(() => {});
        }
    })();
});
chrome.debugger.onDetach.addListener((src) => attachedTabs.delete(src.tabId));
chrome.tabs.onRemoved.addListener((tabId) => attachedTabs.delete(tabId));
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
    if (info.status === 'loading') attachTab(tabId, info.url || tab.url || tab.pendingUrl);
});
chrome.tabs.query({}).then((tabs) => { for (const t of tabs) attachTab(t.id, t.url || t.pendingUrl); });

// ===== TOR BRIDGE =====
async function bridge(cmd, params = {}) {
    const cfg = await configReady;
    if (cfg.native) {
        try {
            return await chrome.runtime.sendNativeMessage(NATIVE_HOST, { cmd, ...params });
        } catch (e) {
            return { success: false, error: 'bridge_down', message: String(e && e.message || e) };
        }
    }
    try {
        const url = new URL(`${HTTP_BRIDGE}/${cmd}`);
        for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
        const resp = await fetch(url, {
            cache: 'no-store',
            headers: legacyToken ? { 'X-Bridge-Token': legacyToken } : {}
        });
        const data = await resp.json().catch(() => ({ success: false, error: 'bridge_bad_response' }));
        if (!resp.ok) data.success = false;
        return data;
    } catch (e) {
        return { success: false, error: 'bridge_down' };
    }
}

function countryToFlag(code) {
    if (!code || !/^[A-Z]{2}$/i.test(code)) return '🌐';
    return [...code.toUpperCase()].map(c => String.fromCodePoint(0x1F1E6 - 65 + c.charCodeAt(0))).join('');
}

async function getTorExitIP() {
    try {
        const resp = await fetch('https://check.torproject.org/api/ip', {
            cache: 'no-store', signal: AbortSignal.timeout(15000)
        });
        const data = await resp.json();
        return { ip: data.IP || null, isTor: !!data.IsTor };
    } catch (e) {
        return { ip: null, isTor: false, error: e && e.name === 'TimeoutError' ? 'timeout' : 'fetch_failed' };
    }
}

// ===== NEW HARDWARE IDENTITY =====
// The seed is baked into spoof.js. Chromium caches manifest content scripts at
// load time (also when the same path is registered again), and
// chrome.runtime.reload() unloads a --load-extension extension for good. So the
// bridge writes each generation to a new file (spoof.<gen>.js), which is
// registered as a dynamic content script; the handshake in spoof.js makes the
// newest generation win whichever copy runs first.
const OVERRIDE_ID = 'spoof-override';

async function newHardwareIdentity() {
    const seed = 1 + Math.floor(Math.random() * 2147483645);
    const res = await bridge('newseed', { seed });
    if (!res || !res.success) return { success: false, message: '❌ ' + (res && res.message || 'Kimlik değiştirilemedi.') };

    await chrome.scripting.unregisterContentScripts({ ids: [OVERRIDE_ID] }).catch(() => {});
    const file = res.file || 'spoof.js';
    await chrome.storage.session.set({ spoofFile: file });
    workerSource = null;
    await chrome.scripting.registerContentScripts([{
        id: OVERRIDE_ID, js: [file], matches: ['<all_urls>'], runAt: 'document_start',
        world: 'MAIN', allFrames: true, matchOriginAsFallback: true, persistAcrossSessions: false
    }]);

    // A new identity is pointless if the old cookies/storage still link it.
    await chrome.browsingData.remove({ since: 0 }, {
        cookies: true, localStorage: true, indexedDB: true, cacheStorage: true,
        serviceWorkers: true, cache: true, fileSystems: true
    });
    for (const tab of await chrome.tabs.query({})) {
        if (tab.url && !SKIP_URL.test(tab.url)) chrome.tabs.reload(tab.id, { bypassCache: true });
    }
    return { success: true, message: '✅ Yeni donanım kimliği uygulandı.', count: await state.bump('hwChangeCount') };
}

// ===== CREEPJS DEEP SCRAPE =====
const CREEP_BASE = 'https://abrahamjuliot.github.io/creepjs/';
const CREEP_TEST_URLS = [''].concat([
    'workers', 'iframes', 'fonts', 'timezone', 'window', 'screen', 'prototype',
    'domrect', 'emojis', 'math', 'machine', 'extensions', 'proxy'
].map(p => `tests/${p}.html`)).map(p => CREEP_BASE + p);

const scrape = {
    get: async () => (await chrome.storage.session.get('deepScrape')).deepScrape ||
        { active: false, tabId: null, index: 0, results: {} },
    set: (s) => chrome.storage.session.set({ deepScrape: s })
};

async function onCreepScraped(data, tabId) {
    const s = await scrape.get();
    if (!s.active || tabId !== s.tabId) return;
    s.results[data.path] = data;
    chrome.runtime.sendMessage({
        action: 'deepScrapeProgress', path: data.path, index: s.index, total: CREEP_TEST_URLS.length
    }).catch(() => {});
    s.index++;
    if (s.index < CREEP_TEST_URLS.length) {
        await scrape.set(s);
        chrome.tabs.update(s.tabId, { url: CREEP_TEST_URLS[s.index] });
        return;
    }
    s.active = false;
    await scrape.set(s);
    chrome.runtime.sendMessage({ action: 'deepScrapeComplete', results: s.results }).catch(() => {});
    setTimeout(() => chrome.tabs.remove(tabId).catch(() => {}), 2000);
}

// ===== MESSAGES =====
// ===== CHECKLIST PROBE =====
// The checklist page itself is a chrome-extension:// page where spoof.js does
// not run, so measurements are taken in a real (Tor-routed) page instead.
const PROBE_URL = 'https://check.torproject.org/';

function waitForTabComplete(tabId, timeoutMs) {
    return new Promise((resolve, reject) => {
        const done = (fn, arg) => {
            clearTimeout(timer);
            chrome.tabs.onUpdated.removeListener(onUpdated);
            fn(arg);
        };
        const onUpdated = (id, info) => { if (id === tabId && info.status === 'complete') done(resolve); };
        const timer = setTimeout(() => done(reject, new Error('Test sayfası zaman aşımına uğradı')), timeoutMs);
        chrome.tabs.onUpdated.addListener(onUpdated);
        chrome.tabs.get(tabId).then(t => { if (t.status === 'complete' && t.url.startsWith(PROBE_URL)) done(resolve); }, () => {});
    });
}

async function runProbe() {
    const tab = await chrome.tabs.create({ url: PROBE_URL, active: false });
    try {
        await waitForTabComplete(tab.id, 60000);
        const [injection] = await chrome.scripting.executeScript({
            target: { tabId: tab.id }, world: 'MAIN', func: torProbe, args: [chrome.runtime.id]
        });
        return { ok: true, probe: injection.result };
    } catch (e) {
        return { ok: false, error: String(e && e.message || e) };
    } finally {
        chrome.tabs.remove(tab.id).catch(() => {});
    }
}

const handlers = {
    async getStatus() {
        const [cfg, ping, policy] = await Promise.all([
            configReady,
            bridge('ping'),
            chrome.privacy.network.webRTCIPHandlingPolicy.get({})
        ]);
        return { cfg, bridgeOk: !!(ping && ping.success), webrtcPolicy: policy.value };
    },
    runProbe,
    async getCircuitInfo() {
        const [ipInfo, st] = await Promise.all([
            getTorExitIP(), state.get(['newnymCount', 'hwChangeCount', 'creepSummary'])
        ]);
        let country = null;
        if (ipInfo.ip) {
            const r = await bridge('country', { ip: ipInfo.ip });
            country = r.success ? r.country : null;
        }
        return {
            ...ipInfo, country, flag: countryToFlag(country),
            fpId: st.creepSummary ? st.creepSummary.fpId : null,
            count: st.newnymCount || 0,
            hwCount: st.hwChangeCount || 0
        };
    },
    async newnym() {
        const r = await bridge('newnym');
        if (r && r.success) {
            return { success: true, message: '✅ Yeni Tor devresi oluşturuldu.', count: await state.bump('newnymCount') };
        }
        const native = (await configReady).native;
        const msg = r && r.error === 'bridge_down'
            ? (native ? '❌ Tor köprüsüne ulaşılamıyor. Torelium\'u torelium komutuyla başlatın.'
                      : '❌ Bridge\'e ulaşılamıyor (127.0.0.1:9060). Torelium.ps1 ile açın.')
            : '❌ ' + (r && r.message || 'Yeni kimlik alınamadı.');
        return { success: false, message: msg };
    },
    newHardwareIdentity,
    async getCreepSummary() { return (await state.get('creepSummary')).creepSummary || null; },
    async updateCreepSummary(req) { await state.set({ creepSummary: req.data }); },
    async startDeepScrape() {
        const tab = await chrome.tabs.create({ url: CREEP_TEST_URLS[0], active: false });
        await scrape.set({ active: true, tabId: tab.id, index: 0, results: {} });
        return { success: true, tabId: tab.id };
    },
    async creepScraped(req, sender) { await onCreepScraped(req.data, sender.tab && sender.tab.id); },
    async getDeepScrapeResults() { return (await scrape.get()).results; },
    async openChecklist() {
        await chrome.tabs.create({ url: chrome.runtime.getURL('checklist.html') });
        return { ok: true };
    }
};

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id) return false;
    const handler = handlers[request && request.action];
    if (!handler) return false;
    handler(request, sender).then(sendResponse, () => sendResponse({ success: false, message: 'Sistem hatası oluştu.' }));
    return true;
});
