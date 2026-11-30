//! Application update checker, downloader, and platform installer commands.

mod checker;
mod downloader;
#[cfg(any(target_os = "macos", test))]
mod installer_macos;
#[cfg(any(target_os = "windows", test))]
mod installer_windows;

use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::{Emitter, Manager};

use checker::{
    build_http_client, current_platform_key, fetch_releases_via_latest_redirect,
    is_safe_asset_name, is_valid_download_url, parse_atom_releases, resolve_asset_for_tag,
    select_release, RELEASES_ATOM_URL, RELEASES_URL,
};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    current_version: String,
    version: Option<String>,
    url: String,
    can_install: bool,
    asset_name: Option<String>,
    asset_size: Option<u64>,
    #[serde(skip)]
    download_url: Option<String>,
    #[serde(skip)]
    sha256: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateProgress {
    stage: String,
    downloaded: u64,
    total: Option<u64>,
    percent: Option<u8>,
    message: String,
}

#[derive(Default)]
struct UpdateCache {
    etag: Option<String>,
    last_status: Option<UpdateStatus>,
}

#[derive(Default)]
pub struct UpdateState {
    cache: tokio::sync::Mutex<UpdateCache>,
    installing: AtomicBool,
}

struct InstallGuard<'a> {
    flag: &'a AtomicBool,
    release_on_drop: bool,
}

impl<'a> InstallGuard<'a> {
    fn new(flag: &'a AtomicBool) -> Self {
        Self {
            flag,
            release_on_drop: true,
        }
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    fn keep_locked(mut self) {
        self.release_on_drop = false;
    }
}

impl Drop for InstallGuard<'_> {
    fn drop(&mut self) {
        if self.release_on_drop {
            self.flag.store(false, Ordering::SeqCst);
        }
    }
}

pub(crate) fn emit_progress(
    app: &tauri::AppHandle,
    stage: &str,
    downloaded: u64,
    total: Option<u64>,
    message: impl Into<String>,
) {
    let percent = total
        .filter(|&t| t > 0)
        .map(|t| ((downloaded.saturating_mul(100)) / t).min(100) as u8);
    let _ = app.emit(
        "update-progress",
        UpdateProgress {
            stage: stage.to_string(),
            downloaded,
            total,
            percent,
            message: message.into(),
        },
    );
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
pub(crate) fn schedule_graceful_exit(app: &tauri::AppHandle) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(150)).await;
        crate::lan::shutdown(&handle).await;
        handle.exit(0);
    });
}

#[tauri::command]
pub fn installed_version(app: tauri::AppHandle) -> String {
    app.package_info().version.to_string()
}

