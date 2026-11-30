//! macOS DMG verification (bundle identifier + codesign), atomic app-bundle replacement, and relaunch.

use std::path::{Path, PathBuf};

#[cfg(target_os = "macos")]
use super::{emit_progress, schedule_graceful_exit};

#[cfg(target_os = "macos")]
const EXPECTED_BUNDLE_ID: &str = "com.gaopengfei.floating-todo";

pub fn find_app_bundle_path(exe_path: &Path) -> Option<PathBuf> {
    exe_path
        .ancestors()
        .find(|p| p.extension().and_then(|e| e.to_str()) == Some("app"))
        .map(Path::to_path_buf)
}

#[cfg(target_os = "macos")]
fn shell_quote(s: &str) -> Result<String, String> {
    if s.contains('\0') || s.contains('\n') || s.contains('\r') {
        return Err("应用路径包含不支持的控制字符".to_string());
    }
    Ok(format!("'{}'", s.replace('\'', "'\\''")))
}

#[cfg(target_os = "macos")]
struct MountGuard {
    mount_dir: PathBuf,
    mounted: bool,
}

#[cfg(target_os = "macos")]
impl Drop for MountGuard {
    fn drop(&mut self) {
        if self.mounted {
            let status = std::process::Command::new("hdiutil")
                .args(["detach", "-quiet"])
                .arg(&self.mount_dir)
                .status();
            if !matches!(status, Ok(s) if s.success()) {
                let _ = std::process::Command::new("hdiutil")
                    .args(["detach", "-force", "-quiet"])
                    .arg(&self.mount_dir)
                    .status();
            }
            self.mounted = false;
        }
        let _ = std::fs::remove_dir(&self.mount_dir);
    }
}

