//! A real service page and a bundled confirmation page, with only the OS handoff recorded.
use marina_desktop_lib::{build_chooser, build_window, start};
use std::{
    fs,
    path::PathBuf,
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
use tauri::{webview::PageLoadEvent, AppHandle, Manager, WebviewWindow};

type Check<T = ()> = Result<T, &'static str>;

fn wait<T>(stage: &'static str, mut f: impl FnMut() -> Option<T>) -> Check<T> {
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(9) {
        if let Some(value) = f() {
            return Ok(value);
        }
        thread::sleep(Duration::from_millis(80));
    }
    Err(stage)
}

fn matches(page: &WebviewWindow, expression: &str) -> bool {
    let (tx, rx) = mpsc::channel();
    let code = format!("Boolean({expression})");
    page.eval_with_callback(code, move |value| {
        let _ = tx.send(value);
    })
    .is_ok()
        && rx
            .recv_timeout(Duration::from_secs(2))
            .is_ok_and(|v| v == "true")
}

fn prompt(app: &AppHandle, origin: &str, target: &str) -> Check<WebviewWindow> {
    let view = wait("missing preview", || {
        app.webview_windows()
            .into_iter()
            .find_map(|(key, view)| key.starts_with("link-preview-").then_some(view))
    })?;
    if view.is_visible().map_err(|_| "no window")? {
        return Err("fixture should be hidden");
    }
    let host = tauri::Url::parse(target)
        .unwrap()
        .origin()
        .ascii_serialization();
    let expr = format!(
        "document.getElementById('source')?.textContent === {origin:?} &&
         document.getElementById('address')?.value === {target:?} &&
         document.getElementById('host')?.textContent === {host:?} &&
         document.getElementById('copy')?.disabled === false &&
         document.getElementById('open')?.disabled === false"
    );
    wait("wrong or unready preview", || {
        matches(&view, &expr).then_some(())
    })?;
    Ok(view)
}

fn dismissed(app: &AppHandle, view: &WebviewWindow) -> Check {
    wait("preview still open", || {
        app.get_webview_window(view.label()).is_none().then_some(())
    })
}

fn verify(app: &AppHandle, source: &WebviewWindow, origin: &str) -> Check {
    let record =
        PathBuf::from(std::env::var_os("MARINA_DESKTOP_TEST_DIR").unwrap()).join("browser-events");
    let first = "http://127.0.0.1:9/repo/pull/17?view=diff&part=2#files";
    let view = prompt(app, origin, first)?;
    // A second click must not change the destination under the confirmation button.
    let next = "(() => { const a = document.getElementById('review-issue');
        a.href = '/docs/setup?section=git#pr'; a.click(); })()";
    source.eval(next).map_err(|_| "second request")?;
    wait("second signal not consumed", || {
        matches(source, "window.__ruddanTakeLink() === null").then_some(())
    })?;
    if prompt(app, origin, first)?.label() != view.label() || app.webview_windows().len() != 2 {
        return Err("preview changed");
    }
    view.eval("window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))")
        .map_err(|_| "cancel")?;
    dismissed(app, &view)?;
    if record.exists() {
        return Err("cancelled address was launched");
    }
    eprintln!("Service scope, original destination and cancellation verified");
    let target = format!("{origin}/docs/setup?section=git#pr");
    source.eval(next).map_err(|_| "same-origin request")?;
    let confirm = prompt(app, origin, &target)?;
    confirm
        .eval("document.getElementById('open').click(); document.getElementById('open').click()")
        .map_err(|_| "confirm")?;
    dismissed(app, &confirm)?;
    if fs::read_to_string(&record).map_err(|_| "no handoff")? != format!("{target}\n") {
        return Err("incorrect or duplicate handoff");
    }
    if !matches(
        source,
        "document.getElementById('link-draft')?.value === 'keep the parent draft'",
    ) {
        return Err("draft missing");
    }
    eprintln!("One confirmed handoff and original draft verified");
    source.eval(next).map_err(|_| "repeat request")?;
    let close = prompt(app, origin, &target)?;
    close.close().map_err(|_| "native dismissal")?;
    dismissed(app, &close)?;
    // Keep a separate window alive so closing the last service cannot mask a stale dialog.
    let keeper = build_chooser(app, |w| w.visible(false).focused(false).incognito(true))
        .map_err(|_| "keepalive")?;
    source.eval(next).map_err(|_| "last request")?;
    let last = prompt(app, origin, &target)?;
    source.close().map_err(|_| "close service")?;
    dismissed(app, source)?;
    dismissed(app, &last)?;
    if app.get_webview_window(keeper.label()).is_none()
        || fs::read_to_string(record).map_err(|_| "handoff log lost")? != format!("{target}\n")
    {
        return Err("handoff after window dismissal");
    }
    eprintln!("Closing the preview or the originating window cancelled pending launches");
    Ok(())
}

pub fn exercise(app: &AppHandle, args: &[String]) -> tauri::Result<()> {
    let startup = start(app, args).unwrap();
    assert_eq!(startup.url.host_str(), Some("127.0.0.1"));
    let origin = startup.url.origin().ascii_serialization();
    let source = build_window(app, startup, None, |builder| {
        builder
            .visible(false)
            .focused(false)
            .incognito(true)
            .on_page_load(|page, event| {
                if event.event() == PageLoadEvent::Finished {
                    page.eval(include_str!("source.js")).unwrap();
                }
            })
            .on_document_title_changed(move |page, title| {
                if title == "ruddan-link-test-failed" {
                    page.app_handle().exit(1);
                }
            })
    })?;
    assert!(!source.is_visible()?);
    let handle = app.clone();
    thread::spawn(move || match verify(&handle, &source, &origin) {
        Ok(()) => handle.exit(0),
        Err(stage) => {
            eprintln!("Desktop link check failed at {stage}");
            handle.exit(1);
        }
    });
    Ok(())
}
