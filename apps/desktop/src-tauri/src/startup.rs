//! Resolve an explicit launch before looking at preferences or any local installation.
//! This file belongs to the desktop client. It never lives in the service data directory.
use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

const MAX_ADDRESS: usize = 4096;
const MAX_SETTINGS: u64 = 8192;
const INVALID_URL: &str = "invalid-address";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "lowercase", deny_unknown_fields)]
pub(crate) enum Choice {
    Local {},
    Remote { url: String },
    Ask {},
}

impl Choice {
    pub fn checked(self) -> Result<Self, &'static str> {
        match self {
            Self::Remote { url } => Ok(Self::Remote {
                url: address(&url)?,
            }),
            other => Ok(other),
        }
    }
}

/// Called for CLI arguments, the built-in chooser and previously saved addresses alike.
fn address(raw: &str) -> Result<String, &'static str> {
    let (scheme, rest) = raw.split_once("://").ok_or(INVALID_URL)?;
    let authority = rest.split('/').next().unwrap_or_default();
    if !matches!(scheme.to_ascii_lowercase().as_str(), "http" | "https")
        || authority.is_empty()
        || authority.contains('@')
        || raw.len() > MAX_ADDRESS
        || raw.contains(['\\', '?', '#'])
        || raw.chars().any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return Err(INVALID_URL);
    }
    let url = tauri::Url::parse(raw).map_err(|_| INVALID_URL)?;
    let normalized = url.as_str().trim_end_matches('/');
    if !url.has_host()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port() == Some(0)
        || normalized.len() > MAX_ADDRESS
    {
        return Err(INVALID_URL);
    }
    Ok(normalized.to_owned())
}

pub(crate) fn resolve(
    args: &[String],
    read: impl FnOnce() -> io::Result<Choice>,
) -> Result<Choice, &'static str> {
    let mut selection = None;
    for (index, token) in args.iter().enumerate() {
        let next = match token.as_str() {
            "--local" => Choice::Local {},
            "--choose" => Choice::Ask {},
            "--url" => Choice::Remote {
                url: args.get(index + 1).ok_or(INVALID_URL)?.clone(),
            },
            _ if token.starts_with("--url=") => Choice::Remote {
                url: token[6..].to_owned(),
            },
            _ if token.starts_with("--local=") || token.starts_with("--choose=") => {
                return Err("invalid-options")
            }
            _ => continue,
        };
        if selection.replace(next).is_some() {
            return Err("invalid-options");
        }
    }
    match selection {
        Some(value) => value.checked(),
        // A broken setting may have been remote-only. Never silently launch a local service.
        None => Ok(read().unwrap_or(Choice::Ask {})),
    }
}

fn invalid() -> io::Error {
    io::Error::from(io::ErrorKind::InvalidData)
}

pub(crate) fn load(path: &Path) -> io::Result<Choice> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Choice::Local {}),
        Err(e) => return Err(e),
        Ok(meta) if !meta.is_file() || meta.len() > MAX_SETTINGS => return Err(invalid()),
        Ok(_) => {}
    }
    let mut raw = Vec::new();
    File::open(path)?
        .take(MAX_SETTINGS + 1)
        .read_to_end(&mut raw)?;
    if raw.len() as u64 > MAX_SETTINGS {
        return Err(invalid());
    }
    let choice: Choice = serde_json::from_slice(&raw).map_err(|_| invalid())?;
    choice.checked().map_err(|_| invalid())
}

pub(crate) fn save(path: &Path, value: &Choice) -> io::Result<()> {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let checked = value.clone().checked().map_err(|_| invalid())?;
    let bytes = serde_json::to_vec(&checked).map_err(|_| invalid())?;
    let dir = path.parent().ok_or_else(invalid)?;
    fs::create_dir_all(dir)?;
    let tmp = dir.join(format!(
        ".startup.{}.{}.tmp",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut temp = options.open(&tmp)?;
    let result = (|| {
        temp.write_all(&bytes)?;
        temp.sync_all()?;
        drop(temp);
        fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn explicit(args: &[&str]) -> Result<Choice, &'static str> {
        resolve(
            &args.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
            || panic!("explicit launch must ignore the saved choice"),
        )
    }

    #[test]
    fn overrides_do_not_read_or_mutate_startup_settings() {
        assert_eq!(explicit(&["--local"]), Ok(Choice::Local {}));
        assert_eq!(explicit(&["-psn_0_989", "--choose"]), Ok(Choice::Ask {}));
        assert_eq!(
            explicit(&["--url", "https://HOST.test:443/app/"]),
            Ok(Choice::Remote {
                url: "https://host.test/app".into()
            })
        );
        for flags in [
            vec!["--url", "https://host", "--local"],
            vec!["--url=http://host", "--choose"],
            vec!["--url", "--local"],
            vec!["--url=http://host", "--url=http://host"],
            vec!["--choose", "--local"],
            vec!["--local=true"],
            vec!["--choose=local"],
        ] {
            assert!(explicit(&flags).is_err());
        }
    }

    #[test]
    fn addresses_are_normalized_and_bounded() {
        for bad in [
            "https:///host",
            "http://@host",
            "https://host:0",
            "http://host\\path",
            "http:// host",
            "http://host/path\n",
            "https://host/app?secret",
            "http://[::1]/#",
            "https://user@host",
            "https://host/\u{07}",
            "file:///temp",
            "http://host\t",
        ] {
            assert_eq!(address(bad), Err(INVALID_URL), "input: {bad:?}");
        }
        assert!(address(&format!("https://host/{}", "a".repeat(MAX_ADDRESS))).is_err());
        assert!(address(&format!("https://host/{}", "一".repeat(1000))).is_err());
        assert_eq!(
            address("http://[::1]:47110/app///").unwrap(),
            "http://[::1]:47110/app"
        );
    }

    #[test]
    fn saved_choices_are_atomic_and_forget_the_previous_address() {
        let dir = std::env::temp_dir().join(format!("ruddan-connection-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("settings/startup.json");
        let on_restart = || resolve(&[], || load(&path)).unwrap();
        assert_eq!(on_restart(), Choice::Local {});
        assert!(!path.parent().unwrap().exists());
        let remote = Choice::Remote {
            url: "https://office.test/app".into(),
        };
        save(&path, &remote).unwrap();
        assert_eq!(on_restart(), remote);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        assert!(save(
            &path,
            &Choice::Remote {
                url: "https://u:test@office.test".into()
            }
        )
        .is_err());
        assert_eq!(on_restart(), remote);
        save(&path, &Choice::Ask {}).unwrap();
        assert_eq!(on_restart(), Choice::Ask {});
        assert_eq!(fs::read_to_string(&path).unwrap(), r#"{"mode":"ask"}"#);
        save(&path, &Choice::Local {}).unwrap();
        assert_eq!(on_restart(), Choice::Local {});
        assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
        for bad in [
            "{".to_string(),
            " ".repeat(8193),
            r#"{"mode":"remote","url":"bad"}"#.into(),
            r#"{"mode":"local","url":"https://other.test"}"#.into(),
        ] {
            fs::write(&path, bad).unwrap();
            assert!(load(&path).is_err());
            assert_eq!(on_restart(), Choice::Ask {});
        }
        fs::remove_dir_all(dir).unwrap();
    }
}
