//! Ruddan 桌面壳（Tauri v2）。
//!
//! FR-RMT-02、FR-RMT-14。启动规则同时在 Rust 原生入口和 TypeScript 环境中验证。
//!
//! 三条规则（与 macOS 那个壳一致，两个壳并存、互不替代）：
//!
//! 1. **不自己管服务端进程。** 服务端归启动器管：没在运行就 `ruddan start`。关掉窗口服务端照常运行（FR-ENV-01）。
//!    一个环境只有一个服务端（DP-1），所以绝不起第二个去抢同一份数据目录。
//! 2. **只信任一个来源。** 窗口只显示启动时那一个来源（本机是回环地址）的页面；别的来源不留在应用里，自定义协议一律拒绝。
//! 3. **`--url <地址>` 是仅远程模式**（FR-RMT-14）：显示一个已经在运行的服务端，不在本机启动任何东西。

#[cfg(target_os = "macos")]
mod alerts;
mod connection;
mod downloads;
mod links;
mod startup;

pub use connection::desktop_builder;
#[cfg(feature = "native-smoke")]
pub use connection::{build_chooser, check_startup_choice};
#[cfg(target_os = "linux")]
mod gtk_exports;

use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use tauri::webview::{DownloadEvent, NewWindowResponse};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

/// 启动器最多等这么久（与启动器自己的上限一致：20 秒）。
const START_TIMEOUT: Duration = Duration::from_secs(25);

/// 这次启动要做什么。与 planStartup 相同。
enum Plan {
    /// 仅远程：显示这个地址。
    Remote { url: String },
    /// 本机：经启动器启动或复用。
    Local { home: PathBuf, launcher: PathBuf },
    /// 这台机器上还没有装 Ruddan：试试应用包里带的那份。
    NotInstalled { home: PathBuf },
}

fn marina_home() -> PathBuf {
    std::env::var_os("MARINA_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
                .map(|home| PathBuf::from(home).join(".marina"))
                .unwrap_or_default()
        })
}

fn engine_name() -> &'static str {
    if cfg!(windows) {
        "marina.exe"
    } else {
        "marina"
    }
}

fn requested_remote(args: &[String]) -> bool {
    args.iter()
        .any(|arg| arg == "--url" || arg.starts_with("--url="))
}

/// Only a resolved local choice can reach the launcher checks.
fn plan(choice: startup::Choice) -> Result<Plan, String> {
    match choice {
        startup::Choice::Remote { url } => return Ok(Plan::Remote { url }),
        startup::Choice::Ask {} => return Err("请先选择一个环境".into()),
        startup::Choice::Local {} => {}
    }
    let home = marina_home();
    if home.as_os_str().is_empty() {
        return Err("找不到当前用户的安装目录，请设置 MARINA_HOME".to_owned());
    }
    let launcher = home.join("bin").join(engine_name());
    if launcher.is_file() {
        Ok(Plan::Local { home, launcher })
    } else {
        Ok(Plan::NotInstalled { home })
    }
}

/// 从启动器的输出里取界面地址。只认回环地址：启动器只监听回环（与 urlFromOutput 相同）。
fn url_from_output(text: &str) -> Option<String> {
    const PREFIX: &str = "http://127.0.0.1:";
    let start = text.find(PREFIX)? + PREFIX.len();
    let digits: String = text[start..]
        .chars()
        .take_while(char::is_ascii_digit)
        .collect();
    let port = digits.parse::<u16>().ok()?;
    (port > 0).then(|| format!("{PREFIX}{port}"))
}

/// 与 classifyNavigation 相同，只有同一个来源的 http(s) 页面留在应用里。
fn navigation_allowed(target: &str, origin: &str) -> bool {
    tauri::Url::parse(target).is_ok_and(|url| {
        matches!(url.scheme(), "http" | "https")
            && url.username().is_empty()
            && url.password().is_none()
            && url.origin().ascii_serialization() == origin
    })
}

