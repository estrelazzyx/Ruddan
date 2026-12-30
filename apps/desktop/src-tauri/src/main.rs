// Ruddan 桌面壳的入口。真正的东西在 lib.rs 的 run()。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    marina_desktop_lib::run()
}
