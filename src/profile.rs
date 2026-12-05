use anyhow::{bail, Context, Result};
use std::fs;
use std::path::{Path, PathBuf};

pub const EXTENSION_ID: &str = "abhpalikbpidoaleeoblekllgbkdkgfg";
pub const NATIVE_HOST: &str = "com.torelium.bridge";

/// The extension is compiled into the binary so a single file is all a user needs.
const EXTENSION_FILES: &[(&str, &[u8])] = &[
    ("manifest.json", include_bytes!("../extension/manifest.json")),
    ("background.js", include_bytes!("../extension/background.js")),
    ("spoof.js", include_bytes!("../extension/spoof.js")),
    ("probe.js", include_bytes!("../extension/probe.js")),
    ("popup.html", include_bytes!("../extension/popup.html")),
    ("popup.js", include_bytes!("../extension/popup.js")),
    ("checklist.html", include_bytes!("../extension/checklist.html")),
    ("checklist.js", include_bytes!("../extension/checklist.js")),
    ("creep_scraper.js", include_bytes!("../extension/creep_scraper.js")),
    ("icon128.png", include_bytes!("../extension/icon128.png")),
];

/// A per-session browser profile that is deleted on drop.
pub struct Profile {
    pub root: PathBuf,
    keep: bool,
}

impl Profile {
    pub fn create(keep: bool) -> Result<Self> {
        let root = std::env::temp_dir().join(format!("torelium-{:016x}", fastrand::u64(..)));
        fs::create_dir(&root).context("gecici profil olusturulamadi")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&root, fs::Permissions::from_mode(0o700))?;
        }
        Ok(Profile { root, keep })
    }

    pub fn extension_dir(&self) -> PathBuf {
        self.root.join("ToreliumExtension")
    }

    pub fn write_extension(&self, seed: u32, region: usize) -> Result<PathBuf> {
        let dir = self.extension_dir();
        fs::create_dir_all(&dir)?;
        for (name, bytes) in EXTENSION_FILES {
            let path = dir.join(name);
            if *name == "spoof.js" {
                let mut src = String::from_utf8(bytes.to_vec())?;
                src = set_const(&src, "__TORE_SEED__", &seed.to_string())?;
                src = set_const(&src, "__TORE_LOC__", &region.to_string())?;
                src = set_const(&src, "__TORE_NATIVE__", "true")?;
                src = set_const(&src, "__TORE_GEN__", "0")?;
                src = set_const(&src, "__TORE_KEY__", &format!("'{:016x}{:016x}'", fastrand::u64(..), fastrand::u64(..)))?;
                fs::write(path, src)?;
            } else {
                fs::write(path, bytes)?;
            }
        }
        Ok(dir)
    }

    pub fn write_preferences(&self, accept_languages: &str) -> Result<()> {
        let default = self.root.join("Default");
        fs::create_dir_all(&default)?;
        let prefs = serde_json::json!({
            "extensions": { "pinned_extensions": [EXTENSION_ID] },
            // Drives both navigator.languages and the Accept-Language header,
            // so JS and network layers agree without any header rewriting.
            "intl": { "accept_languages": accept_languages, "selected_languages": accept_languages },
            "webrtc": {
                "ip_handling_policy": "disable_non_proxied_udp",
                "multiple_routes_enabled": false,
                "nonproxied_udp_enabled": false
            },
            "net": { "network_prediction_options": 2 },
            "search": { "suggest_enabled": false },
            "browser": { "check_default_browser": false },
            "profile": {
                "default_content_setting_values": { "geolocation": 2, "notifications": 2 }
            }
        });
        fs::write(default.join("Preferences"), serde_json::to_vec(&prefs)?)?;
        Ok(())
    }

    /// Registers the native messaging host. On Linux and macOS Chromium looks in
    /// `<user-data-dir>/NativeMessagingHosts`, so nothing outside the profile is touched.
    pub fn write_native_host(&self, exe: &Path, control_port: u16, cookie: &Path) -> Result<()> {
        let dir = self.root.join("NativeMessagingHosts");
        fs::create_dir_all(&dir)?;

        let script = dir.join("torelium-host.sh");
        let body = format!(
            "#!/bin/sh\nexec {} native-host --control-port {} --cookie {} --ext {} \"$@\"\n",
            sh_quote(exe),
            control_port,
            sh_quote(cookie),
            sh_quote(&self.extension_dir()),
        );
        fs::write(&script, body)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&script, fs::Permissions::from_mode(0o700))?;
        }

        let manifest = serde_json::json!({
            "name": NATIVE_HOST,
            "description": "Torelium Tor control bridge",
            "path": script,
            "type": "stdio",
            "allowed_origins": [format!("chrome-extension://{EXTENSION_ID}/")]
        });
        fs::write(dir.join(format!("{NATIVE_HOST}.json")), serde_json::to_vec_pretty(&manifest)?)?;
        Ok(())
    }
}

impl Drop for Profile {
    fn drop(&mut self) {
        if self.keep {
            println!("[PROFIL] Korundu: {}", self.root.display());
        } else {
            let _ = fs::remove_dir_all(&self.root);
        }
    }
}

/// Reads the value of a `const NAME = value;` line in spoof.js.
pub fn get_const<'a>(src: &'a str, name: &str) -> Option<&'a str> {
    let needle = format!("const {name} = ");
    let start = src.find(&needle)? + needle.len();
    let end = start + src[start..].find(';')?;
    Some(&src[start..end])
}

/// Replaces the value of a `const NAME = value;` line in spoof.js.
pub fn set_const(src: &str, name: &str, value: &str) -> Result<String> {
    let needle = format!("const {name} = ");
    let start = src.find(&needle).with_context(|| format!("spoof.js icinde {name} yok"))? + needle.len();
    let end = start + src[start..].find(';').context("bozuk sabit tanimi")?;
    if src[start..end].contains('\n') {
        bail!("bozuk sabit tanimi: {name}");
    }
    Ok(format!("{}{}{}", &src[..start], value, &src[end..]))
}

fn sh_quote(p: &Path) -> String {
    format!("'{}'", p.to_string_lossy().replace('\'', r"'\''"))
}
