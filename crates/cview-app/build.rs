fn main() {
    println!("cargo:rerun-if-env-changed=CVIEW_UPDATE_URL");
    println!("cargo:rerun-if-env-changed=CVIEW_PUBLIC_EDITION");
    tauri_build::build()
}
