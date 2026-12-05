mod assets;
mod download;
mod identity;
mod native_host;
mod profile;
mod tor;

use anyhow::{bail, Context, Result};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitCode};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

const USAGE: &str = "\
Torelium - Tor + Helium gizlilik tarayicisi (Linux / macOS)

Kullanim: torelium [secenekler] [URL...]

Secenekler:
  --region <kod>        Bolge profili: random (varsayilan), us, gb, de, fr, jp, es, it, nl
  --match-exit          Tor cikis dugumunu bolgenin ulkesinden sec (IP/saat dilimi tutarliligi)
  --helium <yol>        Helium calistirilabilir dosyasi (varsayilan: sistemdeki, yoksa indirilir)
  --tor <yol>           tor calistirilabilir dosyasi (varsayilan: Tor Expert Bundle indirilir)
  --test-pages          CreepJS ve diger parmak izi test sayfalarini da ac
  --keep-profile        Cikista gecici profili silme (hata ayiklama icin)
  -h, --help            Bu yardimi goster

Ortam degiskenleri:
  TORELIUM_HOME         Indirilen Tor/Helium ve kalici Tor verisinin dizini
                        (varsayilan: ~/.local/share/torelium veya ~/Library/Application Support/torelium)
";

const TEST_PAGES: &[&str] = &[
    "https://abrahamjuliot.github.io/creepjs/",
    "https://browserleaks.com/",
    "https://coveryourtracks.eff.org/",
];

#[derive(Default)]
struct Options {
    region: Option<String>,
    match_exit: bool,
    helium: Option<PathBuf>,
    tor: Option<PathBuf>,
    test_pages: bool,
    keep_profile: bool,
    urls: Vec<String>,
}

fn parse_args(args: &[String]) -> Result<Option<Options>> {
    let mut o = Options::default();
    let mut it = args.iter();
    while let Some(a) = it.next() {
        let mut value = |name: &str| it.next().cloned().with_context(|| format!("{name} bir deger bekliyor"));
        match a.as_str() {
            "-h" | "--help" => return Ok(None),
            "--region" => o.region = Some(value("--region")?),
            "--match-exit" => o.match_exit = true,
            "--helium" => o.helium = Some(value("--helium")?.into()),
            "--tor" => o.tor = Some(value("--tor")?.into()),
            "--test-pages" => o.test_pages = true,
            "--keep-profile" => o.keep_profile = true,
            s if s.starts_with('-') => bail!("bilinmeyen secenek: {s}\n\n{USAGE}"),
            url => o.urls.push(url.to_string()),
        }
    }
    Ok(Some(o))
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("native-host") {
        return native_host::run(&args[1..]);
    }
    let opts = match parse_args(&args) {
        Ok(Some(o)) => o,
        Ok(None) => {
            print!("{USAGE}");
            return ExitCode::SUCCESS;
        }
        Err(e) => {
            eprintln!("{e:#}");
            return ExitCode::from(2);
        }
    };
    match run(opts) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("[HATA] {e:#}");
            ExitCode::FAILURE
        }
    }
}

fn home() -> Result<PathBuf> {
    if let Some(h) = std::env::var_os("TORELIUM_HOME") {
        return Ok(h.into());
    }
    Ok(dirs::data_local_dir().context("veri dizini bulunamadi")?.join("torelium"))
}

