//! FR-SEC-06、FR-OPS-04。本机页面的两类 JSON 导出只写到系统下载目录，不把路径选择权交给页面。
use std::path::{Path, PathBuf};
use tauri::Url;

fn export_name(name: &str) -> Option<&str> {
    let stem = name.strip_suffix(".json")?;
    // WebKit 可能已为同名文件补上 "(1)"。稍后按实际目标目录再判断重名。
    let plain = match stem.rsplit_once(" (") {
        Some((base, rest)) if rest.strip_suffix(')')?.parse::<u32>().is_ok() => base,
        _ => stem,
    };
    if matches!(plain, "ruddan-telemetry" | "marina-telemetry") {
        return Some(plain);
    }
    let date = plain
        .strip_prefix("ruddan-diagnostics-")
        .or_else(|| plain.strip_prefix("marina-diagnostics-"))?;
    (date.len() == 10
        && date.bytes().enumerate().all(|(i, b)| {
            if i == 4 || i == 7 {
                b == b'-'
            } else {
                b.is_ascii_digit()
            }
        }))
    .then_some(plain)
}

pub(super) fn destination(
    active: &Url,
    origin: &str,
    source: &Url,
    folder: &Path,
    suggested: &Path,
) -> Option<PathBuf> {
    if !super::navigation_allowed(active.as_str(), origin)
        || source.scheme() != "blob"
        || source.origin().ascii_serialization() != origin
        || !folder.is_absolute()
        || !folder.is_dir()
    {
        return None;
    }
    let base = export_name(suggested.file_name()?.to_str()?)?;
    for n in 0..1000 {
        let filename = if n == 0 {
            format!("{base}.json")
        } else {
            format!("{base} ({n}).json")
        };
        let candidate = folder.join(filename);
        if candidate
            .symlink_metadata()
            .is_err_and(|err| err.kind() == std::io::ErrorKind::NotFound)
        {
            return Some(candidate);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_existing_exports_and_accepts_only_local_json() {
        let folder = std::env::temp_dir().join(format!("marina-download-{}", std::process::id()));
        std::fs::create_dir(&folder).unwrap();
        let active = Url::parse("http://127.0.0.1:47100/#/settings").unwrap();
        let origin = active.origin().ascii_serialization();
        let blob = Url::parse(&format!("blob:{origin}/fixture")).unwrap();
        let choose = |name: &str| destination(&active, &origin, &blob, &folder, Path::new(name));
        let first = folder.join("marina-telemetry.json");
        assert_eq!(choose("marina-telemetry.json"), Some(first.clone()));
        std::fs::write(&first, "original").unwrap();
        assert_eq!(
            choose("marina-telemetry (1).json"),
            Some(folder.join("marina-telemetry (1).json"))
        );
        assert!(choose("marina-diagnostics-2026-12-29.json").is_some());
        assert_eq!(
            choose("ruddan-telemetry.json"),
            Some(folder.join("ruddan-telemetry.json"))
        );
        assert!(choose("ruddan-diagnostics-2026-12-29.json").is_some());
        assert!(choose("ruddan-telemetry.html").is_none());
        assert!(choose("ruddan-diagnostics-2026-12-29.txt").is_none());
        assert!(choose("unknown.json").is_none());
        assert!(choose("marina-telemetry.html").is_none());
        let other = Url::parse("https://other.example.org/").unwrap();
        for (page, source) in [
            (&other, &blob),
            (&active, &active),
            (
                &active,
                &Url::parse("blob:https://other.example.org/test").unwrap(),
            ),
        ] {
            assert!(destination(page, &origin, source, &folder, &first).is_none());
        }
        assert_eq!(std::fs::read_to_string(&first).unwrap(), "original");
        std::fs::remove_dir_all(folder).unwrap();
    }
}
