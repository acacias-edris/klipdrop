use klipdrop_core::protocol::format_room_code;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{App, AppHandle, Emitter, Manager, Wry};
use tauri_plugin_clipboard_manager::ClipboardExt;

use crate::state::{save_settings, DesktopState, DesktopUiEvent};

pub const TRAY_ID: &str = "main-tray";
const MENU_OPEN: &str = "open";
const MENU_TOGGLE_PAUSE: &str = "toggle_pause";
const MENU_COPY_CODE: &str = "copy_code";
const MENU_QUIT: &str = "quit";

pub fn pause_menu_label(paused: bool) -> &'static str {
    if paused {
        "Resume Clipboard Sync"
    } else {
        "Pause Clipboard Sync"
    }
}

pub fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

pub fn setup_tray(app: &App, initially_paused: bool) -> tauri::Result<MenuItem<Wry>> {
    let open_item = MenuItem::with_id(app, MENU_OPEN, "Open KlipDrop", true, None::<&str>)?;
    let pause_item = MenuItem::with_id(
        app,
        MENU_TOGGLE_PAUSE,
        pause_menu_label(initially_paused),
        true,
        None::<&str>,
    )?;
    let copy_code_item =
        MenuItem::with_id(app, MENU_COPY_CODE, "Copy Pairing Code", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, MENU_QUIT, "Quit", true, None::<&str>)?;

    let menu = Menu::with_items(app, &[&open_item, &pause_item, &copy_code_item, &quit_item])?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip("KlipDrop")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            MENU_OPEN => show_main_window(app),
            MENU_TOGGLE_PAUSE => {
                let app_handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    toggle_pause_from_tray(&app_handle).await;
                });
            }
            MENU_COPY_CODE => {
                let app_handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    copy_pairing_code_from_tray(&app_handle).await;
                });
            }
            MENU_QUIT => {
                let app_handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Some(state) = app_handle.try_state::<DesktopState>() {
                        let _ = state
                            .cmd_tx
                            .send(klipdrop_core::CoreCommand::Shutdown)
                            .await;
                    }
                    app_handle.exit(0);
                });
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    let _tray = builder.build(app)?;
    Ok(pause_item)
}

async fn toggle_pause_from_tray(app: &AppHandle) {
    let Some(state) = app.try_state::<DesktopState>() else {
        return;
    };
    let next_paused = !state.clipboard_sync.is_paused();
    state.clipboard_sync.set_paused(next_paused);

    let settings = {
        let mut rt = state.runtime.write().await;
        rt.settings.clipboard_paused = next_paused;
        rt.settings.clone()
    };

    if let Ok(guard) = state.tray_pause_item.lock() {
        if let Some(item) = guard.as_ref() {
            let _ = item.set_text(pause_menu_label(next_paused));
        }
    }

    let _ = save_settings(&state.data_dir, &settings).await;
    let _ = app.emit(
        "klipdrop://event",
        DesktopUiEvent::ClipboardPausedChanged {
            paused: next_paused,
        },
    );
    let _ = app.emit(
        "klipdrop://event",
        DesktopUiEvent::Notice {
            message: if next_paused {
                "Clipboard sync paused".to_owned()
            } else {
                "Clipboard sync resumed".to_owned()
            },
        },
    );
}

async fn copy_pairing_code_from_tray(app: &AppHandle) {
    let Some(state) = app.try_state::<DesktopState>() else {
        return;
    };
    let code = {
        let rt = state.runtime.read().await;
        format_room_code(&rt.room_code)
    };
    if code.is_empty() {
        return;
    }

    state
        .clipboard_sync
        .suppress_text(Some("tray-pairing-code"), &code);
    let app_for_clip = app.clone();
    let code_for_clip = code.clone();
    let res = tokio::task::spawn_blocking(move || {
        app_for_clip
            .clipboard()
            .write_text(code_for_clip)
            .map_err(|e| e.to_string())
    })
    .await;

    if matches!(res, Ok(Ok(()))) {
        let _ = app.emit(
            "klipdrop://event",
            DesktopUiEvent::Notice {
                message: format!("Copied pairing code {code}"),
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::pause_menu_label;

    #[test]
    fn tray_pause_menu_label_toggles_cleanly() {
        assert_eq!(pause_menu_label(false), "Pause Clipboard Sync");
        assert_eq!(pause_menu_label(true), "Resume Clipboard Sync");
    }
}
