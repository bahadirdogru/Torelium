(() => {
    'use strict';

    // === LAUNCHER-INJECTED CONSTANTS =========================================
    // Rewritten on disk before the extension loads:
    //   __TORE_SEED__   hardware identity seed  (torelium, Torelium.ps1, "new identity")
    //   __TORE_LOC__    index into LOCATIONS     (torelium)
    //   __TORE_NATIVE__ true when the launcher already set timezone/locale natively
    //                   (TZ env + accept_languages pref). Torelium.ps1 leaves it false,
    //                   which keeps the JS timezone fallback for Windows.
    //   __TORE_GEN__    bumped together with the seed on every "new identity"
    //   __TORE_KEY__    per-session secret for the layer handshake below
    const __TORE_SEED__ = 123456789;
    const __TORE_LOC__ = 0;
    const __TORE_NATIVE__ = false;
    const __TORE_GEN__ = 0;
    const __TORE_KEY__ = 'unset';

    // Order must match REGIONS in src/identity.rs.
    const LOCATIONS = [
        ['en-US', 'America/New_York'], ['en-GB', 'Europe/London'], ['de-DE', 'Europe/Berlin'],
        ['fr-FR', 'Europe/Paris'], ['ja-JP', 'Asia/Tokyo'], ['es-ES', 'Europe/Madrid'],
        ['it-IT', 'Europe/Rome'], ['nl-NL', 'Europe/Amsterdam']
    ];

    // === LAYER HANDSHAKE =====================================================
    // A new identity registers the rewritten file as a dynamic content script,
    // so two copies of this file can run in one page, in either order. Each
    // installed copy answers Function.prototype.toString.call(fn, KEY) with its
    // generation; a copy that is not newer than what is installed bows out.
    // Hooks stack, so the last copy installed decides what pages see.
    const installedGen = (() => {
        try { return Function.prototype.toString.call(Object, __TORE_KEY__); } catch (e) { return undefined; }
    })();
    if (typeof installedGen === 'number' && installedGen >= __TORE_GEN__) return;

    const seed = __TORE_SEED__ >>> 0;

    // === PRNG / HASHING ======================================================
    const mulberry32 = (a) => () => {
        let t = (a += 0x6D2B79F5);
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const rand = mulberry32(seed);
    const pick = (arr) => arr[Math.floor(rand() * arr.length)];

    // Stateless 32-bit mix: cheap enough to call once per pixel.
    const mix = (a, b) => {
        let h = Math.imul((a ^ b) >>> 0, 0x9E3779B1);
        h ^= h >>> 15; h = Math.imul(h, 0x85EBCA77);
        h ^= h >>> 13; h = Math.imul(h, 0xC2B2AE3D);
        return (h ^ (h >>> 16)) >>> 0;
    };
    const strHash = (s) => {
        let h = 0;
        for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
        return h >>> 0;
    };

    // === NATIVE-LOOKING HOOKS ================================================
    // Replacements are created as method shorthands / accessors, so like real
    // WebIDL functions they have the right name, no `prototype` and cannot be
    // called with `new`. Function.prototype.toString reports them as native.
    const nativeSource = new WeakMap();
    const fnToString = Function.prototype.toString;
    const toStringImpl = {
        toString() {
            if (arguments.length === 1 && arguments[0] === __TORE_KEY__) return __TORE_GEN__;
            const src = typeof this === 'function' ? nativeSource.get(this) : undefined;
            return src !== undefined ? src : Reflect.apply(fnToString, this, arguments);
        }
    }.toString;
    nativeSource.set(toStringImpl, 'function toString() { [native code] }');
    Object.defineProperty(Function.prototype, 'toString', {
        ...Object.getOwnPropertyDescriptor(Function.prototype, 'toString'),
        value: toStringImpl
    });

    const replaceMethod = (proto, key, impl) => {
        const desc = proto && Object.getOwnPropertyDescriptor(proto, key);
        if (!desc || typeof desc.value !== 'function') return;
        const orig = desc.value;
        const fn = { [key](...args) { return impl.call(this, orig, args); } }[key];
        Object.defineProperty(fn, 'length', { value: orig.length });
        nativeSource.set(fn, `function ${key}() { [native code] }`);
        Object.defineProperty(proto, key, { ...desc, value: fn });
    };

    // The original getter always runs first, so reading the property off the
    // prototype itself still throws "Illegal invocation" exactly like native.
    const replaceGetter = (proto, key, value) => {
        const desc = proto && Object.getOwnPropertyDescriptor(proto, key);
        if (!desc || typeof desc.get !== 'function') return;
        const origGet = desc.get;
        const get = Object.getOwnPropertyDescriptor({
            get [key]() { return value.call(this, Reflect.apply(origGet, this, [])); }
        }, key).get;
        nativeSource.set(get, `function get ${key}() { [native code] }`);
        Object.defineProperty(proto, key, { ...desc, get });
    };

    // === HARDWARE PROFILE ====================================================
    // UA, platform, client hints and languages are left native: spoofing them
    // from JS can never match the TLS/HTTP2/font stack underneath. Only values
    // that vary between machines of the same OS are randomised.
    // The same file also runs inside workers (injected by background.js over
    // CDP before the worker's own code), where there is no window/document and
    // navigator is a WorkerNavigator.
    const IS_WINDOW = typeof window !== 'undefined' && typeof document !== 'undefined';
    const NavProto = (IS_WINDOW ? Navigator : WorkerNavigator).prototype;
    const realPlatform = Reflect.apply(
        Object.getOwnPropertyDescriptor(NavProto, 'platform').get, navigator, []);
    const os = /^Mac/.test(realPlatform) ? 'mac' : /^Win/.test(realPlatform) ? 'win' : 'linux';

    const GPUS = {
        win: [
            ['NVIDIA', 'NVIDIA GeForce RTX 3060 (0x00002504) Direct3D11 vs_5_0 ps_5_0, D3D11'],
            ['NVIDIA', 'NVIDIA GeForce GTX 1650 (0x00001F82) Direct3D11 vs_5_0 ps_5_0, D3D11'],
            ['Intel', 'Intel(R) UHD Graphics 630 (0x00003E92) Direct3D11 vs_5_0 ps_5_0, D3D11'],
            ['AMD', 'AMD Radeon RX 6600 (0x000073FF) Direct3D11 vs_5_0 ps_5_0, D3D11']
        ],
        mac: [
            ['Apple', 'ANGLE Metal Renderer: Apple M1, Unspecified Version'],
            ['Apple', 'ANGLE Metal Renderer: Apple M2, Unspecified Version'],
            ['Apple', 'ANGLE Metal Renderer: Apple M3, Unspecified Version']
        ],
        linux: [
            ['NVIDIA Corporation', 'NVIDIA GeForce RTX 3060/PCIe/SSE2, OpenGL 4.5.0'],
            ['NVIDIA Corporation', 'NVIDIA GeForce GTX 1650/PCIe/SSE2, OpenGL 4.5.0'],
            ['Intel', 'Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6'],
            ['AMD', 'AMD Radeon RX 6600 (radeonsi, navi23, LLVM 17.0.6, DRM 3.57, 6.8.0), OpenGL 4.6']
        ]
    };
    const [gpuVendor, gpuModel] = pick(GPUS[os]);
    const profile = {
        cores: pick(os === 'mac' ? [8, 10, 12] : [4, 6, 8, 12, 16]),
        // Must be a power of two, as Chromium rounds the real value that way.
        memory: pick([8, 8, 16, 32]),
        screen: pick([[1920, 1080], [1536, 864], [2560, 1440], [1366, 768]]),
        taskbar: os === 'mac' ? 25 : pick([40, 48]),
        glVendor: `Google Inc. (${gpuVendor})`,
        glRenderer: `ANGLE (${gpuVendor}, ${gpuModel})`
    };

    // === NAVIGATOR / SCREEN ==================================================
    // Current Helium already noises hardwareConcurrency natively, so the Rust
    // launcher leaves both alone; the PS1 launcher pins an older Helium and
    // keeps the JS values (worker injection keeps them consistent there too).
    if (!__TORE_NATIVE__) {
        replaceGetter(NavProto, 'hardwareConcurrency', () => profile.cores);
        replaceGetter(NavProto, 'deviceMemory', () => profile.memory);
    }

    if (IS_WINDOW) {
        const [sw, sh] = profile.screen;
        replaceGetter(Screen.prototype, 'width', () => sw);
        replaceGetter(Screen.prototype, 'height', () => sh);
        replaceGetter(Screen.prototype, 'availWidth', () => sw);
        replaceGetter(Screen.prototype, 'availHeight', () => sh - profile.taskbar);
        replaceGetter(Screen.prototype, 'colorDepth', () => 24);
        replaceGetter(Screen.prototype, 'pixelDepth', () => 24);

        // matchMedia would otherwise reveal the real screen through the device-*
        // features. Each such feature is evaluated against the spoofed size and
        // replaced by an always-true / always-false expression; MediaQueryList.media
        // still reports the page's original text. (Stylesheet @media rules cannot be
        // reached from JS; device-* features are deprecated and rare there.)
        const ALWAYS = '(min-width: 0px)', NEVER = '(min-resolution: 1000000dppx)';
        const toPx = (v) => {
            const m = /^\s*(-?[\d.]+)\s*(px|em|rem)?\s*$/i.exec(v);
            return m ? parseFloat(m[1]) * (m[2] && m[2].toLowerCase() !== 'px' ? 16 : 1) : NaN;
        };
        const toRatio = (v) => {
            const m = /^\s*([\d.]+)\s*(?:\/\s*([\d.]+))?\s*$/.exec(v);
            return m ? parseFloat(m[1]) / (m[2] ? parseFloat(m[2]) : 1) : NaN;
        };
        const deviceValue = (f) => f === 'device-width' ? sw : f === 'device-height' ? sh : sw / sh;
        const parseValue = (f, v) => f === 'device-aspect-ratio' ? toRatio(v) : toPx(v);
        const compare = (a, op, b) => {
            const eps = 1e-6;
            switch (op) {
                case '<': return a < b - eps;
                case '<=': return a <= b + eps;
                case '>': return a > b + eps;
                case '>=': return a >= b - eps;
                default: return Math.abs(a - b) <= eps;
            }
        };
        const FLIP = { '<': '>', '<=': '>=', '>': '<', '>=': '<=', '=': '=' };
        const DEVICE_FEATURE = /\(\s*(?:(min-|max-)?(device-width|device-height|device-aspect-ratio)\s*(?::\s*([^()]*?))?|(device-width|device-height|device-aspect-ratio)\s*(<=|>=|<|>|=)\s*([^()]*?)|([^()<>=]*?)\s*(<=|>=|<|>|=)\s*(device-width|device-height|device-aspect-ratio))\s*\)/gi;
        const rewriteMedia = (query) => query.replace(DEVICE_FEATURE, (all, pre, f1, v1, f2, op2, v2, v3, op3, f3) => {
            let feature, op, raw;
            if (f1) {
                feature = f1.toLowerCase();
                if (v1 === undefined) return ALWAYS; // boolean context: screen size is non-zero
                raw = v1; op = pre ? (pre.toLowerCase() === 'min-' ? '>=' : '<=') : '=';
            } else if (f2) {
                feature = f2.toLowerCase(); op = op2; raw = v2;
            } else {
                feature = f3.toLowerCase(); op = FLIP[op3]; raw = v3;
            }
            const target = parseValue(feature, raw);
            if (Number.isNaN(target)) return all; // unit we cannot evaluate: leave native
            return compare(deviceValue(feature), op, target) ? ALWAYS : NEVER;
        });

        const originalMedia = new WeakMap();
        replaceMethod(window, 'matchMedia', function (orig, args) {
            if (args.length === 0) return Reflect.apply(orig, this, args); // native TypeError
            const query = String(args[0]);
            const rewritten = rewriteMedia(query);
            const mql = Reflect.apply(orig, this, [rewritten, ...args.slice(1)]);
            // Store the browser's own serialization of the original query.
            if (rewritten !== query) originalMedia.set(mql, Reflect.apply(orig, this, [query]).media);
            return mql;
        });
        replaceGetter(MediaQueryList.prototype, 'media', function (v) {
            const q = originalMedia.get(this);
            return q === undefined ? v : q;
        });
    }

    // === CANVAS ==============================================================
    // Flips the low bit of one channel on ~1/32 of the visible pixels. The
    // choice depends only on seed and absolute pixel position, so repeated or
    // overlapping reads of the same canvas agree, and blank canvases stay blank.
    const MAX_NOISE_PIXELS = 4096 * 1024;
    const noiseRGBA = (data, x0, y0, width) => {
        for (let i = 0, p = 0; i < data.length; i += 4, p++) {
            if (data[i + 3] === 0) continue;
            const x = x0 + (p % width), y = y0 + ((p / width) | 0);
            const h = mix(seed, Math.imul(y, 65599) + x);
            if ((h & 31) === 0) data[i + ((h >>> 5) % 3)] ^= 1;
        }
    };

    const ctx2d = IS_WINDOW ? CanvasRenderingContext2D.prototype : null;
    // Native getImageData per context class: an OffscreenCanvas context rejects
    // CanvasRenderingContext2D's method with "Illegal invocation".
    const nativeGetImageData = new Map();
    for (const C of [IS_WINDOW && CanvasRenderingContext2D,
        typeof OffscreenCanvasRenderingContext2D !== 'undefined' && OffscreenCanvasRenderingContext2D]) {
        if (C) nativeGetImageData.set(C.prototype, C.prototype.getImageData);
    }
    const imageDataHook = function (orig, args) {
        const img = Reflect.apply(orig, this, args);
        const w = img.width;
        if (w * img.height <= MAX_NOISE_PIXELS) {
            noiseRGBA(img.data, Math.trunc(args[0]) || 0, Math.trunc(args[1]) || 0, w);
        }
        return img;
    };
    for (const proto of nativeGetImageData.keys()) replaceMethod(proto, 'getImageData', imageDataHook);

    // toDataURL / toBlob export a noised copy so they agree with getImageData.
    const noisedCopy = (source, makeCanvas) => {
        const w = source.width, h = source.height;
        if (!w || !h || w * h > MAX_NOISE_PIXELS) return null;
        try {
            const copy = makeCanvas(w, h);
            const ctx = copy.getContext('2d');
            ctx.drawImage(source, 0, 0);
            const img = Reflect.apply(nativeGetImageData.get(Object.getPrototypeOf(ctx)), ctx, [0, 0, w, h]);
            noiseRGBA(img.data, 0, 0, w);
            ctx.putImageData(img, 0, 0);
            return copy;
        } catch (e) {
            return null; // tainted canvas etc.: let the native call raise the real error
        }
    };
    if (IS_WINDOW) {
        const createElement = Document.prototype.createElement;
        const domCanvas = (w, h) => {
            const c = Reflect.apply(createElement, document, ['canvas']);
            c.width = w; c.height = h;
            return c;
        };
        for (const key of ['toDataURL', 'toBlob']) {
            replaceMethod(HTMLCanvasElement.prototype, key, function (orig, args) {
                return Reflect.apply(orig, noisedCopy(this, domCanvas) || this, args);
            });
        }
    }
    if (typeof OffscreenCanvas !== 'undefined') {
        replaceMethod(OffscreenCanvas.prototype, 'convertToBlob', function (orig, args) {
            return Reflect.apply(orig, noisedCopy(this, (w, h) => new OffscreenCanvas(w, h)) || this, args);
        });
    }

    // measureText: keep the native TextMetrics object, offset its getters.
    // The Rust launcher passes --fingerprinting-canvas-measuretext-noise instead.
    if (!__TORE_NATIVE__ && IS_WINDOW) {
        const metricJitter = new WeakMap();
        replaceMethod(ctx2d, 'measureText', function (orig, args) {
            const m = Reflect.apply(orig, this, args);
            metricJitter.set(m, (mix(seed, strHash(String(args[0]))) / 4294967296 - 0.5) * 1e-5);
            return m;
        });
        for (const key of Object.getOwnPropertyNames(TextMetrics.prototype)) {
            const d = Object.getOwnPropertyDescriptor(TextMetrics.prototype, key);
            if (!d.get || key === 'baselines') continue;
            replaceGetter(TextMetrics.prototype, key, function (v) {
                const j = metricJitter.get(this);
                return typeof v === 'number' && j !== undefined ? v + j : v;
            });
        }
    }

    // === WEBGL ===============================================================
    const UNMASKED_VENDOR = 0x9245, UNMASKED_RENDERER = 0x9246;
    const glProtos = [WebGLRenderingContext.prototype];
    if (typeof WebGL2RenderingContext !== 'undefined') glProtos.push(WebGL2RenderingContext.prototype);
    for (const proto of glProtos) {
        replaceMethod(proto, 'getParameter', function (orig, args) {
            const v = Reflect.apply(orig, this, args);
            if (v === null) return v; // keep native INVALID_ENUM semantics
            if (args[0] === UNMASKED_VENDOR) return profile.glVendor;
            if (args[0] === UNMASKED_RENDERER) return profile.glRenderer;
            return v;
        });
        replaceMethod(proto, 'readPixels', function (orig, args) {
            const r = Reflect.apply(orig, this, args);
            const [x, y, w, h, format, type, pixels] = args;
            if (pixels instanceof Uint8Array && format === 0x1908 /* RGBA */ &&
                type === 0x1401 /* UNSIGNED_BYTE */ && w * h <= MAX_NOISE_PIXELS) {
                noiseRGBA(pixels.subarray(0, w * h * 4), x | 0, y | 0, w);
            }
            return r;
        });
    }

    // === AUDIO ===============================================================
    const noisedBuffers = new WeakSet();
    const noiseFloats = (arr, salt) => {
        for (let i = 0; i < arr.length; i += 31) {
            arr[i] += ((mix(seed ^ salt, i) & 0xffff) / 65536 - 0.5) * 1e-7;
        }
    };
    if (typeof AudioBuffer !== 'undefined') {
        replaceMethod(AudioBuffer.prototype, 'getChannelData', function (orig, args) {
            const data = Reflect.apply(orig, this, args);
            if (!noisedBuffers.has(data)) {
                noisedBuffers.add(data);
                noiseFloats(data, 0xA0D10 + (args[0] | 0));
            }
            return data;
        });
        replaceMethod(AudioBuffer.prototype, 'copyFromChannel', function (orig, args) {
            try { this.getChannelData(args[1]); } catch (e) { /* native call reports it */ }
            return Reflect.apply(orig, this, args);
        });
    }
    if (typeof AnalyserNode !== 'undefined') {
        replaceMethod(AnalyserNode.prototype, 'getFloatFrequencyData', function (orig, args) {
            const r = Reflect.apply(orig, this, args);
            if (args[0] instanceof Float32Array) noiseFloats(args[0], 0xF4E0);
            return r;
        });
    }

    // === SVG TEXT METRICS ====================================================
    // Rust launcher: --fingerprinting-client-rects-noise covers this natively.
    if (!__TORE_NATIVE__) {
        if (typeof SVGGraphicsElement !== 'undefined') {
            replaceMethod(SVGGraphicsElement.prototype, 'getBBox', function (orig, args) {
                const box = Reflect.apply(orig, this, args);
                const j = (mix(seed, strHash(this.textContent || '') + 101) / 4294967296 - 0.5) * 1e-4;
                try { box.width += j; box.height += j; } catch (e) { /* read-only rect */ }
                return box;
            });
        }
        if (typeof SVGTextContentElement !== 'undefined') {
            replaceMethod(SVGTextContentElement.prototype, 'getComputedTextLength', function (orig, args) {
                const len = Reflect.apply(orig, this, args);
                return len + (mix(seed, strHash(this.textContent || '') + 102) / 4294967296 - 0.5) * 1e-4;
            });
        }
    }

    // === TIMEZONE FALLBACK (Torelium.ps1 / Windows only) =====================
    // The Rust launcher sets TZ natively, which also covers workers and needs
    // no hooks. Without it, keep Intl and Date on the profile's zone.
    if (!__TORE_NATIVE__) {
        const [targetLocale, targetTZ] = LOCATIONS[__TORE_LOC__] || LOCATIONS[0];
        const OrigDTF = Intl.DateTimeFormat;
        const DTF = function DateTimeFormat(locales, options) {
            const opts = Object.assign({}, options);
            if (opts.timeZone === undefined) opts.timeZone = targetTZ;
            return new OrigDTF(locales === undefined ? targetLocale : locales, opts);
        };
        Object.defineProperty(DTF, 'prototype', { value: OrigDTF.prototype });
        Object.defineProperty(DTF, 'length', { value: 0 });
        DTF.supportedLocalesOf = OrigDTF.supportedLocalesOf;
        nativeSource.set(DTF, 'function DateTimeFormat() { [native code] }');
        Object.defineProperty(Intl, 'DateTimeFormat', {
            ...Object.getOwnPropertyDescriptor(Intl, 'DateTimeFormat'), value: DTF
        });

        const offsetFormatter = new OrigDTF('en-US', {
            timeZone: targetTZ, hourCycle: 'h23',
            year: 'numeric', month: 'numeric', day: 'numeric',
            hour: 'numeric', minute: 'numeric', second: 'numeric'
        });
        replaceMethod(Date.prototype, 'getTimezoneOffset', function (orig, args) {
            const real = Reflect.apply(orig, this, args); // throws on non-Date like native
            const t = this.getTime();
            if (Number.isNaN(t)) return real;
            const p = {};
            for (const part of offsetFormatter.formatToParts(t)) p[part.type] = +part.value;
            const asUTC = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
            return Math.round((t - (t % 1000) - asUTC) / 60000);
        });
    }
})();
