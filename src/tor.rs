use anyhow::{bail, Context, Result};
use std::io::{BufRead, BufReader, Write};
use std::net::{IpAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

pub struct TorConfig {
    pub binary: PathBuf,
    pub data_dir: PathBuf,
    pub geoip_dir: Option<PathBuf>,
    pub socks_port: u16,
    pub control_port: u16,
    pub exit_country: Option<String>,
}

impl TorConfig {
    pub fn cookie_file(&self) -> PathBuf {
        self.data_dir.join("control_auth_cookie")
    }
}

/// Asks the OS for an unused loopback port. There is a small window before Tor
/// binds it, which is acceptable for a desktop launcher.
pub fn free_port() -> Result<u16> {
    Ok(TcpListener::bind("127.0.0.1:0")?.local_addr()?.port())
}

pub fn spawn(cfg: &TorConfig) -> Result<Child> {
    std::fs::create_dir_all(&cfg.data_dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&cfg.data_dir, std::fs::Permissions::from_mode(0o700))?;
    }

    let mut cmd = Command::new(&cfg.binary);
    cmd.arg("--SocksPort").arg(format!("127.0.0.1:{}", cfg.socks_port))
        .arg("--ControlPort").arg(format!("127.0.0.1:{}", cfg.control_port))
        .arg("--CookieAuthentication").arg("1")
        .arg("--DataDirectory").arg(&cfg.data_dir)
        .arg("--AvoidDiskWrites").arg("1")
        .arg("--ClientOnly").arg("1")
        // Tor exits on its own if the launcher dies without cleaning up.
        .arg("--__OwningControllerProcess").arg(std::process::id().to_string())
        .arg("--Log").arg("notice stderr")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    if let Some(dir) = &cfg.geoip_dir {
        cmd.arg("--GeoIPFile").arg(dir.join("geoip"));
        cmd.arg("--GeoIPv6File").arg(dir.join("geoip6"));
    }
    if let Some(cc) = &cfg.exit_country {
        cmd.arg("--ExitNodes").arg(format!("{{{cc}}}"));
    }
    // The expert bundle ships its own libevent/openssl next to the binary.
    if let Some(dir) = cfg.binary.parent() {
        let var = if cfg!(target_os = "macos") { "DYLD_LIBRARY_PATH" } else { "LD_LIBRARY_PATH" };
        cmd.env(var, dir);
    }
    cmd.spawn().with_context(|| format!("tor baslatilamadi: {}", cfg.binary.display()))
}

/// Waits for the control port, then polls bootstrap progress until 100%.
pub fn wait_bootstrap(cfg: &TorConfig, child: &mut Child, timeout: Duration) -> Result<()> {
    let start = Instant::now();
    let mut ctl = loop {
        if let Some(status) = child.try_wait()? {
            bail!("tor erken sonlandi ({status})");
        }
        if cfg.cookie_file().exists() {
            if let Ok(c) = Control::connect(cfg.control_port, &cfg.cookie_file()) {
                break c;
            }
        }
        if start.elapsed() > Duration::from_secs(20) {
            bail!("tor kontrol portuna baglanilamadi");
        }
        std::thread::sleep(Duration::from_millis(250));
    };

    let mut last = -1;
    loop {
        if let Some(status) = child.try_wait()? {
            bail!("tor bootstrap sirasinda sonlandi ({status})");
        }
        let phase = ctl.getinfo("status/bootstrap-phase")?;
        let progress: i32 = phase
            .split_whitespace()
            .find_map(|t| t.strip_prefix("PROGRESS="))
            .and_then(|p| p.parse().ok())
            .unwrap_or(0);
        if progress != last {
            print!("\r[TOR] Bootstrap %{progress}  ");
            let _ = std::io::stdout().flush();
            last = progress;
        }
        if progress >= 100 {
            println!();
            return Ok(());
        }
        if start.elapsed() > timeout {
            println!();
            bail!("tor {}s icinde baglanamadi (son durum: {phase})", timeout.as_secs());
        }
        std::thread::sleep(Duration::from_millis(500));
    }
}

/// Minimal Tor control-protocol client (control-spec.txt, section 2.3).
pub struct Control {
    writer: TcpStream,
    reader: BufReader<TcpStream>,
}

impl Control {
    pub fn connect(port: u16, cookie_file: &Path) -> Result<Self> {
        let stream = TcpStream::connect(("127.0.0.1", port))?;
        stream.set_read_timeout(Some(Duration::from_secs(10)))?;
        let mut ctl = Control { reader: BufReader::new(stream.try_clone()?), writer: stream };
        let cookie = std::fs::read(cookie_file).context("tor cookie okunamadi")?;
        ctl.command(&format!("AUTHENTICATE {}", hex::encode(cookie)))
            .context("tor AUTHENTICATE reddedildi")?;
        Ok(ctl)
    }

    /// Sends one command and returns the reply lines (status code stripped).
    pub fn command(&mut self, cmd: &str) -> Result<Vec<String>> {
        if cmd.contains(['\r', '\n']) {
            bail!("gecersiz kontrol komutu");
        }
        self.writer.write_all(cmd.as_bytes())?;
        self.writer.write_all(b"\r\n")?;
        let mut lines = Vec::new();
        loop {
            let mut line = String::new();
            if self.reader.read_line(&mut line)? == 0 {
                bail!("tor kontrol baglantisi kapandi");
            }
            let line = line.trim_end_matches(['\r', '\n']);
            if line.len() < 4 {
                bail!("bozuk tor yaniti: {line}");
            }
            let (code, sep, rest) = (&line[..3], &line[3..4], &line[4..]);
            if !code.starts_with('2') {
                bail!("{line}");
            }
            match sep {
                " " => {
                    lines.push(rest.to_string());
                    return Ok(lines);
                }
                "-" => lines.push(rest.to_string()),
                "+" => {
                    // Multi-line data block, terminated by a lone ".".
                    let mut data = rest.to_string();
                    loop {
                        let mut l = String::new();
                        if self.reader.read_line(&mut l)? == 0 {
                            bail!("tor kontrol baglantisi kapandi");
                        }
                        let l = l.trim_end_matches(['\r', '\n']);
                        if l == "." {
                            break;
                        }
                        data.push('\n');
                        data.push_str(l.strip_prefix('.').unwrap_or(l));
                    }
                    lines.push(data);
                }
                _ => bail!("bozuk tor yaniti: {line}"),
            }
        }
    }

    pub fn getinfo(&mut self, key: &str) -> Result<String> {
        let prefix = format!("{key}=");
        self.command(&format!("GETINFO {key}"))?
            .into_iter()
            .find_map(|l| l.strip_prefix(&prefix).map(str::to_string))
            .with_context(|| format!("GETINFO {key} yanitsiz"))
    }

    pub fn newnym(&mut self) -> Result<()> {
        self.command("SIGNAL NEWNYM").map(|_| ())
    }

    pub fn country_of(&mut self, ip: IpAddr) -> Result<String> {
        // `ip` is a parsed address, so its Display form cannot carry CR/LF.
        Ok(self.getinfo(&format!("ip-to-country/{ip}"))?.to_uppercase())
    }
}
