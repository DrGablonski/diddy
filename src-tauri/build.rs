fn main() {
    // The ScreenCaptureKit bridge (screencapturekit crate) is written in Swift. Without an rpath
    // to the system Swift runtime the app aborts at launch with
    // "Library not loaded: @rpath/libswift_Concurrency.dylib".
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rustc-link-arg-bins=-Wl,-rpath,/usr/lib/swift");
    }

    // Custom commands must be declared so they can be granted to the page (see capabilities/app-commands.json).
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(&[
                "set_app_icon",
                "diag_log",
                "log_path",
                "open_log_folder",
                "myinstants_fetch_text",
                "myinstants_fetch_audio",
                "link_preview_fetch",
                "connection_profiles",
                "open_connection_profile",
                "remove_connection_profile",
                "account_labels",
                "set_account_label",
                "agent_voice_state",
                "agent_voice_wait",
                "soundboard_hotkeys_bind",
                "soundboard_hotkeys_wait",
                "soundboard_hotkeys_editing",
                "hotkey_wait",
                "updater_state",
                "updater_action",
                "updater_open_release_page",
                "updater_set_config",
                "backend_login",
                "backend_restore",
                "backend_whoami",
                "backend_rooms",
                "backend_room_messages",
                "backend_send_message",
                "backend_join",
                "backend_leave",
                "backend_logout",
                "backend_wait_sync",
            ])),
    )
    .expect("failed to run tauri-build");
}
