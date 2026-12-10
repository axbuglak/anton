// Declares the app's own commands so capabilities can grant them one by one.
fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&["open_or_focus", "notify", "set_badge"]),
        ),
    )
    .expect("failed to run tauri build script");
}
