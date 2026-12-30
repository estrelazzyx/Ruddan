use super::{bundled, web_address};
use tauri::Url;

#[test]
fn exact_web_link_preserves_the_requested_resource() {
    for raw in [
        "https://github.com/example/demo/pull/17?view=diff&part=2#files",
        "http://[::1]:47110/docs?file=%E6%B5%8B%E8%AF%95",
        "http://127.0.0.1:8080/",
        "https://example.org/?time=1&url=https%3A%2F%2Fexample.com",
    ] {
        assert_eq!(web_address(raw).unwrap().as_str(), raw);
    }
    let prefix = "https://example.org/";
    let limit = format!("{prefix}{}", "a".repeat(4096 - prefix.len()));
    assert!(web_address(&limit).is_some());
    assert!(web_address(&format!("{limit}a")).is_none());
}

#[test]
fn other_schemes_credentials_and_ambiguous_input_are_ineligible() {
    for raw in [
        "",
        "docs/settings",
        "/relative",
        "//example.org/start",
        "https://",
        "http://localhost:0/",
        "https://a@example.org/",
        "http://a:b@example.org/",
        "https://:@example.org/",
        "https://example.org/\n",
        " https://example.org/",
        "https://example.org/one two",
        "https://example.org:443/",
        "file:///tmp/demo",
        "about:blank",
        "mailto:test@example.org",
        "data:text/plain,ok",
        "tauri://localhost/link.html",
        "ruddan-link://review/",
    ] {
        assert!(web_address(raw).is_none(), "unexpected web link {raw:?}");
    }
}

#[test]
fn only_the_native_confirmation_document_owns_link_decisions() {
    for origin in [
        "tauri://localhost",
        "https://tauri.localhost",
        "http://tauri.localhost",
    ] {
        assert!(bundled(
            &Url::parse(&format!("{origin}/link.html")).unwrap()
        ));
    }
    for other in [
        "http://127.0.0.1/link.html",
        "https://tauri.localhost:8443/link.html",
        "https://user@tauri.localhost/link.html",
        "tauri://localhost/connect.html",
        "tauri://localhost/link.html#prompt",
        "tauri://localhost/link.html?url=example",
    ] {
        assert!(!bundled(&Url::parse(other).unwrap()));
    }
}
