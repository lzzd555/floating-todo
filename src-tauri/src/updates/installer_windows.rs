//! Windows NSIS silent installer runner using UTF-16LE `-EncodedCommand` so Chinese
//! and non-ASCII user directory paths never suffer console codepage corruption.

#[cfg(target_os = "windows")]
use std::path::Path;

#[cfg(target_os = "windows")]
use super::{emit_progress, schedule_graceful_exit};

fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

pub fn encode_powershell_utf16le_base64(script: &str) -> String {
    let mut utf16le = Vec::with_capacity(script.len() * 2);
    for unit in script.encode_utf16() {
        utf16le.extend_from_slice(&unit.to_le_bytes());
    }
    base64_encode(&utf16le)
}

pub fn build_nsis_relaunch_script(pid: u32, installer: &str, exe: &str) -> String {
    let ps_quote = |s: &str| format!("'{}'", s.replace('\'', "''"));
    format!(
        "try {{ Wait-Process -Id {pid} -Timeout 30 -ErrorAction SilentlyContinue }} catch {{}}; \
         $p = Start-Process -FilePath {installer} -ArgumentList '/S' -Wait -PassThru; \
         Remove-Item -LiteralPath {installer} -Force -ErrorAction SilentlyContinue; \
         if (Test-Path -LiteralPath {exe}) {{ Start-Process -FilePath {exe} }}",
        pid = pid,
        installer = ps_quote(installer),
        exe = ps_quote(exe),
    )
}

#[cfg(target_os = "windows")]
pub fn install_windows_nsis(app: &tauri::AppHandle, installer_path: &Path) -> Result<(), String> {
    use std::io::Read;
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;

    // Basic PE executable header validation before invoking the installer.
    let mut header = [0u8; 2];
    let mut file = std::fs::File::open(installer_path)
        .map_err(|_| "无法读取下载的安装程序".to_string())?;
    file.read_exact(&mut header)
        .map_err(|_| "安装包不完整，请重试".to_string())?;
    if &header != b"MZ" {
        return Err("下载的文件不是有效的 Windows 安装程序".to_string());
    }

    let current_exe =
        std::env::current_exe().map_err(|_| "无法获取当前应用路径".to_string())?;
    let pid = std::process::id();
    let script = build_nsis_relaunch_script(
        pid,
        &installer_path.to_string_lossy(),
        &current_exe.to_string_lossy(),
    );
    let encoded = encode_powershell_utf16le_base64(&script);

    emit_progress(app, "restarting", 100, Some(100), "正在启动安装程序并重启…");

    std::process::Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-WindowStyle",
            "Hidden",
            "-ExecutionPolicy",
            "Bypass",
            "-EncodedCommand",
            &encoded,
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|_| "无法启动更新安装程序，请前往 Releases 手动下载".to_string())?;

    schedule_graceful_exit(app);
    Ok(())
}
