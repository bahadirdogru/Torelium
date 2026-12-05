// ============================================================
// Torelium · Gizlilik Kontrol Paneli - checklist.js
//
// Bu sayfa chrome-extension:// bağlamında çalışır ve burada spoof.js aktif
// değildir. Bu yüzden ölçümler arka planda Tor üzerinden açılan gerçek bir
// sayfada (check.torproject.org) probe.js ile yapılır. Sabit "beklenen"
// değerler yerine tutarlılık kontrol edilir: bölge ↔ saat dilimi/dil,
// sayfa ↔ iframe ↔ worker, UA ↔ client hints, hook'ların native görünmesi.
// ============================================================

function escapeHtml(str) {
    const d = document.createElement('div');
    d.textContent = String(str);
    return d.innerHTML;
}
function trunc(val, n = 50) {
    const s = String(val);
    return s.length > n ? s.slice(0, n) + '…' : s;
}
function send(action) {
    return new Promise((resolve) => {
        chrome.runtime.sendMessage({ action }, (res) => resolve(chrome.runtime.lastError ? null : res));
    });
}
const same = (...vals) => vals.every(v => JSON.stringify(v) === JSON.stringify(vals[0]));
const fmt = (v) => v === null || v === undefined ? '—' : Array.isArray(v) ? v.join(', ') : String(v);

const CH_PLATFORM = { Win32: 'Windows', MacIntel: 'macOS' };
const chPlatformOf = (platform) => CH_PLATFORM[platform] || (/^Linux/.test(platform) ? 'Linux' : null);
const GL_BACKEND = { Windows: /Direct3D|D3D/, macOS: /Metal|OpenGL/, Linux: /OpenGL|Vulkan|Mesa/ };

// ---- Checks ----
function networkChecks(status, circuit, probe) {
    const results = [];
    const cfg = status.cfg;

    results.push({
        icon: '🧅', title: 'Tor Bağlantısı', category: 'Tor & Ağ',
        status: circuit && circuit.isTor ? 'pass' : 'fail',
        rows: [
            { label: 'Çıkış IP', value: circuit && circuit.ip || 'alınamadı', good: !!(circuit && circuit.isTor), bad: !(circuit && circuit.isTor) },
            { label: 'Çıkış Ülkesi', value: circuit && circuit.country ? `${circuit.flag} ${circuit.country}` : '—', neutral: true },
            { label: 'Yeni devre', value: String(circuit ? circuit.count : 0), neutral: true }
        ]
    });

    results.push({
        icon: '🌉', title: 'Tor Köprüsü', category: 'Tor & Ağ',
        status: status.bridgeOk ? 'pass' : 'fail',
        rows: [
            { label: 'Durum', value: status.bridgeOk ? 'Yanıt veriyor' : 'Ulaşılamıyor', good: status.bridgeOk, bad: !status.bridgeOk },
            { label: 'Mod', value: cfg.native ? 'Rust başlatıcı (native messaging)' : 'Torelium.ps1 (HTTP 127.0.0.1:9060)', neutral: true }
        ]
    });

    const exitMatch = circuit && circuit.country && circuit.country.toUpperCase() === cfg.country;
    results.push({
        icon: '🗺️', title: 'Çıkış Ülkesi ↔ Bölge', category: 'Tor & Ağ',
        status: exitMatch ? 'pass' : 'warn',
        rows: [
            { label: 'Bölge', value: `${cfg.country} (${cfg.locale}, ${cfg.timezone})`, neutral: true },
            { label: 'Çıkış', value: circuit && circuit.country || '—', good: exitMatch, warn: !exitMatch },
            ...(exitMatch ? [] : [{ label: 'İpucu', value: cfg.native ? 'torelium --match-exit ile eşleyin' : 'IP konumu saat dilimiyle uyuşmuyor', warn: true }])
        ]
    });

    const rtc = probe ? probe.webrtc : null;
    const policyOk = status.webrtcPolicy === 'disable_non_proxied_udp';
    const leaks = rtc && rtc.leaks ? rtc.leaks : [];
    results.push({
        icon: '📡', title: 'WebRTC IP Sızıntısı', category: 'Tor & Ağ',
        status: leaks.length ? 'fail' : policyOk && rtc && !rtc.error ? 'pass' : 'warn',
        rows: [
            { label: 'Politika', value: status.webrtcPolicy, good: policyOk, bad: !policyOk },
            { label: 'ICE adayı', value: rtc ? (rtc.error ? `test hatası: ${rtc.error}` : String(rtc.count)) : '—', neutral: true },
            { label: 'Sızan adres', value: leaks.length ? leaks.join(', ') : 'yok', good: !leaks.length, bad: !!leaks.length }
        ]
    });
    return results;
}