#[cfg(target_os = "macos")]
pub fn install_macos_dmg(
    app: &tauri::AppHandle,
    dmg_path: &Path,
    updates_dir: &Path,
) -> Result<(), String> {
    let current_exe =
        std::env::current_exe().map_err(|_| "无法获取当前应用路径".to_string())?;
    let current_app = find_app_bundle_path(&current_exe)
        .ok_or_else(|| "当前处于开发模式，无法原地替换应用包".to_string())?;
    let parent_dir = current_app
        .parent()
        .ok_or_else(|| "无法定位应用安装目录".to_string())?;

    let pid = std::process::id();
    let mount_dir = updates_dir.join(format!("mount-{pid}"));
    let _ = std::fs::remove_dir_all(&mount_dir);
    std::fs::create_dir_all(&mount_dir).map_err(|_| "无法创建临时挂载目录".to_string())?;

    let attach = std::process::Command::new("hdiutil")
        .arg("attach")
        .arg(dmg_path)
        .args(["-readonly", "-nobrowse", "-quiet", "-mountpoint"])
        .arg(&mount_dir)
        .output()
        .map_err(|_| "无法调用 hdiutil 挂载安装包".to_string())?;
    if !attach.status.success() {
        let _ = std::fs::remove_dir_all(&mount_dir);
        return Err("挂载更新镜像失败，安装包可能已损坏".to_string());
    }
    let guard = MountGuard {
        mount_dir: mount_dir.clone(),
        mounted: true,
    };

    let entries = std::fs::read_dir(&mount_dir)
        .map_err(|_| "无法读取挂载的安装包内容".to_string())?;
    let mut mounted_app = None;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() && path.extension().and_then(|e| e.to_str()) == Some("app") {
            mounted_app = Some(path);
            break;
        }
    }
    let mounted_app =
        mounted_app.ok_or_else(|| "安装包中未找到应用程序（.app）".to_string())?;

    let info_plist = mounted_app.join("Contents").join("Info.plist");
    let plist_out = std::process::Command::new("/usr/libexec/PlistBuddy")
        .args(["-c", "Print :CFBundleIdentifier"])
        .arg(&info_plist)
        .output()
        .map_err(|_| "无法校验安装包签名信息".to_string())?;
    let bundle_id = String::from_utf8_lossy(&plist_out.stdout).trim().to_string();
    if !plist_out.status.success() || bundle_id != EXPECTED_BUNDLE_ID {
        return Err(format!("安装包标识不匹配（{bundle_id}），已中止更新"));
    }

    let codesign = std::process::Command::new("codesign")
        .args(["--verify", "--deep", "--strict"])
        .arg(&mounted_app)
        .output()
        .map_err(|_| "无法校验安装包代码签名".to_string())?;
    if !codesign.status.success() {
        return Err("安装包代码签名校验失败，已中止更新".to_string());
    }

    let direct_stage = parent_dir.join(format!(".floating-todo-update-{pid}.app"));
    let backup_app = parent_dir.join(format!(".floating-todo-backup-{pid}.app"));
    let can_write_parent = std::fs::create_dir_all(&direct_stage).is_ok();
    if can_write_parent {
        let _ = std::fs::remove_dir_all(&direct_stage);
    }

    let staged_app = if can_write_parent {
        direct_stage.clone()
    } else {
        let alt = updates_dir.join(format!("staged-{pid}.app"));
        let _ = std::fs::remove_dir_all(&alt);
        alt
    };

    let ditto = std::process::Command::new("ditto")
        .arg(&mounted_app)
        .arg(&staged_app)
        .output()
        .map_err(|_| "复制新版本应用失败".to_string())?;
    if !ditto.status.success() {
        let _ = std::fs::remove_dir_all(&staged_app);
        return Err("复制新版本应用失败，请检查磁盘空间".to_string());
    }

    let _ = std::process::Command::new("xattr")
        .args(["-rd", "com.apple.quarantine"])
        .arg(&staged_app)
        .output();

    // Unmount the DMG before swapping the application bundle.
    drop(guard);

    let cleanup_backup = if can_write_parent {
        let _ = std::fs::remove_dir_all(&backup_app);
        std::fs::rename(&current_app, &backup_app).map_err(|e| {
            let _ = std::fs::remove_dir_all(&staged_app);
            format!("无法备份当前应用：{e}")
        })?;
        if let Err(e) = std::fs::rename(&staged_app, &current_app) {
            let _ = std::fs::rename(&backup_app, &current_app);
            let _ = std::fs::remove_dir_all(&staged_app);
            return Err(format!("替换应用失败：{e}"));
        }
        backup_app
    } else {
        let bak_q = shell_quote(&backup_app.to_string_lossy())?;
        let cur_q = shell_quote(&current_app.to_string_lossy())?;
        let new_q = shell_quote(&staged_app.to_string_lossy())?;
        let cmd = format!(
            "rm -rf {bak_q} && mv {cur_q} {bak_q} && (mv {new_q} {cur_q} || (mv {bak_q} {cur_q}; exit 1)) && rm -rf {bak_q}"
        );
        let osa_script = format!(
            "do shell script \"{}\" with administrator privileges",
            cmd.replace('\\', "\\\\").replace('"', "\\\"")
        );
        let status = std::process::Command::new("osascript")
            .args(["-e", &osa_script])
            .output()
            .map_err(|_| "无法请求管理员权限替换应用".to_string())?;
        if !status.status.success() {
            let _ = std::fs::remove_dir_all(&staged_app);
            return Err("已取消或未能获取管理员授权，未替换应用".to_string());
        }
        PathBuf::new()
    };

    emit_progress(app, "restarting", 100, Some(100), "更新完成，正在重启应用…");

    let relaunch_script = r#"pid="$1"; app="$2"; backup="$3"; dmg="$4"
i=0
while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 100 ]; do
  sleep 0.1
  i=$((i + 1))
done
if [ -n "$backup" ]; then rm -rf "$backup" 2>/dev/null || true; fi
if [ -n "$dmg" ]; then rm -f "$dmg" 2>/dev/null || true; fi
open -n "$app"
"#;

    std::process::Command::new("/bin/sh")
        .arg("-c")
        .arg(relaunch_script)
        .arg("--")
        .arg(pid.to_string())
        .arg(&current_app)
        .arg(&cleanup_backup)
        .arg(dmg_path)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|_| "应用已替换，但启动新版本失败，请手动重新打开应用".to_string())?;

    schedule_graceful_exit(app);
    Ok(())
}
