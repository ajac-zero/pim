fn main() {
    // `mobile` is a phone or a tablet: no Outpost, a touch layout, and the platform's own stores and pickers.
    println!("cargo::rustc-check-cfg=cfg(mobile)");
    // The target's OS, not the builder's: an Android build on a Mac must not compile the AppKit sources.
    let os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if os == "android" || os == "ios" {
        println!("cargo::rustc-cfg=mobile");
    }
    if os == "macos" {
        println!("cargo:rerun-if-changed=src/macos_notify.m");
        println!("cargo:rerun-if-changed=src/macos_webview.m");
        println!("cargo:rerun-if-changed=src/macos_menubar.m");
        cc::Build::new().file("src/macos_notify.m").file("src/macos_webview.m").file("src/macos_menubar.m").flag("-fobjc-arc").compile("pim_macos_notify");
        println!("cargo:rustc-link-lib=framework=UserNotifications");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=WebKit");
        println!("cargo:rustc-link-lib=framework=QuartzCore");
        println!("cargo:rustc-link-lib=framework=UniformTypeIdentifiers");
    }
}
