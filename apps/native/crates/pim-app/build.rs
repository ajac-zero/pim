fn main() {
    #[cfg(target_os = "macos")]
    {
        println!("cargo:rerun-if-changed=src/macos_notify.m");
        println!("cargo:rerun-if-changed=src/macos_webview.m");
        println!("cargo:rerun-if-changed=src/macos_menubar.m");
        cc::Build::new()
            .file("src/macos_notify.m")
            .file("src/macos_webview.m")
            .file("src/macos_menubar.m")
            .flag("-fobjc-arc")
            .compile("pim_macos_notify");
        println!("cargo:rustc-link-lib=framework=UserNotifications");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=WebKit");
        println!("cargo:rustc-link-lib=framework=QuartzCore");
        println!("cargo:rustc-link-lib=framework=UniformTypeIdentifiers");
    }
}
