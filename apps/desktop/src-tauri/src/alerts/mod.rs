use super::Startup;
use std::ffi::c_void;

unsafe extern "C" {
    fn ruddan_prepare_alerts();
    fn ruddan_attach_alerts(view: *mut c_void, port: u16);
}

pub(super) fn prepare() {
    // Called from main, before applicationDidFinishLaunching. No permission prompt.
    unsafe { ruddan_prepare_alerts() }
}

pub(super) fn local_port(start: &Startup) -> Option<u16> {
    let url = &start.url;
    (start.local
        && url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.username().is_empty()
        && url.password().is_none()
        && matches!(url.path(), "/" | "/index.html"))
    .then(|| url.port_or_known_default())
    .flatten()
    .filter(|p| *p != 0)
}

pub(super) fn attach(window: &tauri::WebviewWindow, port: u16) {
    // with_webview executes on the UI thread. Swift borrows the WKWebView and
    // keeps only a weak reference, so closing it still releases the renderer.
    if window
        .with_webview(move |webview| unsafe { ruddan_attach_alerts(webview.inner(), port) })
        .is_err()
    {
        eprintln!("[ruddan] 无法连接系统通知，仍可到通知记录查看");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_embedded_service_gets_the_notification_port() {
        let port = |url: &str, local| {
            local_port(&Startup {
                url: url.parse().unwrap(),
                local,
            })
        };
        assert_eq!(port("http://127.0.0.1:8172/#/settings", true), Some(8172));
        assert_eq!(port("http://127.0.0.1:8172/", false), None);
        for url in [
            "https://example.org/",
            "http://127.0.0.1:0/",
            "http://user@127.0.0.1:8172/",
            "http://127.0.0.1:8172/preview",
        ] {
            assert_eq!(port(url, true), None);
        }
    }
}
