use std::env;
use std::path::PathBuf;
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=src/capture/macos_sck.m");

    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os != "macos" {
        return;
    }

    let target_arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default();
    let clang_arch = match target_arch.as_str() {
        "aarch64" => "arm64",
        "x86_64" => "x86_64",
        other => panic!("unsupported macOS target arch: {other}"),
    };

    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR missing"));
    let obj_path = out_dir.join("macos_sck.o");
    let lib_path = out_dir.join("libmacos_sck.a");

    let mut clang = Command::new("xcrun");
    clang.args([
        "clang",
        "-fobjc-arc",
        "-O3",
        "-mmacosx-version-min=12.3",
        "-arch",
        clang_arch,
        "-c",
        "src/capture/macos_sck.m",
        "-o",
    ]);
    clang.arg(&obj_path);
    let status = clang.status().expect("failed to run xcrun clang");
    assert!(status.success(), "xcrun clang failed compiling macos_sck.m");

    let status = Command::new("ar")
        .args(["rcs"])
        .arg(&lib_path)
        .arg(&obj_path)
        .status()
        .expect("failed to run ar");
    assert!(status.success(), "ar failed archiving libmacos_sck.a");

    println!("cargo:rustc-link-search=native={}", out_dir.display());
    println!("cargo:rustc-link-lib=static=macos_sck");
    println!("cargo:rustc-link-lib=framework=ScreenCaptureKit");
    println!("cargo:rustc-link-lib=framework=Foundation");
    println!("cargo:rustc-link-lib=framework=CoreMedia");
    println!("cargo:rustc-link-lib=framework=CoreVideo");
}
