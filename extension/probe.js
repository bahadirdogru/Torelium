// Fingerprint probe for the checklist page.
//
// background.js runs torProbe() with chrome.scripting.executeScript in the MAIN
// world of a real web page, so it sees exactly what a site sees: spoof.js hooks,
// native Helium noise, the launcher's timezone/language. The function must be
// self-contained, since only its source is sent to the page.

/* exported torProbe */
async function torProbe(extensionId) {
    const attempt = (fn, fallback = null) => { try { return fn(); } catch (e) { return fallback; } };
    const withTimeout = (promise, ms, fallback) =>
        Promise.race([promise, new Promise(r => setTimeout(() => r(fallback), ms))]);

    const glInfo = (canvas) => attempt(() => {
        const gl = canvas.getContext('webgl');
        if (!gl) return null;
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        if (!ext) return null;
        return {
            vendor: gl.getParameter(ext.UNMASKED_VENDOR_WEBGL),
            renderer: gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)
        };
    });

    // Offset the reported zone should have right now, computed via Intl only.
    const intlOffset = (tz) => attempt(() => {
        const now = Date.now();
        const p = {};
        for (const part of new Intl.DateTimeFormat('en-US', {
            timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
            hour: 'numeric', minute: 'numeric', second: 'numeric'
        }).formatToParts(now)) p[part.type] = +part.value;
        const asUTC = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
        return Math.round((now - (now % 1000) - asUTC) / 60000);
    });

    const r = {};

    // ---- Navigator / locale ----
    r.webdriver = navigator.webdriver;
    r.userAgent = navigator.userAgent;
    r.uaMajor = (navigator.userAgent.match(/Chrome\/(\d+)/) || [])[1] || null;
    r.platform = navigator.platform;
    const uad = navigator.userAgentData;
    r.chPlatform = uad ? uad.platform : null;
    r.chMajor = uad ? ((uad.brands.find(b => /Chrom/.test(b.brand)) || {}).version || null) : null;
    r.languages = [...navigator.languages];
    r.intlLocale = attempt(() => Intl.DateTimeFormat().resolvedOptions().locale);
    r.timeZone = attempt(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
    r.dateOffset = new Date().getTimezoneOffset();
    r.intlOffset = intlOffset(r.timeZone);

    // ---- Hardware, seen from three contexts ----
    r.main = {
        cores: navigator.hardwareConcurrency,
        memory: navigator.deviceMemory,
        gl: glInfo(document.createElement('canvas'))
    };

    r.iframe = attempt(() => {
        const f = document.createElement('iframe');
        f.style.display = 'none';
        document.documentElement.appendChild(f);
        const n = f.contentWindow.navigator;
        const out = { cores: n.hardwareConcurrency, memory: n.deviceMemory };
        f.remove();
        return out;
    });

    r.worker = await withTimeout(new Promise((resolve) => {
        const src = `
            let gl = null;
            try {
                const c = new OffscreenCanvas(1, 1).getContext('webgl');
                const e = c && c.getExtension('WEBGL_debug_renderer_info');
                if (e) gl = { vendor: c.getParameter(e.UNMASKED_VENDOR_WEBGL), renderer: c.getParameter(e.UNMASKED_RENDERER_WEBGL) };
            } catch (e) {}
            postMessage({
                cores: navigator.hardwareConcurrency, memory: navigator.deviceMemory,
                languages: [...navigator.languages], userAgent: navigator.userAgent,
                timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, gl
            });`;
        try {
            const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
            const w = new Worker(url);
            w.onmessage = (e) => { resolve(e.data); w.terminate(); URL.revokeObjectURL(url); };
            w.onerror = () => resolve(null);
        } catch (e) { resolve(null); }
    }), 5000, null);

    // ---- Screen / window ----
    r.screen = {
        width: screen.width, height: screen.height,
        availWidth: screen.availWidth, availHeight: screen.availHeight,
        outerWidth, outerHeight, innerWidth, innerHeight,
        dpr: devicePixelRatio,
        mqSize: matchMedia(`(device-width: ${screen.width}px) and (device-height: ${screen.height}px)`).matches,
        mqRange: matchMedia(`(min-device-width: ${screen.width}px)`).matches &&
            !matchMedia(`(device-width > ${screen.width}px)`).matches,
        mqMediaText: matchMedia(`(max-device-width: ${screen.width}px)`).media
    };

    // ---- Canvas ----
    r.canvas = attempt(() => {
        const c = document.createElement('canvas');
        c.width = 220; c.height = 40;
        const x = c.getContext('2d');
        x.textBaseline = 'top'; x.font = '15px Arial';
        x.fillStyle = '#f60'; x.fillRect(110, 2, 70, 22);
        x.fillStyle = '#069'; x.fillText('Torelium \u{1F6E1}\u{FE0F} 0.1+0.2', 4, 12);
        const a = x.getImageData(0, 0, 220, 40).data, b = x.getImageData(0, 0, 220, 40).data;
        const blank = document.createElement('canvas');
        blank.width = blank.height = 32;
        return {
            dataUrlStable: c.toDataURL() === c.toDataURL(),
            imageDataStable: a.every((v, i) => v === b[i]),
            blankUntouched: blank.getContext('2d').getImageData(0, 0, 32, 32).data.every(v => v === 0)
        };
    });

    // ---- Lie detection: do hooked APIs still look native? ----
    const lies = [];
    const fnToString = Function.prototype.toString;
    const looksNative = (fn) => /\{\s*\[native code\]\s*\}$/.test(fnToString.call(fn));
    const checkGetter = (proto, key, label) => {
        const d = proto && Object.getOwnPropertyDescriptor(proto, key);
        if (!d || !d.get) return;
        let illegal = false;
        try { d.get.call(proto); } catch (e) { illegal = e instanceof TypeError; }
        const ok = illegal && looksNative(d.get) && !('prototype' in d.get) && d.get.name === `get ${key}`;
        lies.push({ label, ok });
    };
    const checkMethod = (proto, key, label) => {
        const fn = proto && proto[key];
        if (typeof fn !== 'function') return;
        let constructible = true;
        try { new fn(); } catch (e) { constructible = !(e instanceof TypeError && /constructor/.test(e.message)); }
        const ok = looksNative(fn) && !('prototype' in fn) && !constructible && fn.name === key;
        lies.push({ label, ok });
    };
    checkGetter(Navigator.prototype, 'hardwareConcurrency', 'navigator.hardwareConcurrency');
    checkGetter(Navigator.prototype, 'deviceMemory', 'navigator.deviceMemory');
    checkGetter(Screen.prototype, 'width', 'screen.width');
    checkGetter(Screen.prototype, 'availHeight', 'screen.availHeight');
    checkMethod(CanvasRenderingContext2D.prototype, 'getImageData', 'getImageData');
    checkMethod(CanvasRenderingContext2D.prototype, 'measureText', 'measureText');
    checkMethod(HTMLCanvasElement.prototype, 'toDataURL', 'toDataURL');
    checkMethod(WebGLRenderingContext.prototype, 'getParameter', 'WebGL getParameter');
    if (typeof AudioBuffer !== 'undefined') checkMethod(AudioBuffer.prototype, 'getChannelData', 'getChannelData');
    checkMethod(window, 'matchMedia', 'matchMedia');
    checkGetter(MediaQueryList.prototype, 'media', 'MediaQueryList.media');
    checkMethod(Function.prototype, 'toString', 'Function.prototype.toString');
    lies.push({ label: 'Error.prepareStackTrace tanımsız', ok: typeof Error.prepareStackTrace === 'undefined' });
    lies.push({
        label: 'Intl.DateTimeFormat yapıcısı',
        ok: Intl.DateTimeFormat.prototype.constructor === Intl.DateTimeFormat && looksNative(Intl.DateTimeFormat)
    });
    r.lies = lies;

    // ---- Extension visibility ----
    r.extensionExposed = await withTimeout(
        fetch(`chrome-extension://${extensionId}/manifest.json`).then(() => true, () => false), 3000, false);

    // ---- WebRTC: gather real ICE candidates, any non-mDNS address is a leak ----
    r.webrtc = await withTimeout((async () => {
        const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
        const candidates = [];
        pc.onicecandidate = (e) => { if (e.candidate && e.candidate.candidate) candidates.push(e.candidate.candidate); };
        pc.createDataChannel('probe');
        await pc.setLocalDescription(await pc.createOffer());
        await new Promise((res) => {
            pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === 'complete') res(); };
            setTimeout(res, 3500);
        });
        pc.close();
        const leaks = candidates
            .map(c => c.split(' '))
            .filter(f => f[4] && !f[4].endsWith('.local'))
            .map(f => `${f[7] || '?'} ${f[4]}`);
        return { count: candidates.length, leaks };
    })().catch(e => ({ error: String(e && e.message || e) })), 5000, { error: 'timeout' });

    return r;
}
