//! Open a validated web URL using the platform URI handler, without a command interpreter.
use tauri::Url;

pub(super) fn open(url: &Url) -> bool {
    #[cfg(feature = "native-smoke")]
    if let Some(home) = std::env::var_os("MARINA_DESKTOP_TEST_DIR") {
        let dir = std::path::PathBuf::from(home);
        if !dir.join("fixture").is_file() || url.host_str() != Some("127.0.0.1") {
            return false;
        }
        use std::io::Write;
        return std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join("browser-events"))
            .is_ok_and(|mut log| writeln!(log, "{}", url.as_str()).is_ok());
    }
    launch(url.as_str())
}

#[cfg(target_os = "macos")]
fn launch(value: &str) -> bool {
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::{NSString, NSURL};
    NSURL::URLWithString(&NSString::from_str(value))
        .is_some_and(|url| NSWorkspace::sharedWorkspace().openURL(&url))
}

#[cfg(target_os = "linux")]
fn launch(value: &str) -> bool {
    use webkit2gtk::gio;
    gio::AppInfo::launch_default_for_uri(value, None::<&gio::AppLaunchContext>).is_ok()
}

#[cfg(windows)]
fn launch(value: &str) -> bool {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};
    let uri: Vec<u16> = value.encode_utf16().chain(Some(0)).collect();
    // SAFETY: ShellExecuteW gets only the normalized HTTP(S) URI, kept alive and
    // NUL-terminated for this call. No executable, arguments or directory are supplied.
    let result = unsafe {
        ShellExecuteW(
            null_mut(),
            windows_sys::w!("open"),
            uri.as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        )
    };
    result as isize > 32
}
