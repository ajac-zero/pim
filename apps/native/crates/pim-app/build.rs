fn main() {
    #[cfg(target_os = "macos")]
    {
        println!("cargo:rerun-if-changed=src/macos_notify.m");
        cc::Build::new().file("src/macos_notify.m").flag("-fobjc-arc").compile("pim_macos_notify");
        println!("cargo:rustc-link-lib=framework=UserNotifications");
        println!("cargo:rustc-link-lib=framework=AppKit");
    }
}
