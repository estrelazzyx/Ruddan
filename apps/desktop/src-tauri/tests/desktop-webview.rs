//! FR-RMT-02、FR-RMT-14、FR-SEC-06。独立进程中的真实隐藏 WebView，仅由 verify-webview.mjs 启动。
mod chooser;
mod links;

use marina_desktop_lib::{build_startup_notice, build_window, start};
use std::{fs, path::PathBuf, time::Duration};
use tauri::{webview::PageLoadEvent, Manager};

fn startup_failure(app: &tauri::AppHandle, args: &[String], expected: &str) -> tauri::Result<()> {
    assert!(start(app, args).is_err());
    assert!(matches!(expected, "remote" | "local"));
    let script = include_str!("startup-notice.js").replace("__MODE__", expected);
    let window = build_startup_notice(app, args, |builder| {
        builder
            .visible(false)
            .focused(false)
            .incognito(true)
            .on_page_load(move |page, event| {
                if event.event() == PageLoadEvent::Finished {
                    if let Err(error) = page.eval(&script) {
                        eprintln!("Unable to check startup notice {error}");
                        page.app_handle().exit(1);
                    }
                }
            })
            .on_document_title_changed(move |page, title| match title.as_str() {
                "marina-notice-ok" => page.app_handle().exit(0),
                "marina-notice-failed" => page.app_handle().exit(1),
                _ => {}
            })
    })?;
    assert!(!window.is_visible()?);
    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(20));
        handle.exit(2);
    });
    Ok(())
}

fn main() {
    let root =
        PathBuf::from(std::env::var_os("MARINA_DESKTOP_TEST_DIR").expect("use verify-webview.mjs"));
    assert!(root.join("fixture").is_file());
    assert_eq!(
        PathBuf::from(std::env::var_os("MARINA_HOME").unwrap()),
        root.join("home")
    );
    let args: Vec<_> = std::env::args().skip(1).collect();
    marina_desktop_lib::desktop_builder()
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Prohibited);
            let handle = app.handle().clone();
            if std::env::var_os("MARINA_DESKTOP_TEST_LINKS").is_some() {
                links::exercise(&handle, &args)?;
                return Ok(());
            }
            if let Ok(step) = std::env::var("MARINA_DESKTOP_TEST_CONNECT") {
                chooser::exercise(&handle, &args, step)?;
                return Ok(());
            }
            if let Ok(mode) = std::env::var("MARINA_DESKTOP_TEST_NOTICE") {
                startup_failure(&handle, &args, &mode)?;
                return Ok(());
            }
            let mut startup = start(&handle, &args).map_err(std::io::Error::other)?;
            assert_eq!(startup.local, args.is_empty());
            assert_eq!(startup.url.host_str(), Some("127.0.0.1"));
            startup.url.set_fragment(Some("/settings"));
            let local = startup.local;
            let downloads = root.join("downloads");
            let report = root.join("preview");
            let report_path = report.clone();
            let window = build_window(&handle, startup, Some(downloads.clone()), |builder| {
                builder
                    .visible(false)
                    .focused(false)
                    .incognito(true)
                    .on_page_load(move |page, payload| {
                        if payload.url().scheme() != "http" {
                            eprintln!("Unexpected navigation to {}", payload.url().scheme());
                            page.app_handle().exit(1);
                            return;
                        }
                        if payload.event() != PageLoadEvent::Finished {
                            return;
                        }
                        eprintln!("Loaded {}", payload.url().path());
                        let script = include_str!("export.js")
                            .replace("__IS_LOCAL__", if local { "true" } else { "false" })
                            .replace(
                                "/*MACOS_ALERTS*/",
                                if cfg!(target_os = "macos") {
                                    include_str!("alerts/check.js")
                                } else {
                                    ""
                                },
                            );
                        if let Err(error) = page.eval(&script) {
                            eprintln!("WebView evaluation failed {error}");
                            page.app_handle().exit(1);
                        }
                    })
                    .on_document_title_changed(move |page, title| {
                        if let Some(preview) = title.strip_prefix("marina-export:") {
                            fs::write(&report_path, preview).unwrap();
                        } else if let Some(stage) = title.strip_prefix("marina-progress:") {
                            eprintln!("Stage {stage}");
                        } else if title == "marina-failed" {
                            page.app_handle().exit(1);
                        }
                    })
            })?;
            assert!(!window.is_visible()?);
            std::thread::spawn(move || {
                for _ in 0..300 {
                    std::thread::sleep(Duration::from_millis(100));
                    if !report.is_file() {
                        continue;
                    }
                    if local {
                        let file = downloads.join("ruddan-telemetry.json");
                        let saved = |path| {
                            fs::read(path)
                                .ok()
                                .and_then(|bytes| {
                                    serde_json::from_slice::<serde_json::Value>(&bytes).ok()
                                })
                                .is_some()
                        };
                        let diagnostics = fs::read_dir(&downloads).unwrap().flatten().any(|item| {
                            let name = item.file_name();
                            let name = name.to_string_lossy();
                            name.starts_with("ruddan-diagnostics-")
                                && name.ends_with(".json")
                                && saved(item.path())
                        });
                        if !diagnostics || !saved(file) {
                            continue;
                        }
                    } else {
                        std::thread::sleep(Duration::from_secs(2));
                    }
                    handle.exit(0);
                    return;
                }
                eprintln!("Timed out, preview received = {}", report.is_file());
                handle.exit(2);
            });
            Ok(())
        })
        .run(marina_desktop_lib::context())
        .expect("desktop-webview test failed");
}
