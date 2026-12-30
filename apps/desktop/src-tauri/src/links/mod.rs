//! Only a separate bundled window can send an already selected URL to the OS.
//! The service page has no Tauri permissions and cannot supply a new URL on confirmation.
mod platform;
#[cfg(test)]
mod tests;

use super::{connection::trusted_document, navigation_allowed};
use serde::Serialize;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Mutex,
};
use tauri::{
    webview::NewWindowResponse, AppHandle, Manager, Url, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

pub(super) fn click_listener() -> String {
    let script = include_str!("anchor.js");
    #[cfg(feature = "native-smoke")]
    if std::env::var_os("MARINA_DESKTOP_TEST_LINKS").is_some() {
        // A hidden WKWebView cannot receive a physical pointer. The normal
        // isTrusted check runs separately in the offline browser test.
        return script.replace("!event.isTrusted", "false");
    }
    script.to_string()
}

fn web_address(raw: &str) -> Option<Url> {
    if raw.len() > 4096 || raw.chars().any(|c| c.is_control()) {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    if matches!(url.scheme(), "http" | "https")
        && url.has_host()
        && url.port() != Some(0)
        && url.username().is_empty()
        && url.password().is_none()
        && url.as_str() == raw
    {
        Some(url)
    } else {
        None
    }
}

#[derive(Default)]
pub(super) struct Previews {
    current: Mutex<Option<Pending>>,
    next: AtomicU64,
}

#[derive(Clone)]
struct Pending {
    label: String,
    source: String,
    origin: String,
    url: Url,
}

pub(super) struct Listener {
    app: AppHandle,
    source: String,
    origin: String,
}

fn matches_source(app: &AppHandle, label: &str, origin: &str) -> bool {
    app.get_webview_window(label)
        .and_then(|window| window.url().ok())
        .is_some_and(|current| navigation_allowed(current.as_str(), origin))
}

impl Listener {
    pub(super) fn new(app: &AppHandle, source: &str, origin: &str) -> Self {
        Self {
            app: app.clone(),
            source: source.into(),
            origin: origin.into(),
        }
    }

    pub(super) fn intercept(&self, target: &Url) -> bool {
        if target.as_str() != "ruddan-link://review/" {
            return false;
        }
        let (app, source, origin) = (self.app.clone(), self.source.clone(), self.origin.clone());
        // WebView2 must return from the navigation callback before evaluating
        // the previous document or constructing a second window.
        tauri::async_runtime::spawn_blocking(move || {
            let Some(view) = app.get_webview_window(&source) else {
                return;
            };
            if !matches_source(&app, &source, &origin) {
                return;
            }
            let _ = view.eval_with_callback("window.__ruddanTakeLink?.() ?? null", move |result| {
                let Some(url) = serde_json::from_str::<String>(&result)
                    .ok()
                    .and_then(|s| web_address(&s))
                else {
                    return;
                };
                let (app, source, origin) = (app.clone(), source.clone(), origin.clone());
                tauri::async_runtime::spawn_blocking(move || {
                    preview(&app, source, origin, url);
                });
            });
        });
        true
    }
}

fn bundled(url: &Url) -> bool {
    trusted_document(url, "/link.html")
}

fn preview(app: &AppHandle, source: String, origin: String, url: Url) {
    let Some(state) = app.try_state::<Previews>() else {
        return;
    };
    if !matches_source(app, &source, &origin) {
        return;
    }
    let label = format!(
        "link-preview-{}",
        state.next.fetch_add(1, Ordering::Relaxed)
    );
    {
        let Ok(mut pending) = state.current.lock() else {
            return;
        };
        if let Some(existing) = pending.as_ref() {
            let active = existing.label.clone();
            drop(pending);
            #[cfg(feature = "native-smoke")]
            if std::env::var_os("MARINA_DESKTOP_TEST_DIR").is_some() {
                return;
            }
            if let Some(view) = app.get_webview_window(&active) {
                let _ = view.unminimize();
                let _ = view.set_focus();
            }
            return;
        }
        *pending = Some(Pending {
            source,
            origin,
            url,
            label: label.clone(),
        });
    }
    let builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("link.html".into()))
        .title("Ruddan · 打开网页 / Open link")
        .inner_size(496.0, 347.0)
        .min_inner_size(330.0, 320.0)
        .center()
        .on_navigation(bundled)
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_download(|_, _| false);
    #[cfg(feature = "native-smoke")]
    let builder = if std::env::var_os("MARINA_DESKTOP_TEST_DIR").is_some() {
        builder.visible(false).focused(false).incognito(true)
    } else {
        builder
    };
    if builder.build().is_err() {
        closed(app, &label);
        eprintln!("[ruddan] 无法显示链接确认窗口");
    }
}

pub(super) fn closed(app: &AppHandle, label: &str) {
    let state = app.state::<Previews>();
    let removed =
        state.current.lock().ok().and_then(|mut active| {
            active.take_if(|link| link.source == label || link.label == label)
        });
    if let Some(link) = removed.filter(|link| link.source == label) {
        let app = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            if let Some(view) = app.get_webview_window(&link.label) {
                let _ = view.close();
            }
        });
    }
}

#[derive(Serialize)]
pub(crate) struct Details {
    origin: String,
    address: String,
}

fn check(view: &WebviewWindow) -> Result<(), &'static str> {
    if view.label().starts_with("link-preview-") && view.url().is_ok_and(|url| bundled(&url)) {
        Ok(())
    } else {
        Err("unavailable")
    }
}

#[tauri::command]
pub(crate) async fn link_details(window: WebviewWindow) -> Result<Details, &'static str> {
    check(&window)?;
    let state = window.state::<Previews>();
    let pending = state.current.lock().map_err(|_| "unavailable")?;
    let link = pending
        .as_ref()
        .filter(|link| link.label == window.label())
        .ok_or("expired")?;
    Ok(Details {
        origin: link.origin.clone(),
        address: link.url.to_string(),
    })
}

#[tauri::command]
pub(crate) async fn resolve_link(window: WebviewWindow, open: bool) -> Result<(), &'static str> {
    check(&window)?;
    let state = window.state::<Previews>();
    let link = state
        .current
        .lock()
        .map_err(|_| "unavailable")?
        .take_if(|link| link.label == window.label());
    if !open {
        let _ = window.close();
        return Ok(());
    }
    let link = link.ok_or("expired")?;
    let app = window.app_handle().clone();
    if !matches_source(&app, &link.source, &link.origin) {
        return Err("expired");
    }
    let (tx, rx) = std::sync::mpsc::channel();
    window
        .run_on_main_thread(move || {
            let _ = tx.send(platform::open(&link.url));
        })
        .map_err(|_| "open-failed")?;
    match tauri::async_runtime::spawn_blocking(move || rx.recv()).await {
        Ok(Ok(true)) => {
            let _ = window.close();
            Ok(())
        }
        _ => Err("open-failed"),
    }
}