function pageChecks(cfg, p) {
    const results = [];
    const w = p.worker || {};

    // Region
    const tzOk = p.timeZone === cfg.timezone && (!p.worker || w.timeZone === cfg.timezone);
    const offsetOk = p.dateOffset === p.intlOffset;
    results.push({
        icon: '🕐', title: 'Saat Dilimi', category: 'Bölge Tutarlılığı',
        status: tzOk && offsetOk ? 'pass' : 'fail',
        rows: [
            { label: 'Beklenen', value: cfg.timezone, neutral: true },
            { label: 'Sayfa', value: fmt(p.timeZone), good: p.timeZone === cfg.timezone, bad: p.timeZone !== cfg.timezone },
            { label: 'Worker', value: fmt(w.timeZone), good: w.timeZone === cfg.timezone, bad: w.timeZone !== cfg.timezone },
            { label: 'Date ↔ Intl ofseti', value: `${p.dateOffset} / ${p.intlOffset} dk`, good: offsetOk, bad: !offsetOk }
        ]
    });

    const lang0 = p.languages[0];
    const langOk = lang0 === cfg.locale && (!p.worker || same(w.languages, p.languages));
    const intlOk = typeof p.intlLocale === 'string' && p.intlLocale.split('-')[0] === cfg.locale.split('-')[0];
    results.push({
        icon: '🌍', title: 'Dil', category: 'Bölge Tutarlılığı',
        status: langOk ? (intlOk ? 'pass' : 'warn') : 'fail',
        rows: [
            { label: 'Beklenen', value: cfg.locale, neutral: true },
            { label: 'navigator.languages', value: fmt(p.languages), good: lang0 === cfg.locale, bad: lang0 !== cfg.locale },
            { label: 'Worker', value: fmt(w.languages), good: same(w.languages, p.languages), bad: !same(w.languages, p.languages) },
            { label: 'Intl yerel ayarı', value: fmt(p.intlLocale), good: intlOk, warn: !intlOk }
        ]
    });

    // Browser identity
    const expectedCh = chPlatformOf(p.platform);
    const versionOk = !p.chMajor || p.uaMajor === p.chMajor;
    const platformOk = !p.chPlatform || p.chPlatform === expectedCh;
    const workerUaOk = !p.worker || w.userAgent === p.userAgent;
    const headless = /Headless/.test(p.userAgent);
    results.push({
        icon: '🌐', title: 'User-Agent ↔ Client Hints', category: 'Tarayıcı Kimliği',
        status: versionOk && platformOk && workerUaOk && !headless ? 'pass' : 'fail',
        rows: [
            { label: 'User-Agent', value: trunc(p.userAgent, 55), good: !headless, bad: headless },
            { label: 'Sürüm (UA / CH)', value: `${fmt(p.uaMajor)} / ${fmt(p.chMajor)}`, good: versionOk, bad: !versionOk },
            { label: 'Platform (JS / CH)', value: `${p.platform} / ${fmt(p.chPlatform)}`, good: platformOk, bad: !platformOk },
            { label: 'Worker UA', value: workerUaOk ? 'aynı' : 'farklı', good: workerUaOk, bad: !workerUaOk }
        ]
    });

    results.push({
        icon: '🤖', title: 'WebDriver Tespiti', category: 'Tarayıcı Kimliği',
        status: p.webdriver === false ? 'pass' : 'fail',
        rows: [{ label: 'navigator.webdriver', value: String(p.webdriver), good: p.webdriver === false, bad: p.webdriver !== false }]
    });

    // Hardware
    const hw = (o) => o ? `${o.cores} çekirdek / ${o.memory} GB` : '—';
    const hwSame = !!p.worker && !!p.iframe &&
        same([p.main.cores, p.main.memory], [p.iframe.cores, p.iframe.memory], [w.cores, w.memory]);
    results.push({
        icon: '⚙️', title: 'CPU / Bellek Tutarlılığı', category: 'Donanım Profili',
        status: hwSame ? 'pass' : cfg.native ? 'fail' : 'warn',
        rows: [
            { label: 'Sayfa', value: hw(p.main), neutral: true },
            { label: 'iframe', value: hw(p.iframe), good: same(p.iframe, { cores: p.main.cores, memory: p.main.memory }), bad: !same(p.iframe, { cores: p.main.cores, memory: p.main.memory }) },
            { label: 'Worker', value: hw(p.worker), good: hwSame, bad: !hwSame },
            ...(hwSame || cfg.native ? [] : [{ label: 'Not', value: 'PS1 modunda JS değerleri worker\'a ulaşmaz', warn: true }])
        ]
    });

    const s = p.screen;
    const fits = s.availWidth <= s.width && s.availHeight <= s.height && s.outerWidth <= s.width && s.outerHeight <= s.height;
    const mqOk = s.mqSize && s.mqRange;
    const mqTextOk = s.mqMediaText === `(max-device-width: ${s.width}px)`;
    results.push({
        icon: '🖥️', title: 'Ekran', category: 'Donanım Profili',
        status: fits && mqOk && mqTextOk ? 'pass' : 'warn',
        rows: [
            { label: 'Ekran', value: `${s.width}×${s.height}`, neutral: true },
            { label: 'Kullanılabilir', value: `${s.availWidth}×${s.availHeight}`, good: fits, warn: !fits },
            { label: 'Pencere', value: `${s.outerWidth}×${s.outerHeight} (DPR ${s.dpr})`, good: fits, warn: !fits },
            { label: 'CSS media query', value: mqOk ? 'eşleşiyor' : 'gerçek ekranı gösteriyor', good: mqOk, warn: !mqOk },
            { label: 'MediaQueryList.media', value: mqTextOk ? 'orijinal metin' : trunc(s.mqMediaText, 40), good: mqTextOk, warn: !mqTextOk }
        ]
    });

    const gl = p.main.gl;
    const backend = GL_BACKEND[expectedCh];
    const glPlatformOk = !!gl && (!backend || backend.test(gl.renderer));
    const glWorkerSame = !w.gl || !gl || w.gl.renderer === gl.renderer;
    results.push({
        icon: '🎮', title: 'WebGL GPU', category: 'Donanım Profili',
        status: !gl ? 'warn' : !glPlatformOk ? 'fail' : glWorkerSame ? 'pass' : 'warn',
        rows: [
            { label: 'Vendor', value: gl ? trunc(gl.vendor, 45) : 'WebGL yok', neutral: true },
            { label: 'Renderer', value: gl ? trunc(gl.renderer, 45) : '—', good: glPlatformOk, bad: !!gl && !glPlatformOk },
            { label: 'Worker (OffscreenCanvas)', value: w.gl ? trunc(w.gl.renderer, 45) : '—', good: glWorkerSame, warn: !glWorkerSame },
            ...(glWorkerSame ? [] : [{ label: 'Not', value: 'Eklenti worker içinde çalışamaz (bilinen kısıt)', warn: true }])
        ]
    });

    // Canvas & masking
    const c = p.canvas || {};
    const canvasOk = c.dataUrlStable && c.imageDataStable && c.blankUntouched;
    results.push({
        icon: '🎨', title: 'Canvas Gürültüsü', category: 'Canvas & Maskeleme',
        status: canvasOk ? 'pass' : 'fail',
        rows: [
            { label: 'toDataURL kararlı', value: c.dataUrlStable ? 'evet' : 'hayır', good: c.dataUrlStable, bad: !c.dataUrlStable },
            { label: 'getImageData kararlı', value: c.imageDataStable ? 'evet' : 'hayır', good: c.imageDataStable, bad: !c.imageDataStable },
            { label: 'Boş canvas temiz', value: c.blankUntouched ? 'evet' : 'hayır', good: c.blankUntouched, bad: !c.blankUntouched }
        ]
    });

    const failed = p.lies.filter(l => !l.ok);
    results.push({
        icon: '🔗', title: 'Native Maskeleme (Yalan Tespiti)', category: 'Canvas & Maskeleme',
        status: failed.length ? 'fail' : 'pass',
        rows: failed.length
            ? failed.map(l => ({ label: l.label, value: 'tespit edilebilir', bad: true }))
            : [{ label: 'Kontrol edilen API', value: `${p.lies.length} / ${p.lies.length} native görünüyor`, good: true }]
    });

    results.push({
        icon: '🧩', title: 'Eklenti Görünürlüğü', category: 'Canvas & Maskeleme',
        status: p.extensionExposed ? 'fail' : 'pass',
        rows: [{ label: 'Sayfadan erişim', value: p.extensionExposed ? 'eklenti dosyaları okunabiliyor' : 'engelli', good: !p.extensionExposed, bad: p.extensionExposed }]
    });
    return results;
}

