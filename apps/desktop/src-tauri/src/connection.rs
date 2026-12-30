//! The service WebViews never host this page. Only the native menu and startup can open it.
use super::links;
use super::startup::{self, Choice};
use super::{named_window, start_selected, Builder, Startup};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use tauri::menu::{Menu, MenuItem, Submenu};
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Wry};

const LABEL: &str = "connection";
const OPEN: &str = "ruddan-open-connection";

#[derive(Default)]
struct Connections {
    sessions: Mutex<BTreeMap<String, Session>>,
    applying: Mutex<()>,
    serial: AtomicU64,
}

#[derive(Clone, Serialize)]
pub(super) struct Session {
    local: bool,
    url: String,
}

impl Session {
    pub fn from_startup(start: &Startup) -> Self {
        // Retain only the initial server address, never a later page or pairing link.
        let mut base = start.url.clone();
        base.set_fragment(None);
        base.set_query(None);
        Self {
            local: start.local,
            url: base.as_str().trim_end_matches('/').into(),
        }
    }

    pub fn title(&self) -> String {
        if self.local {
            "Ruddan".into()
        } else {
            let host = self
                .url
                .split_once("://")
                .map(|(_, address)| address)
                .and_then(|address| address.split('/').next())
                .unwrap_or_default();
            format!("Ruddan · {host}")
        }
    }

    fn matches(&self, choice: &Choice) -> bool {
        match choice {
            Choice::Local {} => self.local,
            Choice::Remote { url } => !self.local && self.url == *url,
            Choice::Ask {} => false,
        }
    }
}

pub(super) fn register(window: &WebviewWindow, session: Session) {
    if let Some(state) = window.app_handle().try_state::<Connections>() {
        if let Ok(mut open) = state.sessions.lock() {
            open.insert(window.label().into(), session);
        }
    }
}

fn path(app: &AppHandle) -> io::Result<PathBuf> {
    #[cfg(feature = "native-smoke")]
    if let Some(root) = std::env::var_os("MARINA_DESKTOP_TEST_DIR") {
        let root = PathBuf::from(root);
        if root.join("fixture").is_file() {
            return Ok(root.join("config/startup.json"));
        }
    }
    app.path()
        .app_config_dir()
        .map(|dir| dir.join("startup.json"))
        .map_err(|_| io::Error::from(io::ErrorKind::NotFound))
}

fn saved(app: &AppHandle) -> io::Result<Choice> {
    startup::load(&path(app)?)
}

pub(super) fn selected(app: &AppHandle, args: &[String]) -> Result<Choice, String> {
    startup::resolve(args, || saved(app)).map_err(|_| {
        "启动时只选一种方式。请使用 --local、--choose 或 --url 加完整的 HTTP 或 HTTPS 地址。".into()
    })
}

#[cfg(feature = "native-smoke")]
pub fn check_startup_choice(app: &AppHandle, args: &[String], expected: &str) {
    let actual = match selected(app, args).unwrap() {
        Choice::Local {} => "local",
        Choice::Ask {} => "ask",
        Choice::Remote { .. } => "remote",
    };
    assert_eq!(actual, expected);
}

pub(super) fn trusted_document(url: &tauri::Url, path: &str) -> bool {
    matches!(
        (url.scheme(), url.host_str()),
        ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost"))
    ) && url.path() == path
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
}

fn bundled_page(url: &tauri::Url) -> bool {
    trusted_document(url, "/connect.html")
}

fn check_caller(window: &WebviewWindow) -> Result<(), &'static str> {
    if window.label() == LABEL && window.url().is_ok_and(|url| bundled_page(&url)) {
        Ok(())
    } else {
        Err("unavailable")
    }
}

#[derive(Serialize)]
struct Settings {
    preference: Option<Choice>,
    sessions: Vec<Session>,
}

#[tauri::command]
async fn connection_settings(window: WebviewWindow) -> Result<Settings, &'static str> {
    check_caller(&window)?;
    let app = window.app_handle();
    let state = app.state::<Connections>();
    let sessions = state
        .sessions
        .lock()
        .map_err(|_| "unavailable")?
        .values()
        .cloned()
        .collect();
    Ok(Settings {
        preference: saved(app).ok(),
        sessions,
    })
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Next {
    Keep,
    Remember,
    Ask,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    open: bool,
    choice: Choice,
    next: Next,
}

impl Request {
    fn resolve(self) -> Result<(Option<Choice>, Option<Choice>), &'static str> {
        if !self.open && self.next == Next::Keep {
            return Err("no-change");
        }
        if !self.open && self.next == Next::Ask {
            return Ok((None, Some(Choice::Ask {})));
        }
        let choice = self.choice.checked()?;
        if matches!(choice, Choice::Ask {}) {
            return Err("invalid-options");
        }
        let preference = match self.next {
            Next::Keep => None,
            Next::Remember => Some(choice.clone()),
            Next::Ask => Some(Choice::Ask {}),
        };
        Ok((self.open.then_some(choice), preference))
    }
}

fn raise(window: &WebviewWindow) -> tauri::Result<()> {
    #[cfg(feature = "native-smoke")]
    if std::env::var_os("MARINA_DESKTOP_TEST_DIR").is_some() {
        return Ok(());
    }
    window.unminimize()?;
    window.show()?;
    window.set_focus()
}