/// 等端口上有人应答。启动器把服务端拉起来之后要一小会儿才开始监听。
fn wait_listening(host: &str, port: u16) -> bool {
    let deadline = Instant::now() + START_TIMEOUT;
    while Instant::now() < deadline {
        if TcpStream::connect((host, port)).is_ok() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    false
}

/// 没装的时候：用应用包里带的那份装到用户的安装根目录（规则在 install-bundle.ts，有测试；这里只是调用它）。
fn install_from_bundle(app: &tauri::AppHandle, home: &Path) -> Result<(), String> {
    if cfg!(windows) {
        return Err("未找到 Windows 内嵌程序 marina-engine/marina.exe，请检查安装包。".to_owned());
    }
    let resources = app
        .path()
        .resource_dir()
        .map_err(|error| format!("找不到应用包里的资源目录：{error}"))?;
    let bundled = resources.join("marina-home");
    let node = bundled
        .join("runtime")
        .join("node")
        .join("bin")
        .join("node");
    let script = bundled
        .join("app")
        .join("current")
        .join("apps")
        .join("desktop")
        .join("scripts")
        .join("install-bundle.mjs");
    if !node.is_file() || !script.is_file() {
        return Err(
            "应用包里没有带 Ruddan（resources/marina-home 不完整）。请先用命令行的安装方式装一次"
                .to_owned(),
        );
    }
    let output = Command::new(node)
        .arg(script)
        .arg("--from")
        .arg(&bundled)
        .arg("--home")
        .arg(home)
        .output()
        .map_err(|error| format!("首次安装没有跑起来：{error}"))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(format!(
            "首次安装失败：{}",
            String::from_utf8_lossy(&output.stderr).trim()
        ))
    }
}

/// 本机：经启动器启动（没在运行的话）并取界面地址。启动器只监听回环。
fn local_url(
    app: &tauri::AppHandle,
    home: &Path,
    launcher: Option<&Path>,
) -> Result<String, String> {
    let launcher = match launcher {
        Some(path) => path.to_path_buf(),
        None => {
            let resources = app
                .path()
                .resource_dir()
                .map_err(|error| format!("找不到资源目录 {error}"))?;
            let executable = resources.join("marina-engine").join(engine_name());
            if executable.is_file() {
                // 单文件把私有 Node 与服务展开到独立的版本目录。更新应用包不影响已运行的服务。
                executable
            } else {
                install_from_bundle(app, home)?;
                home.join("bin").join(engine_name())
            }
        }
    };
    let output = Command::new(&launcher)
        .arg("start")
        .env("MARINA_HOME", home)
        .output()
        .map_err(|error| format!("启动器没有跑起来（{}）：{error}", launcher.display()))?;
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    if !output.status.success() {
        return Err(format!("启动器说：{}", text.trim()));
    }
    let url =
        url_from_output(&text).ok_or_else(|| format!("启动器没有给出界面地址：{}", text.trim()))?;
    let port: u16 = url
        .rsplit(':')
        .next()
        .and_then(|value| value.parse().ok())
        .unwrap_or(0);
    if port == 0 {
        return Err(format!("从启动器的输出里取不到端口：{}", text.trim()));
    }
    if !wait_listening("127.0.0.1", port) {
        return Err(format!(
            "服务端没有在 {} 秒内开始监听",
            START_TIMEOUT.as_secs()
        ));
    }
    Ok(url)
}

/// 本机与仅远程走同一份 Web 界面。只在本机启动时提供受限的下载目录。
pub struct Startup {
    pub url: tauri::Url,
    pub local: bool,
}

pub fn start(app: &tauri::AppHandle, args: &[String]) -> Result<Startup, String> {
    start_selected(app, connection::selected(app, args)?)
}

fn start_selected(app: &tauri::AppHandle, choice: startup::Choice) -> Result<Startup, String> {
    let (raw, local) = match plan(choice)? {
        Plan::Remote { url } => (url, false),
        Plan::Local { home, launcher } => (local_url(app, &home, Some(&launcher))?, true),
        Plan::NotInstalled { home } => (local_url(app, &home, None)?, true),
    };
    let url = tauri::Url::parse(&raw).map_err(|_| "界面地址格式无效")?;
    Ok(Startup { url, local })
}