// ---- Render ----
function statusLabel(s) {
    if (s === 'pass') return '✅ PASS';
    if (s === 'fail') return '❌ FAIL';
    return '⚠️ WARN';
}

function renderCard(item) {
    const valueClass = (r) => r.good ? 'good' : r.warn ? 'warn' : r.bad ? 'bad' : '';
    const rows = item.rows.map(r => `
        <div class="value-row">
            <span class="value-label">${escapeHtml(r.label)}</span>
            <span class="value-actual ${valueClass(r)}">${escapeHtml(r.value)}</span>
        </div>`).join('');

    return `
    <div class="check-card ${item.status}">
      <div class="card-header">
        <span class="card-icon">${escapeHtml(item.icon)}</span>
        <span class="card-title">${escapeHtml(item.title)}</span>
        <span class="card-status ${item.status}">${statusLabel(item.status)}</span>
      </div>
      <div class="card-body">${rows}</div>
    </div>`;
}

function renderSummary(results) {
    const pass = results.filter(r => r.status === 'pass').length;
    const fail = results.filter(r => r.status === 'fail').length;
    const warn = results.filter(r => r.status === 'warn').length;
    const total = results.length;
    const pct = Math.round((pass / total) * 100);
    const scoreColor = pct >= 80 ? '#22c55e' : pct >= 60 ? '#f59e0b' : '#ef4444';
    const radius = 24;
    const circ = 2 * Math.PI * radius;
    const offset = circ * (1 - pct / 100);

    return `
    <div class="score-ring">
      <svg width="60" height="60" viewBox="0 0 60 60">
        <circle cx="30" cy="30" r="${radius}" fill="none" stroke="rgba(255,255,255,0.06)" stroke-width="5"/>
        <circle cx="30" cy="30" r="${radius}" fill="none" stroke="${scoreColor}" stroke-width="5"
          stroke-dasharray="${circ.toFixed(1)}" stroke-dashoffset="${offset.toFixed(1)}"
          stroke-linecap="round"/>
      </svg>
      <div class="score-text">
        <div class="num" style="color:${scoreColor}">${pct}</div>
        <div class="den">/ 100</div>
      </div>
    </div>
    <div class="summary-info">
      <h2>${pct >= 80 ? '🛡️ Gizlilik İyi Durumda' : pct >= 60 ? '⚠️ Dikkat Gerektiriyor' : '❌ Yüksek Risk'}</h2>
      <p>${pass} test geçti · ${fail} başarısız · ${warn} uyarı</p>
    </div>
    <div class="summary-badges">
      <span class="badge pass">✅ ${pass}</span>
      <span class="badge fail">❌ ${fail}</span>
      <span class="badge warn">⚠️ ${warn}</span>
    </div>`;
}