fn open_environment(app: &AppHandle, choice: Choice) -> Result<(), &'static str> {
    let state = app.state::<Connections>();
    let current = state
        .sessions
        .lock()
        .map_err(|_| "unavailable")?
        .iter()
        .find(|(_, session)| session.matches(&choice))
        .map(|(label, _)| label.clone());
    if let Some(active) = current.and_then(|label| app.get_webview_window(&label)) {
        return raise(&active).map_err(|_| "window-failed");
    }
    let startup = start_selected(app, choice).map_err(|_| "local-failed")?;
    let label = if app.get_webview_window("main").is_none() {
        "main".into()
    } else {
        format!("session-{}", state.serial.fetch_add(1, Ordering::Relaxed))
    };
    named_window(
        app,
        &label,
        startup,
        app.path().download_dir().ok(),
        |builder| {
            #[cfg(feature = "native-smoke")]
            if std::env::var_os("MARINA_DESKTOP_TEST_DIR").is_some() {
                return builder.visible(false).focused(false).incognito(true);
            }
            builder
        },
    )
    .map_err(|_| "window-failed")?;
    Ok(())
}

#[tauri::command]
async fn apply_connection(window: WebviewWindow, request: Request) -> Result<(), &'static str> {
    check_caller(&window)?;
    let (open, preference) = request.resolve()?;
    tauri::async_runtime::spawn_blocking(move || {
        let app = window.app_handle();
        let state = app.state::<Connections>();
        let _guard = state.applying.try_lock().map_err(|_| "busy")?;
        check_caller(&window)?;
        if let Some(choice) = open.as_ref() {
            open_environment(app, choice.clone())?;
        }
        if let Some(choice) = preference {
            path(app)
                .and_then(|file| startup::save(&file, &choice))
                .map_err(|_| {
                    if open.is_some() {
                        "opened-not-saved"
                    } else {
                        "save-failed"
                    }
                })?;
        }
        if open.is_some() {
            let _ = window.close();
        }
        Ok(())
    })
    .await
    .map_err(|_| "unavailable")?
}

pub fn build_chooser<'a>(
    app: &'a AppHandle,
    prepare: impl FnOnce(Builder<'a>) -> Builder<'a>,
) -> tauri::Result<WebviewWindow> {
    let builder = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("connect.html".into()))
        .title("Ruddan · 启动与连接")
        .inner_size(530.0, 596.0)
        .min_inner_size(340.0, 370.0)
        .center()
        .on_navigation(bundled_page)
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_download(|_, _| false);
    prepare(builder).build()
}

pub(super) fn show(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window(LABEL) {
        return raise(&window);
    }
    build_chooser(app, |w| w).map(|_| ())
}

pub fn desktop_builder() -> tauri::Builder<Wry> {
    #[cfg(target_os = "macos")]
    super::alerts::prepare();
    tauri::Builder::default()
        .manage(Connections::default())
        .manage(links::Previews::default())
        .invoke_handler(tauri::generate_handler![
            connection_settings,
            apply_connection,
            links::link_details,
            links::resolve_link
        ])
        .menu(|app| {
            let menu = Menu::default(app)?;
            let item = MenuItem::with_id(
                app,
                OPEN,
                "启动与连接… / Connections…",
                true,
                Some("CmdOrCtrl+Shift+O"),
            )?;
            menu.insert(
                &Submenu::with_items(app, "连接 / Connect", true, &[&item])?,
                1,
            )?;
            Ok(menu)
        })
        .on_menu_event(|app, event| {
            if event.id() == OPEN {
                let app = app.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    if let Err(error) = show(&app) {
                        eprintln!("[ruddan] 无法打开启动设置 {error}");
                    }
                });
            }
        })
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                links::closed(window.app_handle(), window.label());
                let state = window.state::<Connections>();
                if let Ok(mut sessions) = state.sessions.lock() {
                    sessions.remove(window.label());
                };
            }
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_bundled_connection_document_is_allowed() {
        for prefix in [
            "tauri://localhost",
            "http://tauri.localhost",
            "https://tauri.localhost",
        ] {
            assert!(bundled_page(
                &tauri::Url::parse(&format!("{prefix}/connect.html")).unwrap()
            ));
        }
        for other in [
            "tauri://localhost/index.html",
            "tauri://localhost/connect.html?data",
            "tauri://localhost/connect.html#pair",
            "tauri://other/connect.html",
            "http://127.0.0.1:47100/connect.html",
            "https://tauri.localhost:8080/connect.html",
            "https://name@tauri.localhost/connect.html",
            "file:///connect.html",
        ] {
            assert!(!bundled_page(&tauri::Url::parse(other).unwrap()));
        }
    }

    #[test]
    fn launch_and_save_are_separate_explicit_actions() {
        let address = Choice::Remote {
            url: "http://[::1]:47100/".into(),
        };
        let choose = |open, next| {
            Request {
                open,
                choice: address.clone(),
                next,
            }
            .resolve()
        };
        let normalized = address.clone().checked().unwrap();
        assert_eq!(
            choose(true, Next::Keep),
            Ok((Some(normalized.clone()), None))
        );
        assert_eq!(
            choose(true, Next::Ask),
            Ok((Some(normalized.clone()), Some(Choice::Ask {})))
        );
        assert_eq!(choose(false, Next::Remember), Ok((None, Some(normalized))));
        assert_eq!(choose(false, Next::Ask), Ok((None, Some(Choice::Ask {}))));
        assert!(choose(false, Next::Keep).is_err());
        assert!(Request {
            open: true,
            choice: Choice::Ask {},
            next: Next::Remember
        }
        .resolve()
        .is_err());
    }
}