fn run(opts: Options) -> Result<()> {
    println!("==============================================");
    println!(" TORELIUM v{}  (Tor + Helium)", env!("CARGO_PKG_VERSION"));
    println!("==============================================");

    let home = home()?;
    let region_idx = identity::pick(opts.region.as_deref())?;
    let region = &identity::REGIONS[region_idx];
    let seed = identity::new_seed();

    let helium = resolve_helium(&opts, &home)?;
    let (tor_bin, geoip) = resolve_tor(&opts, &home)?;

    let interrupted = Arc::new(AtomicBool::new(false));
    {
        let flag = interrupted.clone();
        ctrlc::set_handler(move || flag.store(true, Ordering::SeqCst)).context("sinyal isleyici kurulamadi")?;
    }

    let tor_cfg = tor::TorConfig {
        binary: tor_bin,
        data_dir: home.join("tor-data"),
        geoip_dir: geoip,
        socks_port: tor::free_port()?,
        control_port: tor::free_port()?,
        exit_country: opts.match_exit.then(|| region.code.to_string()),
    };
    println!("[TOR] Baslatiliyor (SOCKS {}, kontrol {})", tor_cfg.socks_port, tor_cfg.control_port);
    let mut tor_child = KillOnDrop(tor::spawn(&tor_cfg)?);
    tor::wait_bootstrap(&tor_cfg, &mut tor_child.0, Duration::from_secs(180))?;
    println!("[TOR] Baglanti hazir.");

    let profile = profile::Profile::create(opts.keep_profile)?;
    let ext_dir = profile.write_extension(seed, region_idx)?;
    profile.write_preferences(region.accept_languages)?;
    let exe = std::env::current_exe()?;
    profile.write_native_host(&exe, tor_cfg.control_port, &tor_cfg.cookie_file())?;
    println!("[KIMLIK] Bolge: {} ({}, {})", region.code, region.locale, region.timezone);

    let mut urls = if opts.urls.is_empty() {
        vec!["https://check.torproject.org/".to_string()]
    } else {
        opts.urls.clone()
    };
    if opts.test_pages {
        urls.extend(TEST_PAGES.iter().map(|s| s.to_string()));
    }

    let mut browser = Command::new(&helium);
    browser
        .args(browser_args(&profile.root, &ext_dir, tor_cfg.socks_port, region.locale, region.accept_languages))
        .args(&urls)
        // Chromium reads the zone from TZ, so Date, Intl and every worker agree natively.
        .env("TZ", region.timezone)
        .env("LANGUAGE", region.locale.replace('-', "_"));
    let mut browser = KillOnDrop(browser.spawn().with_context(|| format!("Helium baslatilamadi: {}", helium.display()))?);
    println!("[HELIUM] Acildi. Kapatmak icin tarayiciyi kapatin veya Ctrl+C.");

    let mut stop_requested: Option<Instant> = None;
    loop {
        if browser.0.try_wait()?.is_some() {
            break;
        }
        if tor_child.0.try_wait()?.is_some() {
            eprintln!("[TOR] Beklenmedik sekilde kapandi; tarayici sonlandiriliyor.");
            break;
        }
        if interrupted.load(Ordering::SeqCst) {
            let since = *stop_requested.get_or_insert_with(Instant::now);
            if since.elapsed() > Duration::from_secs(5) {
                break; // KillOnDrop takes care of a browser that ignored SIGINT.
            }
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    drop(browser);
    drop(tor_child);
    drop(profile);
    println!("[TORELIUM] Kapatildi.");
    Ok(())
}

fn browser_args(profile: &Path, ext: &Path, socks_port: u16, locale: &str, accept_languages: &str) -> Vec<String> {
    vec![
        format!("--user-data-dir={}", profile.display()),
        format!("--load-extension={}", ext.display()),
        // Chromium 137+ ignores --load-extension unless this feature is turned off.
        "--disable-features=DisableLoadExtensionCommandLineSwitch".into(),
        format!("--proxy-server=socks5://127.0.0.1:{socks_port}"),
        // Send loopback through Tor as well: pages must not be able to probe local services.
        "--proxy-bypass-list=<-loopback>".into(),
        // Belt and braces against DNS leaks: nothing may be resolved locally.
        "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1".into(),
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp".into(),
        // Helium's engine-level noise for text metrics and client rects; unlike
        // JS hooks it also applies inside workers and cannot be detected as a lie.
        "--fingerprinting-client-rects-noise".into(),
        "--fingerprinting-canvas-measuretext-noise".into(),
        // The extension injects spoof.js into workers over chrome.debugger;
        // without this Chromium shows a "started debugging" infobar.
        "--silent-debugger-extension-api".into(),
        format!("--lang={locale}"),
        format!("--accept-lang={accept_languages}"),
        "--disable-background-networking".into(),
        "--disable-component-update".into(),
        "--disable-sync".into(),
        "--disable-client-side-phishing-detection".into(),
        "--disable-default-apps".into(),
        "--no-first-run".into(),
        "--no-default-browser-check".into(),
        "--force-device-scale-factor=1".into(),
        "--window-size=1280,720".into(),
        "--new-window".into(),
    ]
}

fn resolve_helium(opts: &Options, home: &Path) -> Result<PathBuf> {
    if let Some(p) = &opts.helium {
        anyhow::ensure!(p.exists(), "Helium bulunamadi: {}", p.display());
        return Ok(p.clone());
    }
    if let Some(p) = system_helium() {
        println!("[HELIUM] Sistemdeki kullaniliyor: {}", p.display());
        return Ok(p);
    }
    let dir = home.join(format!("helium-{}", assets::HELIUM_VERSION));
    if let Some(p) = bundled_helium(&dir) {
        return Ok(p);
    }
    download::install(&assets::helium()?, "HELIUM", &dir)?;
    bundled_helium(&dir).context("indirilen Helium icinde calistirilabilir dosya bulunamadi")
}

fn system_helium() -> Option<PathBuf> {
    let candidates: Vec<PathBuf> = if cfg!(target_os = "macos") {
        let mut v = vec![PathBuf::from("/Applications/Helium.app/Contents/MacOS/Helium")];
        if let Some(h) = dirs::home_dir() {
            v.push(h.join("Applications/Helium.app/Contents/MacOS/Helium"));
        }
        v
    } else {
        let mut v: Vec<PathBuf> = std::env::var_os("PATH")
            .map(|p| std::env::split_paths(&p).map(|d| d.join("helium")).collect())
            .unwrap_or_default();
        v.push("/opt/helium/helium-wrapper".into());
        v
    };
    candidates.into_iter().find(|p| p.is_file())
}

fn bundled_helium(dir: &Path) -> Option<PathBuf> {
    for entry in std::fs::read_dir(dir).ok()?.flatten() {
        let p = entry.path();
        if cfg!(target_os = "macos") {
            if p.extension().is_some_and(|e| e == "app") {
                let macos = p.join("Contents/MacOS");
                let bin = std::fs::read_dir(&macos).ok()?.flatten().map(|e| e.path()).find(|b| b.is_file());
                if bin.is_some() {
                    return bin;
                }
            }
        } else if p.is_dir() {
            for name in ["helium-wrapper", "chrome-wrapper", "helium"] {
                if p.join(name).is_file() {
                    return Some(p.join(name));
                }
            }
        }
    }
    None
}

fn resolve_tor(opts: &Options, home: &Path) -> Result<(PathBuf, Option<PathBuf>)> {
    if let Some(p) = &opts.tor {
        anyhow::ensure!(p.exists(), "tor bulunamadi: {}", p.display());
        let geoip = ["/usr/share/tor", "/usr/local/share/tor", "/opt/homebrew/share/tor"]
            .iter()
            .map(PathBuf::from)
            .find(|d| d.join("geoip").is_file());
        return Ok((p.clone(), geoip));
    }
    let dir = home.join(format!("tor-{}", assets::TOR_VERSION));
    let bin = dir.join("tor").join("tor");
    if !bin.is_file() {
        download::install(&assets::tor()?, "TOR", &dir)?;
    }
    Ok((bin, Some(dir.join("data"))))
}

/// Kills the child (and reaps it) when dropped, so every exit path cleans up.
struct KillOnDrop(Child);

impl Drop for KillOnDrop {
    fn drop(&mut self) {
        if let Ok(None) = self.0.try_wait() {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
}
