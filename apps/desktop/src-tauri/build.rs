fn main() {
    let attributes = tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "get_desktop_bootstrap",
            "join_room",
            "send_clipboard_text",
            "send_clipboard_image",
            "copy_item",
            "reveal_sensitive_item",
            "offer_files",
            "respond_file_offer",
            "cancel_transfer",
            "set_duplicate_policy",
            "set_relay_policy",
            "set_host_guest_drop_enabled",
            "set_device_trusted",
            "set_clipboard_paused",
            "set_copy_received_images",
            "pick_download_folder",
            "pick_files",
            "open_save_folder",
            "open_file_in_folder",
            "open_external_url",
        ]),
    );
    tauri_build::try_build(attributes).expect("failed to run tauri-build");
}
