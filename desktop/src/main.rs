#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

use std::{env, path::Path, process::Command};
use tao::{
    dpi::LogicalSize,
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoop},
    window::WindowBuilder,
};
use wry::WebViewBuilder;

fn main() {
    if let Err(error) = launch() {
        eprintln!("{error}");
        #[cfg(target_os = "windows")]
        show_error(&error.to_string());
        std::process::exit(1);
    }
}

#[cfg(target_os = "windows")]
fn show_error(error: &str) {
    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(hwnd: isize, text: *const u16, caption: *const u16, flags: u32) -> i32;
    }
    let message = format!("启动失败，请检查 Node.js 22+、WebView2 和应用资源。\n\n{error}\0");
    let message: Vec<_> = message.encode_utf16().collect();
    let title: Vec<_> = "Codex Monitor\0".encode_utf16().collect();
    // Both UTF-16 strings stay NUL-terminated and alive for the synchronous dialog.
    unsafe { MessageBoxW(0, message.as_ptr(), title.as_ptr(), 0x10) };
}

fn launch() -> Result<(), Box<dyn std::error::Error>> {
    // Only the launcher needs Node. The window owns neither the broker nor the running jobs.
    let executable = env::current_exe()?;
    let contents = executable
        .parent()
        .and_then(Path::parent)
        .ok_or("Missing application directory")?;
    let directory = executable.parent().ok_or("Missing executable directory")?;
    let root = if contents.ends_with("Contents") {
        contents.join("Resources")
    } else if directory.join("dist/monitor-cli.js").is_file() {
        directory.to_path_buf()
    } else {
        directory
            .ancestors()
            .find(|p| p.ends_with("desktop"))
            .and_then(Path::parent)
            .ok_or("Missing monitor resources")?
            .to_path_buf()
    };
    let node = ["/opt/homebrew/bin/node", "/usr/local/bin/node"]
        .into_iter()
        .find(|p| cfg!(target_os = "macos") && Path::new(p).is_file())
        .unwrap_or("node");
    let mut launcher = Command::new(node);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        launcher.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let output = launcher
        .arg(root.join("dist/monitor-cli.js"))
        .arg("--url")
        .output()?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).into_owned().into());
    }
    let response = String::from_utf8(output.stdout)?;
    let url = response.trim();
    let (origin, _) = url.split_once("/#").ok_or("Missing monitor session")?;
    origin
        .strip_prefix("http://127.0.0.1:")
        .ok_or("Invalid monitor address")?
        .parse::<u16>()?;
    let prefix = format!("{origin}/");
    let events = EventLoop::new();
    let window = WindowBuilder::new()
        .with_title("Codex Monitor")
        .with_inner_size(LogicalSize::new(1160., 760.))
        .with_min_inner_size(LogicalSize::new(760., 520.))
        .build(&events)?;
    #[cfg(target_os = "windows")]
    let mut context = wry::WebContext::new(Some(
        std::path::PathBuf::from(env::var_os("LOCALAPPDATA").ok_or("Missing LOCALAPPDATA")?)
            .join("Codex Monitor")
            .join("WebView2"),
    ));
    #[cfg(target_os = "windows")]
    let builder = WebViewBuilder::new_with_web_context(&mut context);
    #[cfg(not(target_os = "windows"))]
    let builder = WebViewBuilder::new();
    let builder = builder
        .with_url(url)
        .with_navigation_handler(move |target| target.starts_with(&prefix));
    #[cfg(not(target_os = "linux"))]
    let view = builder.build(&window)?;
    #[cfg(target_os = "linux")]
    let view = {
        use tao::platform::unix::WindowExtUnix;
        use wry::WebViewBuilderExtUnix;
        builder.build_gtk(window.default_vbox().ok_or("Missing GTK container")?)?
    };
    events.run(move |event, _, control| {
        let _keep_alive = (&window, &view);
        *control = match event {
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => ControlFlow::Exit,
            _ => ControlFlow::Wait,
        };
    });
}
