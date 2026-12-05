use crate::assets::{Archive, Asset};
use anyhow::{bail, Context, Result};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{self, BufReader, Read, Seek, Write};
use std::path::Path;
use std::process::Command;

/// Downloads `asset`, verifies its SHA256 and unpacks it into `dest`.
/// Unpacking goes to a sibling temp dir that is renamed into place only after
/// it succeeded, so an interrupted run never leaves a half-installed tree.
pub fn install(asset: &Asset, label: &str, dest: &Path) -> Result<()> {
    let parent = dest.parent().context("hedef dizinin ustu yok")?;
    fs::create_dir_all(parent)?;
    let archive_path = parent.join(format!(".{label}.download"));
    let staging = parent.join(format!(".{label}.staging"));
    let _ = fs::remove_dir_all(&staging);

    println!("[{label}] Indiriliyor: {}", asset.url);
    let mut file = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(true)
        .open(&archive_path)?;
    let digest = fetch(&asset.url, &mut file)?;
    if !digest.eq_ignore_ascii_case(asset.sha256) {
        drop(file);
        let _ = fs::remove_file(&archive_path);
        bail!(
            "[{label}] SHA256 uyusmazligi!\n  beklenen: {}\n  gelen   : {digest}",
            asset.sha256
        );
    }
    println!("[{label}] SHA256 dogrulandi.");

    file.rewind()?;
    fs::create_dir_all(&staging)?;
    let reader = BufReader::new(file);
    let unpacked = match asset.kind {
        Archive::TarGz => unpack_tar(flate2::read::GzDecoder::new(reader), &staging),
        Archive::TarXz => unpack_tar(liblzma::read::XzDecoder::new(reader), &staging),
        Archive::Dmg => unpack_dmg(&archive_path, &staging),
    };
    let _ = fs::remove_file(&archive_path);
    if let Err(e) = unpacked {
        let _ = fs::remove_dir_all(&staging);
        return Err(e.context(format!("[{label}] arsiv acilamadi")));
    }

    let _ = fs::remove_dir_all(dest);
    fs::rename(&staging, dest)?;
    println!("[{label}] Kuruldu: {}", dest.display());
    Ok(())
}

fn fetch(url: &str, out: &mut File) -> Result<String> {
    let mut resp = ureq::get(url).call().with_context(|| format!("indirilemedi: {url}"))?;
    let total: Option<u64> = resp
        .headers()
        .get("content-length")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse().ok());
    let mut body = resp.body_mut().with_config().limit(u64::MAX).reader();

    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 256 * 1024];
    let mut done: u64 = 0;
    let mut last_report = 0u64;
    loop {
        let n = body.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        out.write_all(&buf[..n])?;
        done += n as u64;
        if done - last_report >= 4 * 1024 * 1024 {
            last_report = done;
            match total {
                Some(t) => print!("\r  {} / {} MB", done >> 20, t >> 20),
                None => print!("\r  {} MB", done >> 20),
            }
            let _ = io::stdout().flush();
        }
    }
    println!();
    out.flush()?;
    Ok(hex::encode(hasher.finalize()))
}

fn unpack_tar<R: Read>(reader: R, dest: &Path) -> Result<()> {
    let mut archive = tar::Archive::new(reader);
    archive.set_preserve_permissions(true);
    // tar::Archive::unpack refuses entries that escape `dest` (.. / absolute paths).
    archive.unpack(dest)?;
    Ok(())
}

fn unpack_dmg(dmg: &Path, dest: &Path) -> Result<()> {
    let mount = dest.join(".mnt");
    fs::create_dir_all(&mount)?;
    let status = Command::new("hdiutil")
        .args(["attach", "-nobrowse", "-readonly", "-noautoopen", "-mountpoint"])
        .arg(&mount)
        .arg(dmg)
        .stdout(std::process::Stdio::null())
        .status()
        .context("hdiutil calistirilamadi")?;
    if !status.success() {
        bail!("hdiutil attach basarisiz");
    }
    let result = (|| -> Result<()> {
        let app = fs::read_dir(&mount)?
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .find(|p| p.extension().is_some_and(|x| x == "app"))
            .context("dmg icinde .app bulunamadi")?;
        let target = dest.join(app.file_name().unwrap());
        let ok = Command::new("ditto").arg(&app).arg(&target).status()?.success();
        if !ok {
            bail!("ditto kopyalamasi basarisiz");
        }
        Ok(())
    })();
    let _ = Command::new("hdiutil")
        .args(["detach", "-quiet"])
        .arg(&mount)
        .status();
    let _ = fs::remove_dir(&mount);
    result
}
