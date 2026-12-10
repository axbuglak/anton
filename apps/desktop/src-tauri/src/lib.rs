//! Thin macOS shell: one window on the configured Anton server origin, a tray item, a global
//! shortcut and three commands. No UI, no credentials and no session live here: pairing happens
//! inside the webview with the normal setup-token flow (ADR-0042, ADR-0070, ADR-0072).
//! Every Tauri API detail below is written from memory and is marked "needs re-verification on
//! the Mac" in docs/desktop-client.md. This file was not compiled where it was written.

mod guard;

use guard::{RateLimiter, MAX_BODY_CHARS, MAX_TITLE_CHARS};
use serde::Deserialize;
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tauri_plugin_notification::NotificationExt;
use url::Url;

const WINDOW_LABEL: &str = "main";
const HEALTH_RETRY_MS: u64 = 1_000;

struct NotifyLimiter(Mutex<RateLimiter>);
struct ExternalLimiter(Mutex<RateLimiter>);
// Constant script: the page listens for this event (apps/web/src/desktop/desktop-bridge.ts).
const QUICK_INPUT_SCRIPT: &str =
    "window.dispatchEvent(new Event('anton:desktop:quick-input'));";

#[derive(Deserialize)]
struct DesktopConfig {
    #[serde(rename = "serverOrigin")]
    server_origin: String,
    #[serde(rename = "windowTitle")]
    window_title: String,
    #[serde(rename = "quickInputShortcut")]
    quick_input_shortcut: String,
}

// Compiled in: the origin is a build-time choice, never read from the environment or the page.
fn config() -> DesktopConfig {
    serde_json::from_str(include_str!("../../desktop.config.json"))
        .expect("desktop.config.json is invalid")
}

fn server_url() -> Url {
    Url::parse(&config().server_origin).expect("serverOrigin is not a URL")
}

fn same_origin(candidate: &Url) -> bool {
    candidate.origin() == server_url().origin()
}

fn main_window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window(WINDOW_LABEL)
}

fn show_main(app: &AppHandle) {
    if let Some(window) = main_window(app) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn quick_input(app: &AppHandle) {
    show_main(app);
    if let Some(window) = main_window(app) {
        let _ = window.eval(QUICK_INPUT_SCRIPT);
    }
}

// External links go to the default browser, never into the webview. Only http(s), and the URL
// is one argument to `open`, so nothing is interpreted by a shell.
fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

// A script can trigger navigations without a click and on_navigation cannot see gestures, so
// opens are throttled and refused ones are only counted (no URL is logged).
fn open_in_default_browser(app: &AppHandle, url: &Url) {
    if url.scheme() != "http" && url.scheme() != "https" {
        return;
    }
    let limiter = app.state::<ExternalLimiter>();
    let allowed = limiter.0.lock().map(|mut l| l.allow(now_ms())).unwrap_or(false);
    if !allowed {
        eprintln!("external open throttled");
        return;
    }
    let _ = std::process::Command::new("open").arg(url.as_str()).spawn();
}

#[tauri::command]
fn open_or_focus(app: AppHandle) {
    show_main(&app);
}

#[tauri::command]
fn notify(app: AppHandle, limiter: State<NotifyLimiter>, title: String, body: String) -> Result<(), String> {
    // Enforcement lives here: the page can call this command directly (see guard.rs).
    let title = guard::sanitize_text(&title, MAX_TITLE_CHARS);
    if title.is_empty() {
        return Err("empty title".into());
    }
    if !limiter.0.lock().map(|mut l| l.allow(now_ms())).unwrap_or(false) {
        return Ok(()); // dropped silently
    }
    app.notification()
        .builder()
        .title(title)
        .body(guard::sanitize_text(&body, MAX_BODY_CHARS))
        .show()
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn set_badge(app: AppHandle, count: f64) -> Result<(), String> {
    let clamped = guard::clamp_badge(count);
    let window = main_window(&app).ok_or("no window")?;
    window
        .set_badge_count(if clamped == 0 { None } else { Some(i64::from(clamped)) })
        .map_err(|error| error.to_string())
}

fn build_window(app: &AppHandle) -> tauri::Result<()> {
    let config = config();
    // Start on the bundled placeholder, which has no IPC capability. The origin is loaded only
    // after the health check (see wait_for_anton), so a squatter on the loopback port is not
    // given the commands.
    let nav_app = app.clone();
    let new_window_app = app.clone();
    WebviewWindowBuilder::new(app, WINDOW_LABEL, WebviewUrl::App("index.html".into()))
        .title(config.window_title)
        .initialization_script(include_str!("bridge.js"))
        .on_navigation(move |target| {
            if same_origin(target) {
                return true;
            }
            open_in_default_browser(&nav_app, target);
            false
        })
        // window.open and target=_blank: deny, and hand http(s) to the throttled opener.
        // API shape from memory (added in a 2.x release): needs re-verification on the Mac.
        .on_new_window(move |url, _features| {
            open_in_default_browser(&new_window_app, &url);
            tauri::webview::NewWindowResponse::Deny
        })
        .build()?;
    Ok(())
}

// Plain-http loopback only: GET /api/v1/health and require the fixed Anton JSON shape. An https
// origin is authenticated by its certificate and skips this check (no TLS client dependency).
fn anton_health_ok(url: &Url) -> bool {
    let host = url.host_str().unwrap_or("");
    let port = url.port_or_known_default().unwrap_or(80);
    let Some(addr) = (host, port).to_socket_addrs().ok().and_then(|mut a| a.next()) else { return false };
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_secs(2)) else { return false };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let request = format!("GET /api/v1/health HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut response = String::new();
    let _ = stream.take(8192).read_to_string(&mut response);
    guard::looks_like_anton_health(&response)
}

fn wait_for_anton(app: AppHandle) {
    std::thread::spawn(move || {
        let target = server_url();
        let needs_check = target.scheme() == "http";
        while needs_check && !anton_health_ok(&target) {
            std::thread::sleep(Duration::from_millis(HEALTH_RETRY_MS));
        }
        if let Some(window) = main_window(&app) {
            let _ = window.navigate(target);
        }
    });
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open Anton", true, None::<&str>)?;
    let quick = MenuItem::with_id(app, "quick", "Quick input", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quick, &quit])?;
    let mut tray = TrayIconBuilder::new()
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show_main(app),
            "quick" => quick_input(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                quick_input(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        quick_input(app);
                    }
                })
                .build(),
        )
        .manage(NotifyLimiter(Mutex::new(guard::notify_limiter())))
        .manage(ExternalLimiter(Mutex::new(guard::external_open_limiter())))
        .invoke_handler(tauri::generate_handler![open_or_focus, notify, set_badge])
        .setup(|app| {
            let handle = app.handle();
            build_window(handle)?;
            build_tray(handle)?;
            wait_for_anton(handle.clone());
            // A taken shortcut must not stop the app: the tray item still works.
            if let Err(error) = handle.global_shortcut().register(config().quick_input_shortcut.as_str()) {
                eprintln!("global shortcut not registered: {error}");
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running the Anton desktop shell");
}
