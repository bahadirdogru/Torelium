//! Pinned download sources. Every archive is verified against the SHA256 below
//! before it is unpacked; bumping a version means updating the hash too.
//!
//! Tor:    https://dist.torproject.org/torbrowser/<ver>/sha256sums-signed-build.txt
//! Helium: GitHub release asset digests (`gh release view -R imputnet/helium-linux`)

pub const TOR_VERSION: &str = "16.0.3";
pub const HELIUM_VERSION: &str = "0.22.7.1";

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Archive {
    TarGz,
    TarXz,
    Dmg,
}

pub struct Asset {
    pub url: String,
    pub sha256: &'static str,
    pub kind: Archive,
}

fn target() -> anyhow::Result<(&'static str, &'static str)> {
    let os = match std::env::consts::OS {
        "linux" => "linux",
        "macos" => "macos",
        other => anyhow::bail!(
            "'{other}' desteklenmiyor. Windows icin Torelium.ps1 kullanin."
        ),
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x86_64",
        "aarch64" => "aarch64",
        other => anyhow::bail!("'{other}' mimarisi desteklenmiyor."),
    };
    Ok((os, arch))
}

pub fn tor() -> anyhow::Result<Asset> {
    let (os, arch) = target()?;
    let sha256 = match (os, arch) {
        ("linux", "x86_64") => "a3fae0d3c263b81ba09e3446bd2af92bc9f8f6edf5bd8f16ab666c6140dc29f7",
        ("linux", "aarch64") => "4252a9635fa7c9ab65bb26568364f76adaf0b7f23a1e60448c2d855afdd3f57b",
        ("macos", "x86_64") => "57b86966733bc1abf7f2aedaad95a94f4dd79517bdadf9028260f2ac97204a8a",
        ("macos", "aarch64") => "0afc78ae11288edd5e5cbb6f3ca45ede0505f275aabd95ccccd620630ee59e28",
        _ => unreachable!(),
    };
    Ok(Asset {
        url: format!(
            "https://archive.torproject.org/tor-package-archive/torbrowser/{v}/tor-expert-bundle-{os}-{arch}-{v}.tar.gz",
            v = TOR_VERSION
        ),
        sha256,
        kind: Archive::TarGz,
    })
}

pub fn helium() -> anyhow::Result<Asset> {
    let (os, arch) = target()?;
    let v = HELIUM_VERSION;
    let (url, sha256, kind) = match (os, arch) {
        ("linux", "x86_64") => (
            format!("https://github.com/imputnet/helium-linux/releases/download/{v}/helium-{v}-x86_64_linux.tar.xz"),
            "793ccefe1c1890230adcd8da7f7b2dc993ebb3ad60cd175921cdc5778207dccd",
            Archive::TarXz,
        ),
        ("linux", "aarch64") => (
            format!("https://github.com/imputnet/helium-linux/releases/download/{v}/helium-{v}-arm64_linux.tar.xz"),
            "058c62cdef4a96c46b6d7dec2594ce834d79ca4f966a0c61d8bb72736d26b0cb",
            Archive::TarXz,
        ),
        ("macos", "x86_64") => (
            format!("https://github.com/imputnet/helium-macos/releases/download/{v}/helium_{v}_x86_64-macos.dmg"),
            "9503476748341b336fe96be89e02cbc9e3efc18cb3f54d2c47b1bdd2c3c16194",
            Archive::Dmg,
        ),
        ("macos", "aarch64") => (
            format!("https://github.com/imputnet/helium-macos/releases/download/{v}/helium_{v}_arm64-macos.dmg"),
            "a43cbb1cfd4e8a2702a90fcef36ea37159f8ed7e450a0f87723baee701d9f983",
            Archive::Dmg,
        ),
        _ => unreachable!(),
    };
    Ok(Asset { url, sha256, kind })
}