type Builder<'a> = WebviewWindowBuilder<'a, tauri::Wry, tauri::AppHandle>;

/// 正式窗口和隐藏验收都要完成原生下载策略的安装。不给网页文件或进程操作的 IPC 权限。
pub fn build_window<'a>(
    app: &'a tauri::AppHandle,
    startup: Startup,
    download_dir: Option<PathBuf>,
    prepare: impl FnOnce(Builder<'a>) -> Builder<'a>,
) -> tauri::Result<tauri::WebviewWindow> {
    named_window(app, "main", startup, download_dir, prepare)
}

fn named_window<'a>(
    app: &'a tauri::AppHandle,
    label: &str,
    startup: Startup,
    download_dir: Option<PathBuf>,
    prepare: impl FnOnce(Builder<'a>) -> Builder<'a>,
) -> tauri::Result<tauri::WebviewWindow> {
    let origin = startup.url.origin().ascii_serialization();
    let session = connection::Session::from_startup(&startup);
    #[cfg(target_os = "macos")]
    let alerts_port = alerts::local_port(&startup);
    let allowed = origin.clone();
    let downloads = if startup.local {
        download_dir.filter(|dir| dir.is_absolute() && dir.is_dir())
    } else {
        None
    };
    // 只向页面说明保存入口是否可用。权限和文件名仍在下载回调中独立校验。
    let capability = if downloads.is_some() {
        "window.__marinaLocalDownloads = true;"
    } else {
        "window.__marinaLocalDownloads = false;"
    };
    #[cfg(target_os = "linux")]
    let exports = downloads
        .as_ref()
        .map(|_| gtk_exports::Interceptor::default());
    #[cfg(target_os = "linux")]
    let gate = exports.clone();
    let link_requests = links::Listener::new(app, label, &origin);
    let builder = WebviewWindowBuilder::new(app, label, WebviewUrl::External(startup.url))
        .initialization_script(links::click_listener())
        .initialization_script(capability)
        .title(session.title())
        .inner_size(1280.0, 820.0)
        .min_inner_size(380.0, 560.0)
        .on_navigation(move |target| {
            if link_requests.intercept(target) {
                return false;
            }
            #[cfg(target_os = "linux")]
            if gate
                .as_ref()
                .is_some_and(|gate| gate.allows(target, &allowed))
            {
                return true;
            }
            navigation_allowed(target.as_str(), &allowed)
        })
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_download(move |page, event| match event {
            DownloadEvent::Requested { url, destination } => {
                let (Some(dir), Ok(active)) = (downloads.as_deref(), page.url()) else {
                    return false;
                };
                let Some(path) = downloads::destination(&active, &origin, &url, dir, destination)
                else {
                    return false;
                };
                *destination = path;
                true
            }
            DownloadEvent::Finished { success, .. } => {
                if !success {
                    eprintln!("[ruddan] 导出文件未保存");
                }
                true
            }
            _ => false,
        });
    let window = prepare(builder).build()?;
    #[cfg(target_os = "linux")]
    if let Some(exports) = exports {
        exports.attach(&window)?;
    }
    #[cfg(target_os = "macos")]
    if let Some(port) = alerts_port {
        alerts::attach(&window, port);
    }
    connection::register(&window, session);
    Ok(window)
}

/// 只在内置页面选择对应的操作说明，不向 WebView 传入地址、路径或启动器的日志。
pub fn build_startup_notice<'a>(
    app: &'a tauri::AppHandle,
    args: &[String],
    prepare: impl FnOnce(Builder<'a>) -> Builder<'a>,
) -> tauri::Result<tauri::WebviewWindow> {
    let page = if requested_remote(args)
        || args
            .iter()
            .any(|flag| flag.starts_with("--choose=") || flag.starts_with("--local="))
    {
        "index.html#remote"
    } else {
        "index.html"
    };
    let builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App(page.into()))
        .title("Ruddan")
        .inner_size(600.0, 386.0)
        .min_inner_size(320.0, 300.0);
    prepare(builder).build()
}