#[tauri::command]
pub async fn check_for_updates(
    app: tauri::AppHandle,
    state: tauri::State<'_, UpdateState>,
) -> Result<UpdateStatus, String> {
    let current = app.package_info().version.clone();
    let client = build_http_client(&current, Duration::from_secs(20))?;

    let cached_etag = { state.cache.lock().await.etag.clone() };

    let mut req = client
        .get(RELEASES_ATOM_URL)
        .header("Accept", "application/atom+xml, application/xml;q=0.9, */*;q=0.8");
    if let Some(etag) = &cached_etag {
        req = req.header("If-None-Match", etag);
    }

    let atom_result = req.send().await;
    let (releases, new_etag) = match atom_result {
        Ok(resp) if resp.status() == reqwest::StatusCode::NOT_MODIFIED => {
            if let Some(cached) = state.cache.lock().await.last_status.clone() {
                // Only serve cached 304 result when there is no update or asset resolution already succeeded.
                if cached.version.is_none() || cached.can_install {
                    return Ok(cached);
                }
            }
            let fresh = client
                .get(RELEASES_ATOM_URL)
                .header("Accept", "application/atom+xml, application/xml;q=0.9")
                .send()
                .await
                .map_err(|_| "无法连接 GitHub，请检查网络后重试".to_string())?;
            if !fresh.status().is_success() {
                return Err(format!("更新检查失败（HTTP {}）", fresh.status()));
            }
            let etag = fresh
                .headers()
                .get("etag")
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            let xml = fresh
                .text()
                .await
                .map_err(|_| "读取更新信息失败".to_string())?;
            (parse_atom_releases(&xml)?, etag)
        }
        Ok(resp) if resp.status().is_success() => {
            let etag = resp
                .headers()
                .get("etag")
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            let xml = resp
                .text()
                .await
                .map_err(|_| "读取更新信息失败".to_string())?;
            (parse_atom_releases(&xml)?, etag)
        }
        Ok(resp) => {
            let status = resp.status();
            if current.pre.is_empty() {
                (fetch_releases_via_latest_redirect(&client).await?, None)
            } else {
                return Err(match status.as_u16() {
                    403 | 429 => "GitHub 请求受限，请稍后重试".to_string(),
                    404 => "无法访问更新仓库，请确认仓库已公开".to_string(),
                    _ => format!("更新检查失败（HTTP {status}）"),
                });
            }
        }
        Err(_) => {
            if current.pre.is_empty() {
                (fetch_releases_via_latest_redirect(&client).await?, None)
            } else {
                return Err("无法连接 GitHub，请检查网络后重试".to_string());
            }
        }
    };

    let selected = select_release(&current, &releases);
    let (version, url, asset) = if let Some((ver, rel)) = selected {
        let tag = &rel.tag_name;
        let url = format!("{RELEASES_URL}/tag/{tag}");
        let asset = match current_platform_key() {
            Some(key) => resolve_asset_for_tag(&client, tag, key).await,
            None => None,
        };
        (Some(ver.to_string()), url, asset)
    } else {
        (None, RELEASES_URL.to_string(), None)
    };

    let status = UpdateStatus {
        current_version: current.to_string(),
        version,
        url,
        can_install: asset.is_some(),
        asset_name: asset.as_ref().map(|a| a.name.clone()),
        asset_size: asset.as_ref().and_then(|a| a.size),
        download_url: asset.as_ref().map(|a| a.download_url.clone()),
        sha256: asset.and_then(|a| a.sha256),
    };

    {
        let mut cache = state.cache.lock().await;
        if new_etag.is_some() {
            cache.etag = new_etag;
        }
        cache.last_status = Some(status.clone());
    }

    Ok(status)
}

