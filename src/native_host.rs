//! Native messaging host: replaces the old PowerShell HTTP bridge on port 9060.
//! Chromium starts this process itself and talks over stdin/stdout, so there is
//! no listening socket, token or CORS to get wrong.

use crate::profile::{get_const, set_const};
use crate::tor::Control;
use anyhow::{Context, Result};
use serde_json::{json, Value};
use std::io::{self, Read, Write};
use std::net::IpAddr;
use std::path::PathBuf;
use std::process::ExitCode;

struct HostArgs {
    control_port: u16,
    cookie: PathBuf,
    ext: PathBuf,
}

fn parse(args: &[String]) -> Result<HostArgs> {
    let mut control_port = None;
    let mut cookie = None;
    let mut ext = None;
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--control-port" => control_port = it.next().map(|v| v.parse()).transpose()?,
            "--cookie" => cookie = it.next().map(PathBuf::from),
            "--ext" => ext = it.next().map(PathBuf::from),
            _ => {} // Chromium appends the caller origin (and a window handle on Windows).
        }
    }
    Ok(HostArgs {
        control_port: control_port.context("--control-port eksik")?,
        cookie: cookie.context("--cookie eksik")?,
        ext: ext.context("--ext eksik")?,
    })
}

pub fn run(args: &[String]) -> ExitCode {
    let host = match parse(args) {
        Ok(h) => h,
        Err(e) => {
            eprintln!("torelium native-host: {e:#}");
            return ExitCode::from(2);
        }
    };
    let mut stdin = io::stdin().lock();
    let mut stdout = io::stdout().lock();
    loop {
        let msg = match read_message(&mut stdin) {
            Ok(Some(m)) => m,
            Ok(None) => return ExitCode::SUCCESS,
            Err(_) => return ExitCode::FAILURE,
        };
        let reply = match handle(&host, &msg) {
            Ok(v) => v,
            Err(e) => json!({ "success": false, "message": format!("{e:#}") }),
        };
        if write_message(&mut stdout, &reply).is_err() {
            return ExitCode::FAILURE;
        }
    }
}

fn handle(host: &HostArgs, msg: &Value) -> Result<Value> {
    let ctl = || Control::connect(host.control_port, &host.cookie);
    match msg["cmd"].as_str().unwrap_or_default() {
        "ping" => Ok(json!({ "success": true, "message": "pong" })),
        "newnym" => {
            ctl()?.newnym().context("Tor NEWNYM reddedildi")?;
            Ok(json!({ "success": true, "message": "NEWNYM sent" }))
        }
        "country" => {
            let ip: IpAddr = msg["ip"].as_str().unwrap_or_default().parse().context("gecersiz IP")?;
            let country = ctl()?.country_of(ip).unwrap_or_else(|_| "??".into());
            Ok(json!({ "success": true, "country": country }))
        }
        "newseed" => {
            let seed = msg["seed"].as_u64().filter(|s| *s > 0 && *s < i32::MAX as u64).context("gecersiz seed")?;
            let path = host.ext.join("spoof.js");
            let src = std::fs::read_to_string(&path)?;
            let gen: u64 = get_const(&src, "__TORE_GEN__").and_then(|g| g.parse().ok()).unwrap_or(0);
            let src = set_const(&src, "__TORE_SEED__", &seed.to_string())?;
            let src = set_const(&src, "__TORE_GEN__", &(gen + 1).to_string())?;
            // Chromium serves a content script file it has already loaded from
            // cache, so each generation gets its own file name for registration.
            let file = format!("spoof.{}.js", gen + 1);
            std::fs::write(host.ext.join(&file), &src)?;
            let tmp = path.with_extension("js.tmp");
            std::fs::write(&tmp, &src)?;
            std::fs::rename(&tmp, &path)?;
            Ok(json!({ "success": true, "message": "Seed updated", "file": file }))
        }
        other => Ok(json!({ "success": false, "message": format!("bilinmeyen komut: {other}") })),
    }
}

fn read_message(r: &mut impl Read) -> Result<Option<Value>> {
    let mut len = [0u8; 4];
    match r.read_exact(&mut len) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e.into()),
    }
    let len = u32::from_ne_bytes(len) as usize;
    anyhow::ensure!(len <= 64 * 1024, "mesaj cok buyuk");
    let mut buf = vec![0u8; len];
    r.read_exact(&mut buf)?;
    Ok(Some(serde_json::from_slice(&buf)?))
}

fn write_message(w: &mut impl Write, v: &Value) -> Result<()> {
    let bytes = serde_json::to_vec(v)?;
    w.write_all(&(bytes.len() as u32).to_ne_bytes())?;
    w.write_all(&bytes)?;
    w.flush()?;
    Ok(())
}
