use std::{env, fs, path::PathBuf};

fn link_workspace_patches() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let src = manifest_dir.parent().expect("workspace root").join("patched");
    let dst = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR")).join("patched");
    println!("cargo:rerun-if-changed={}", src.join("gstd/src").display());
    if dst.symlink_metadata().is_ok() {
        let _ = fs::remove_file(&dst).or_else(|_| fs::remove_dir_all(&dst));
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(&src, &dst).expect("symlink patched/");
}

fn main() {
    link_workspace_patches();
    if let Some((_, wasm_path)) = sails_rs::build_wasm() {
        sails_rs::ClientBuilder::<classic_factory_app::ClassicFactoryProgram>::from_wasm_path(
            wasm_path.with_extension(""),
        )
        .build_idl();
    }
}