function groupByCategory(results) {
    const groups = {};
    for (const r of results) {
        if (!groups[r.category]) groups[r.category] = [];
        groups[r.category].push(r);
    }
    return groups;
}

async function runChecks() {
    const banner = document.getElementById('summaryBanner');
    const grid = document.getElementById('checkGrid');
    const btnRefresh = document.getElementById('btnRefresh');
    if (btnRefresh) btnRefresh.disabled = true;

    banner.innerHTML = '<div class="loading"><div class="spinner"></div>Test sayfası Tor üzerinden açılıyor...</div>';
    grid.innerHTML = '';

    const [status, circuit, creep, probeRes] = await Promise.all([
        send('getStatus'), send('getCircuitInfo'), send('getCreepSummary'), send('runProbe')
    ]);
    if (btnRefresh) btnRefresh.disabled = false;

    if (!status) {
        banner.innerHTML = '<div class="loading">Arka plan servisine ulaşılamadı.</div>';
        return;
    }

    const probe = probeRes && probeRes.ok ? probeRes.probe : null;
    const results = networkChecks(status, circuit, probe);
    if (probe) {
        results.push(...pageChecks(status.cfg, probe));
    } else {
        results.push({
            icon: '🧪', title: 'Sayfa Testleri', category: 'Tarayıcı Kimliği', status: 'fail',
            rows: [{ label: 'Hata', value: probeRes ? probeRes.error : 'yanıt yok', bad: true }]
        });
    }

    if (creep && creep.fpId) {
        const lies = parseInt(creep.liesCount, 10) || 0;
        results.unshift({
            icon: '🛡️', title: 'CreepJS Özeti (Canlı)', category: 'Gelişmiş Analiz',
            status: lies > 0 ? 'fail' : 'pass',
            rows: [
                { label: 'FP ID', value: trunc(creep.fpId, 24), neutral: true },
                { label: 'Tespit Edilen Yalan', value: String(lies), bad: lies > 0, good: lies === 0 },
                { label: 'Headless', value: creep.headlessRating || '—', neutral: true },
                { label: 'Stealth', value: creep.stealthRating || '—', neutral: true }
            ]
        });
    }

    banner.innerHTML = renderSummary(results);
    const groups = groupByCategory(results);
    let html = '';
    for (const [cat, items] of Object.entries(groups)) {
        html += `<div class="section-title">${escapeHtml(cat)}</div><div class="grid">`;
        html += items.map(renderCard).join('');
        html += `</div>`;
    }
    grid.innerHTML = html;
}

