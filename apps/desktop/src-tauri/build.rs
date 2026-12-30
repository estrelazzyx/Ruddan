use std::{env, path::PathBuf, process::Command};

fn sdk_path(args: &[&str]) -> PathBuf {
    let output = Command::new("xcrun")
        .args(["--sdk", "macosx"])
        .args(args)
        .output()
        .expect("macOS 构建需要 Xcode 命令行工具");
    assert!(
        output.status.success(),
        "无法读取 macOS SDK 和 Swift 编译器"
    );
    PathBuf::from(String::from_utf8(output.stdout).unwrap().trim())
}

fn mac_alerts() {
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let sdk = sdk_path(&["--show-sdk-path"]);
    let compiler = sdk_path(&["--find", "swiftc"]);
    let arch = match env::var("CARGO_CFG_TARGET_ARCH").unwrap().as_str() {
        "aarch64" => "arm64",
        "x86_64" => "x86_64",
        _ => panic!("未知的 Mac 架构"),
    };
    let mut sources = vec![
        "../../desktop-macos/Sources/DesktopNotice.swift",
        "../../desktop-macos/Sources/Notifier.swift",
        "src/alerts/LocalAlerts.swift",
    ];
    let mut build = Command::new(&compiler);
    if env::var_os("CARGO_FEATURE_NATIVE_SMOKE").is_some() {
        sources.push("tests/alerts/RecordingDelivery.swift");
        build.args(["-D", "RUDDAN_NATIVE_SMOKE"]);
    }
    for file in &sources {
        println!("cargo:rerun-if-changed={file}");
    }
    let status = build
        .args(["-parse-as-library", "-static", "-emit-library", "-Osize"])
        .args([
            "-swift-version",
            "5",
            "-module-name",
            "RuddanAlerts",
            "-j",
            "1",
        ])
        .arg("-sdk")
        .arg(&sdk)
        .arg("-target")
        .arg(format!("{arch}-apple-macosx13.5"))
        .arg("-o")
        .arg(out.join("libRuddanAlerts.a"))
        .args(sources)
        .status()
        .expect("无法运行 Swift 编译器");
    assert!(status.success(), "无法编译 macOS 通知通道");
    let libraries = compiler
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .join("lib/swift/macosx");
    for search in [&out, &sdk.join("usr/lib/swift"), &libraries] {
        println!("cargo:rustc-link-search=native={}", search.display());
    }
    println!("cargo:rustc-link-lib=static=RuddanAlerts");
    println!("cargo:rustc-link-lib=framework=UserNotifications");
    println!("cargo:rustc-link-lib=framework=WebKit");
}

fn main() {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        mac_alerts();
    }
    tauri_build::build()
}