#[tauri::command]
pub async fn install_update(
    app: tauri::AppHandle,
    state: tauri::State<'_, UpdateState>,
) -> Result<(), String> {
    if state
        .installing
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("正在更新中，请稍候".to_string());
    }
    let guard = InstallGuard::new(&state.installing);

    let cached = { state.cache.lock().await.last_status.clone() };
    let status = match cached {
        Some(s) if s.version.is_some() && s.download_url.is_some() => s,
        _ => {
            let fresh = check_for_updates(app.clone(), state.clone()).await?;
            if fresh.version.is_none() {
                return Err("当前已是最新版本".to_string());
            }
            fresh
        }
    };

    let target_version = status
        .version
        .as_deref()
        .ok_or_else(|| "当前已是最新版本".to_string())?;
    let download_url = status
        .download_url
        .as_deref()
        .filter(|u| is_valid_download_url(u))
        .ok_or_else(|| "当前平台暂不支持应用内自动更新，请前往 Releases 手动下载".to_string())?;
    let asset_name = status
        .asset_name
        .as_deref()
        .filter(|n| is_safe_asset_name(n))
        .ok_or_else(|| "更新包文件名无效".to_string())?;

    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|_| "无法访问应用缓存目录".to_string())?;
    let updates_dir = cache_dir.join("updates");

    let current = app.package_info().version.clone();
    let client = build_http_client(&current, Duration::from_secs(300))?;

    let (final_path, downloaded) = downloader::download_and_verify(
        &app,
        &client,
        downloader::DownloadRequest {
            download_url,
            updates_dir: &updates_dir,
            asset_name,
            target_version,
            expected_size: status.asset_size,
            expected_sha256: status.sha256.as_deref(),
        },
    )
    .await?;

    emit_progress(
        &app,
        "installing",
        downloaded,
        status.asset_size.or(Some(downloaded)),
        "正在替换应用…",
    );

    #[cfg(target_os = "macos")]
    {
        let app_clone = app.clone();
        let dmg = final_path.clone();
        let dir = updates_dir.clone();
        let result =
            tokio::task::spawn_blocking(move || installer_macos::install_macos_dmg(&app_clone, &dmg, &dir))
                .await
                .map_err(|_| "更新任务异常中断".to_string())?;
        if result.is_ok() {
            guard.keep_locked();
        }
        result
    }

    #[cfg(target_os = "windows")]
    {
        let app_clone = app.clone();
        let exe = final_path.clone();
        let result =
            tokio::task::spawn_blocking(move || installer_windows::install_windows_nsis(&app_clone, &exe))
                .await
                .map_err(|_| "更新任务异常中断".to_string())?;
        if result.is_ok() {
            guard.keep_locked();
        }
        result
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        drop(guard);
        let _ = std::fs::remove_file(&final_path);
        Err("当前平台暂不支持应用内自动替换，请前往 Releases 手动下载".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::checker::*;
    use super::installer_macos::find_app_bundle_path;
    use super::installer_windows::{build_nsis_relaunch_script, encode_powershell_utf16le_base64};
    use semver::Version;
    use std::path::{Path, PathBuf};

    fn release(tag: &str, prerelease: bool, draft: bool) -> Release {
        Release {
            tag_name: tag.into(),
            prerelease,
            draft,
        }
    }

    #[test]
    fn selects_semantic_maximum_and_respects_channels() {
        let releases = vec![
            release("v0.4.0-rc.10", true, false),
            release("v0.4.0-rc.6", true, false),
            release("v0.3.9", false, false),
            release("v9.0.0", false, true),
            release("bad", false, false),
        ];
        assert_eq!(
            select_release(&Version::parse("0.4.0-rc.5").unwrap(), &releases)
                .unwrap()
                .0
                .to_string(),
            "0.4.0-rc.10"
        );
        assert_eq!(
            select_release(&Version::parse("0.3.8").unwrap(), &releases)
                .unwrap()
                .0
                .to_string(),
            "0.3.9"
        );
        assert!(select_release(&Version::parse("0.4.0").unwrap(), &releases).is_none());
    }

    #[test]
    fn stable_promotes_rc_and_build_metadata_is_not_an_update() {
        let releases = vec![
            release("0.4.0", false, false),
            release("v0.4.0+build.2", false, false),
        ];
        assert_eq!(
            select_release(&Version::parse("0.4.0-rc.5").unwrap(), &releases)
                .unwrap()
                .0
                .pre
                .as_str(),
            ""
        );
        assert!(select_release(&Version::parse("0.4.0+build.1").unwrap(), &releases).is_none());
        assert!(select_release(&Version::parse("0.4.0").unwrap(), &[]).is_none());
        assert!(select_release(
            &Version::parse("0.3.0").unwrap(),
            &[release("v0.5.0-rc.1", false, false)]
        )
        .is_none());
    }

    #[test]
    fn parses_github_atom_feed() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Release notes from floating-todo</title>
  <entry>
    <id>tag:github.com,2008:Repository/12345/v0.4.2-rc8</id>
    <link rel="alternate" type="text/html" href="https://github.com/pisceskkk/floating-todo/releases/tag/v0.4.2-rc8"/>
    <title>floating todo v0.4.2-rc8</title>
  </entry>
  <entry>
    <id>tag:github.com,2008:Repository/12345/v0.4.1</id>
    <link rel="alternate" type="text/html" href="https://github.com/pisceskkk/floating-todo/releases/tag/v0.4.1"/>
    <title>floating todo v0.4.1</title>
  </entry>
</feed>"#;
        let releases = parse_atom_releases(xml).unwrap();
        assert_eq!(releases.len(), 2);
        assert_eq!(releases[0].tag_name, "v0.4.2-rc8");
        assert!(releases[0].prerelease);
        assert_eq!(releases[1].tag_name, "v0.4.1");
        assert!(!releases[1].prerelease);

        let stable_pick = select_release(&Version::parse("0.4.0").unwrap(), &releases).unwrap();
        assert_eq!(stable_pick.0.to_string(), "0.4.1");

        let rc_pick = select_release(&Version::parse("0.4.2-rc7").unwrap(), &releases).unwrap();
        assert_eq!(rc_pick.0.to_string(), "0.4.2-rc8");
    }

    #[test]
    fn resolves_manifest_and_validates_url_and_sha() {
        let sha = "a".repeat(64);
        let manifest = serde_json::json!({
            "version": "0.4.2",
            "platforms": {
                "darwin-aarch64": {
                    "url": "https://github.com/pisceskkk/floating-todo/releases/download/v0.4.2/floating-todo_0.4.2_aarch64.dmg",
                    "sha256": sha,
                    "size": 12345678
                },
                "windows-x86_64": {
                    "url": "https://evil.example.com/floating-todo_0.4.2_x64-setup.exe",
                    "sha256": sha
                }
            }
        });
        let bytes = serde_json::to_vec(&manifest).unwrap();
        let mac = resolve_manifest_asset(&bytes, "darwin-aarch64").unwrap();
        assert_eq!(mac.name, "floating-todo_0.4.2_aarch64.dmg");
        assert_eq!(mac.sha256.as_deref(), Some(sha.as_str()));
        assert_eq!(mac.size, Some(12345678));

        assert!(resolve_manifest_asset(&bytes, "windows-x86_64").is_none());
        assert!(!is_valid_download_url(
            "https://github.com/pisceskkk/floating-todo/releases/download/v0.4.2/%2e%2e/evil.dmg"
        ));
        assert!(!is_safe_asset_name(".."));
        assert!(!is_safe_asset_name("."));
    }

    #[test]
    fn parses_expanded_assets_html_fallback() {
        let html = r#"
        <ul>
          <li><a href="/pisceskkk/floating-todo/releases/download/v0.4.2-rc7/floating-todo_0.4.2-rc7_aarch64.dmg?download=1">mac arm</a></li>
          <li><a href="/pisceskkk/floating-todo/releases/download/v0.4.2-rc7/floating-todo_0.4.2-rc7_x64.dmg">mac x64</a></li>
          <li><a href="/pisceskkk/floating-todo/releases/download/v0.4.2-rc7/floating-todo_0.4.2-rc7_x64-setup.exe">win</a></li>
        </ul>"#;
        let arm = parse_expanded_assets_html(html, "v0.4.2-rc7", "darwin-aarch64").unwrap();
        assert_eq!(arm.name, "floating-todo_0.4.2-rc7_aarch64.dmg");
        assert_eq!(
            arm.download_url,
            "https://github.com/pisceskkk/floating-todo/releases/download/v0.4.2-rc7/floating-todo_0.4.2-rc7_aarch64.dmg"
        );

        let win = parse_expanded_assets_html(html, "v0.4.2-rc7", "windows-x86_64").unwrap();
        assert_eq!(win.name, "floating-todo_0.4.2-rc7_x64-setup.exe");
    }

    #[test]
    fn finds_macos_app_bundle_from_executable_path() {
        let exe = Path::new("/Applications/floating todo.app/Contents/MacOS/floating-todo");
        assert_eq!(
            find_app_bundle_path(exe),
            Some(PathBuf::from("/Applications/floating todo.app"))
        );
        let dev_exe = Path::new("/Users/sk/project/src-tauri/target/debug/floating-todo");
        assert_eq!(find_app_bundle_path(dev_exe), None);
    }

    #[test]
    fn encodes_windows_powershell_chinese_paths_as_utf16le_base64() {
        let script = build_nsis_relaunch_script(
            42,
            r"C:\Users\张三\AppData\Local\updates\setup.exe",
            r"C:\Program Files\floating todo\floating-todo.exe",
        );
        assert!(script.contains("张三"));
        let b64 = encode_powershell_utf16le_base64("abc");
        // "abc" in UTF-16LE is [0x61, 0x00, 0x62, 0x00, 0x63, 0x00] -> "YQBiAGMA"
        assert_eq!(b64, "YQBiAGMA");
    }
}
