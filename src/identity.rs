/// Regional profiles. The ORDER MUST MATCH `LOCATIONS` in extension/spoof.js:
/// the launcher passes the chosen index to the extension.
pub struct Region {
    pub code: &'static str,
    pub locale: &'static str,
    pub timezone: &'static str,
    pub accept_languages: &'static str,
}

pub const REGIONS: &[Region] = &[
    Region { code: "us", locale: "en-US", timezone: "America/New_York", accept_languages: "en-US,en" },
    Region { code: "gb", locale: "en-GB", timezone: "Europe/London", accept_languages: "en-GB,en" },
    Region { code: "de", locale: "de-DE", timezone: "Europe/Berlin", accept_languages: "de-DE,de,en" },
    Region { code: "fr", locale: "fr-FR", timezone: "Europe/Paris", accept_languages: "fr-FR,fr,en" },
    Region { code: "jp", locale: "ja-JP", timezone: "Asia/Tokyo", accept_languages: "ja-JP,ja,en" },
    Region { code: "es", locale: "es-ES", timezone: "Europe/Madrid", accept_languages: "es-ES,es,en" },
    Region { code: "it", locale: "it-IT", timezone: "Europe/Rome", accept_languages: "it-IT,it,en" },
    Region { code: "nl", locale: "nl-NL", timezone: "Europe/Amsterdam", accept_languages: "nl-NL,nl,en" },
];

pub fn pick(code: Option<&str>) -> anyhow::Result<usize> {
    match code {
        None | Some("random") => Ok(fastrand::usize(..REGIONS.len())),
        Some(c) => REGIONS
            .iter()
            .position(|r| r.code.eq_ignore_ascii_case(c))
            .ok_or_else(|| {
                let all: Vec<_> = REGIONS.iter().map(|r| r.code).collect();
                anyhow::anyhow!("bilinmeyen bolge '{c}'. Secenekler: random, {}", all.join(", "))
            }),
    }
}

pub fn new_seed() -> u32 {
    fastrand::u32(1..i32::MAX as u32)
}
