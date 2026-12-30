//! Runs exclusively in the temporary hidden application started by verify-webview.mjs.
use marina_desktop_lib::{build_chooser, build_window, check_startup_choice, start};
use std::time::Duration;
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Manager};

pub fn exercise(app: &AppHandle, args: &[String], step: String) -> tauri::Result<()> {
    let url = std::env::var("MARINA_DESKTOP_TEST_SERVER").unwrap();
    assert!(url.starts_with("http://127.0.0.1:"));
    let mode = match step.as_str() {
        "first" => "local",
        "restore" => "remote",
        "ask" | "damaged" | "return" | "second" => "ask",
        _ => panic!("unknown connection test"),
    };
    check_startup_choice(app, &[], mode);
    check_startup_choice(app, &["--local".into()], "local");
    check_startup_choice(app, args, "ask");
    assert!(start(app, args).is_err());
    if step == "restore" {
        let restored = start(app, &[]).unwrap();
        assert!(!restored.local);
        assert_eq!(restored.url.as_str().trim_end_matches('/'), url);
    }
    let menu = app.menu().expect("native application menu");
    assert!(menu
        .items()?
        .iter()
        .filter_map(|item| item.as_submenu())
        .any(|submenu| {
            submenu
                .items()
                .unwrap()
                .iter()
                .any(|entry| entry.id() == "ruddan-open-connection")
        }));
    let switching = step == "return" || step == "second";
    let ready = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(!switching));
    if switching {
        let progress = ready.clone();
        let current = start(app, &["--url".into(), url.clone()]).unwrap();
        let previous = build_window(app, current, None, |builder| {
            builder
                .visible(false)
                .focused(false)
                .incognito(true)
                .on_page_load(|page, event| {
                    if event.event() == PageLoadEvent::Finished {
                        page.eval(include_str!("live.js")).unwrap();
                    }
                })
                .on_document_title_changed(move |page, title| match title.as_str() {
                    "ruddan-check-ready" => {
                        eprintln!("Original view ready with a draft");
                        progress.store(true, std::sync::atomic::Ordering::Release);
                    }
                    "ruddan-check-preserved" => {
                        eprintln!("Original view kept its draft");
                        page.app_handle().exit(0);
                    }
                    "ruddan-check-lost" => page.app_handle().exit(1),
                    _ => {}
                })
        })?;
        assert!(!previous.is_visible()?);
    }
    let script = include_str!("check.js")
        .replace("__STEP__", &serde_json::to_string(&step).unwrap())
        .replace("__URL__", &serde_json::to_string(&url).unwrap());
    let selector_ready = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let loaded = selector_ready.clone();
    let view = build_chooser(app, |builder| {
        builder
            .visible(false)
            .focused(false)
            .incognito(true)
            .on_page_load(move |_, event| {
                if event.event() == PageLoadEvent::Finished {
                    loaded.store(true, std::sync::atomic::Ordering::Release);
                }
            })
            .on_document_title_changed(move |page, title| {
                if let Some(stage) = title.strip_prefix("ruddan-check-") {
                    eprintln!("Connection check {stage}");
                    match stage {
                        "ok" => page.app_handle().exit(0),
                        "failed" => page.app_handle().exit(1),
                        _ => {}
                    }
                }
            })
    })?;
    assert!(!view.is_visible()?);
    let handle = app.clone();
    std::thread::spawn(move || {
        let mut applied = false;
        for _ in 0..300 {
            std::thread::sleep(Duration::from_millis(70));
            if !applied {
                if ready.load(std::sync::atomic::Ordering::Acquire)
                    && selector_ready.load(std::sync::atomic::Ordering::Acquire)
                {
                    view.eval(&script).unwrap();
                    applied = true;
                }
                continue;
            }
            if let Some(opened) = handle.get_webview_window("main") {
                if (!switching && step != "ask") || opened.is_visible().unwrap_or(true) {
                    handle.exit(1);
                    return;
                }
                if handle.get_webview_window("connection").is_none()
                    && opened.url().is_ok_and(|mut actual| {
                        actual.set_fragment(None);
                        actual.as_str().trim_end_matches('/') == url
                    })
                {
                    if switching {
                        let windows = handle.webview_windows();
                        let expected = if step == "return" { 1 } else { 2 };
                        if windows.len() != expected {
                            handle.exit(1);
                            return;
                        }
                        if step == "second" {
                            let other = windows.get("session-0").expect("another environment");
                            if other.is_visible().unwrap_or(true) {
                                handle.exit(1);
                                return;
                            }
                            if !other.url().is_ok_and(|mut current| {
                                current.set_fragment(None);
                                current.as_str() == format!("{url}/index.html")
                            }) {
                                continue;
                            }
                        }
                        opened.eval(include_str!("confirm.js")).unwrap();
                        for _ in 0..100 {
                            std::thread::sleep(Duration::from_millis(100));
                        }
                        handle.exit(2);
                    } else {
                        eprintln!("Connection check opened the selected host");
                        handle.exit(0);
                    }
                    return;
                }
            }
        }
        for (label, view) in handle.webview_windows() {
            eprintln!(
                "Window {label}, path {:?}, title {:?}",
                view.url().map(|url| url.path().to_owned()),
                view.title()
            );
        }
        eprintln!("Connection check timed out");
        handle.exit(2);
    });
    Ok(())
}