// ---- Tab Switching ----
function initTabs() {
    document.querySelectorAll('.tab').forEach(tab => {
        tab.addEventListener('click', () => {
            document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
            document.querySelectorAll('.view-panel').forEach(p => p.classList.remove('active'));
            tab.classList.add('active');
            const target = document.getElementById(tab.dataset.target);
            if (target) target.classList.add('active');
        });
    });
}

// ---- Deep Scrape Logic ----
const CREEP_PATH_MAP = [
    { name: "Ana Sayfa", path: "/creepjs/" },
    { name: "Workers", path: "/creepjs/tests/workers.html" },
    { name: "Iframes", path: "/creepjs/tests/iframes.html" },
    { name: "Fonts", path: "/creepjs/tests/fonts.html" },
    { name: "Timezone", path: "/creepjs/tests/timezone.html" },
    { name: "Window", path: "/creepjs/tests/window.html" },
    { name: "Screen", path: "/creepjs/tests/screen.html" },
    { name: "Prototype", path: "/creepjs/tests/prototype.html" },
    { name: "DOMRect", path: "/creepjs/tests/domrect.html" },
    { name: "Emojis", path: "/creepjs/tests/emojis.html" },
    { name: "Math", path: "/creepjs/tests/math.html" },
    { name: "Machine", path: "/creepjs/tests/machine.html" },
    { name: "Extensions", path: "/creepjs/tests/extensions.html" },
    { name: "Proxy", path: "/creepjs/tests/proxy.html" }
];

function initDeepScrapeUI() {
    const list = document.getElementById('progressList');
    if (!list) return;
    list.innerHTML = CREEP_PATH_MAP.map(m => `
        <div class="progress-item waiting" id="p-${m.path.replace(/\//g, '_').replace(/\./g, '_')}">
           ⏳ ${m.name}
        </div>
    `).join('');
}