fn display(app: &tauri::AppHandle, args: &[String], result: Result<Startup, String>) {
    let primary = result.and_then(|startup| {
        let dir = app.path().download_dir().ok();
        build_window(app, startup, dir, |builder| builder).map_err(|error| error.to_string())
    });
    if let Err(error) = primary {
        eprintln!("[ruddan] {error}");
        if let Err(fallback) = build_startup_notice(app, args, |builder| builder) {
            eprintln!("[ruddan] 无法显示启动说明 {fallback}");
            app.exit(1);
        }
    }
}

/// 正式应用和独立的窗口验收使用相同的配置与页面资源。
pub fn context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    desktop_builder()
        .setup(|app| {
            let args: Vec<String> = std::env::args().skip(1).collect();
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let selection = connection::selected(&handle, &args);
                if matches!(selection, Ok(startup::Choice::Ask {})) {
                    if let Err(error) = connection::show(&handle) {
                        eprintln!("[ruddan] 无法打开连接窗口 {error}");
                        handle.exit(1);
                    }
                    return;
                }
                let result = selection.and_then(|choice| start_selected(&handle, choice));
                let ui = handle.clone();
                if let Err(error) = handle.run_on_main_thread(move || display(&ui, &args, result)) {
                    eprintln!("[ruddan] 主窗口调度失败 {error}");
                    handle.exit(1);
                }
            });
            Ok(())
        })
        .run(context())
        .expect("Ruddan 桌面壳没有启动起来");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_url_preserves_authority_and_path() {
        for (input, expected) in [
            (
                "https://marina.example.org/app/",
                "https://marina.example.org/app",
            ),
            ("https://EXAMPLE.org:443/", "https://example.org"),
            ("http://127.0.0.1:47823/", "http://127.0.0.1:47823"),
            ("http://[::1]:47823/a/", "http://[::1]:47823/a"),
        ] {
            for args in [
                vec!["--url".into(), input.into()],
                vec![format!("--url={input}")],
            ] {
                let choice = startup::resolve(&args, || unreachable!()).unwrap();
                match plan(choice).unwrap() {
                    Plan::Remote { url } => assert_eq!(url, expected),
                    _ => panic!("remote must not use a local launcher"),
                }
            }
        }
    }

    #[test]
    fn missing_remote_address_never_starts_local() {
        assert!(startup::resolve(&["--url".into()], || unreachable!()).is_err());
        for raw in [
            "",
            "https://",
            "ftp://example.org",
            "bad url",
            "https://u:p@example.org",
            "https://example.org/a?x",
            "https://example.org/#b",
        ] {
            assert!(startup::resolve(&[format!("--url={raw}")], || unreachable!()).is_err());
        }
    }

    #[test]
    fn local_launcher_rejects_invalid_ports() {
        assert_eq!(
            url_from_output("服务端已在运行：http://127.0.0.1:6002（进程 7）").as_deref(),
            Some("http://127.0.0.1:6002")
        );
        for input in ["http://127.0.0.1:0", "http://127.0.0.1:65536", "服务未启动"] {
            assert_eq!(url_from_output(input), None);
        }
    }

    #[test]
    fn navigation_stays_on_the_chosen_origin() {
        let origin = "https://app.example.org";
        for suffix in ["", "/work#/inbox", "?a=1", "#/settings"] {
            assert!(navigation_allowed(&format!("{origin}{suffix}"), origin));
        }
        for other in [
            "https://example.org/",
            "https://app.example.org:9999",
            "about:blank",
            "file:///tmp/test",
            "blob:https://app.example.org/file",
        ] {
            assert!(!navigation_allowed(other, origin));
        }
    }
}