function renderDeepResults(results) {
    const container = document.getElementById('deepScrapeResults');
    if (!container) return;
    container.innerHTML = '';
    
    // Sort results by CREEP_PATH_MAP order
    const sortedPaths = CREEP_PATH_MAP.map(m => m.path).filter(p => results[p]);
    
    if (sortedPaths.length === 0) {
        container.innerHTML = '<div class="loading">Henüz veri toplanmadı.</div>';
        return;
    }

    for (const path of sortedPaths) {
        const data = results[path];
        const card = document.createElement('div');
        card.className = 'deep-result-card';
        
        const liesDetected = data.items.filter(i => i.isLies).length;
        const totalItems = data.items.length;
        
        const header = document.createElement('div');
        header.className = 'deep-result-header';
        header.innerHTML = `
            <div style="display:flex; flex-direction:column;">
                <strong style="font-size:13px;">${CREEP_PATH_MAP.find(m=>m.path===path)?.name || data.title}</strong>
                <span style="font-size:10px; color:var(--text-muted);">${path}</span>
            </div>
            <span class="badge ${liesDetected > 0 ? 'fail' : 'pass'}">
                ${liesDetected} / ${totalItems} Tespit
            </span>
        `;
        
        const body = document.createElement('div');
        body.className = 'deep-result-body';
        
        let rowsHtml = data.items.map(item => `
            <div class="value-row" style="margin-bottom:6px; border-bottom:1px solid rgba(255,255,255,0.02); padding-bottom:4px;">
                <span class="value-label" style="font-size:11px;">${escapeHtml(item.label)}</span>
                <div style="display:flex; flex-direction:column; align-items:flex-end;">
                    <span class="value-actual ${item.isLies ? 'bad' : 'good'}" style="font-size:11px;">${escapeHtml(item.value)}</span>
                    ${item.detail ? `<span style="font-size:9px; color:var(--text-muted); text-align:right;">${escapeHtml(item.detail)}</span>` : ''}
                </div>
            </div>
        `).join('');
        
        body.innerHTML = `<div class="card-body">${rowsHtml}</div>`;
        header.addEventListener('click', () => body.classList.toggle('active'));
        
        card.appendChild(header);
        card.appendChild(body);
        container.appendChild(card);
    }
}

function setupDeepScrapeListeners() {
    const btnStart = document.getElementById('btnStartDeepScrape');
    if (btnStart) {
        btnStart.addEventListener('click', () => {
            initDeepScrapeUI();
            document.getElementById('deepScrapeProgressArea').style.display = 'block';
            document.getElementById('deepScrapeStatus').innerText = 'Tarama başlatıldı, sayfalar geziliyor...';
            document.getElementById('deepScrapeResults').innerHTML = '<div class="loading"><div class="spinner"></div>Veriler toplanıyor...</div>';
            chrome.runtime.sendMessage({ action: "startDeepScrape" });
            btnStart.disabled = true;
            btnStart.style.opacity = "0.5";
        });
    }

    chrome.runtime.onMessage.addListener((msg) => {
        if (msg.action === "deepScrapeProgress") {
            const id = `p-${msg.path.replace(/\//g, '_').replace(/\./g, '_')}`;
            const el = document.getElementById(id);
            if (el) {
                el.classList.remove('waiting');
                el.classList.add('done');
                const name = CREEP_PATH_MAP.find(m => m.path === msg.path)?.name || msg.path;
                el.innerText = '✅ ' + name;
            }
            document.getElementById('deepScrapeStatus').innerText = `Tarama devam ediyor: ${msg.index + 1} / ${msg.total}`;
        }
        
        if (msg.action === "deepScrapeComplete") {
            document.getElementById('deepScrapeStatus').innerText = 'Tarama tamamlandı! Tüm sayfalar incelendi.';
            const btnStart = document.getElementById('btnStartDeepScrape');
            if (btnStart) {
                btnStart.disabled = false;
                btnStart.style.opacity = "1";
                btnStart.innerText = "↻ Taramayı Yeniden Başlat";
            }
            renderDeepResults(msg.results);
        }
    });
}

// ---- Init ----
document.addEventListener('DOMContentLoaded', () => {
    runChecks();
    initTabs();
    setupDeepScrapeListeners();

    // Check if there are existing results to display
    chrome.runtime.sendMessage({ action: "getDeepScrapeResults" }, (results) => {
        if (results && Object.keys(results).length > 0) {
            document.getElementById('deepScrapeProgressArea').style.display = 'block';
            document.getElementById('deepScrapeStatus').innerText = 'Önceki tarama sonuçları yüklendi.';
            // Mark all as done in UI if viewing old results
            initDeepScrapeUI();
            Object.keys(results).forEach(path => {
                const id = `p-${path.replace(/\//g, '_').replace(/\./g, '_')}`;
                const el = document.getElementById(id);
                if (el) { el.classList.remove('waiting'); el.classList.add('done'); }
            });
            renderDeepResults(results);
        }
    });

    const btnRefresh = document.getElementById('btnRefresh');
    if (btnRefresh) {
        btnRefresh.addEventListener('click', runChecks);
    }
});

