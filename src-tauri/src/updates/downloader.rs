//! Streaming update package downloader with bounded size, non-blocking disk I/O,
//! SHA-256 verification, and RAII cleanup of partial downloads.

use sha2::{Digest, Sha256};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tauri::AppHandle;

use super::emit_progress;

const MAX_UPDATE_BYTES: u64 = 512 * 1024 * 1024;

struct TempFileGuard {
    path: PathBuf,
    armed: bool,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    fn defuse(&mut self) {
        self.armed = false;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// Removes stale partial or superseded installer artifacts before a new download.
fn cleanup_stale_updates(updates_dir: &Path) {
    let Ok(entries) = std::fs::read_dir(updates_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file() {
            let _ = std::fs::remove_file(path);
        }
    }
}

pub struct DownloadRequest<'a> {
    pub download_url: &'a str,
    pub updates_dir: &'a Path,
    pub asset_name: &'a str,
    pub target_version: &'a str,
    pub expected_size: Option<u64>,
    pub expected_sha256: Option<&'a str>,
}

pub async fn download_and_verify(
    app: &AppHandle,
    client: &reqwest::Client,
    req: DownloadRequest<'_>,
) -> Result<(PathBuf, u64), String> {
    let dir_clone = req.updates_dir.to_path_buf();
    tokio::task::spawn_blocking(move || {
        std::fs::create_dir_all(&dir_clone).map_err(|_| "无法创建更新缓存目录".to_string())?;
        cleanup_stale_updates(&dir_clone);
        Ok::<_, String>(())
    })
    .await
    .map_err(|_| "更新任务异常中断".to_string())??;

    let part_path = req.updates_dir.join(format!("{}.part", req.asset_name));
    let final_path = req.updates_dir.join(req.asset_name);
    let mut part_guard = TempFileGuard::new(part_path.clone());

    emit_progress(
        app,
        "downloading",
        0,
        req.expected_size,
        format!("正在连接并下载 {}…", req.target_version),
    );

    let mut response = client
        .get(req.download_url)
        .send()
        .await
        .map_err(|_| "下载更新失败，请检查网络后重试".to_string())?;
    if !response.status().is_success() {
        return Err(format!("下载更新失败（HTTP {}）", response.status()));
    }

    let total = response.content_length().or(req.expected_size);
    if let Some(size) = total {
        if size > MAX_UPDATE_BYTES {
            return Err("更新包体积超出允许限制".to_string());
        }
    }

    // Stream chunks over a bounded channel to a dedicated blocking file-writer + SHA-256 task.
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Vec<u8>>(8);
    let writer_path = part_path.clone();
    let writer_handle = tokio::task::spawn_blocking(move || -> Result<(String, u64), String> {
        let mut file =
            std::fs::File::create(&writer_path).map_err(|_| "无法写入临时更新文件".to_string())?;
        let mut hasher = Sha256::new();
        let mut written: u64 = 0;
        while let Some(chunk) = rx.blocking_recv() {
            written = written.saturating_add(chunk.len() as u64);
            if written > MAX_UPDATE_BYTES {
                return Err("更新包体积超出允许限制".to_string());
            }
            file.write_all(&chunk)
                .map_err(|_| "写入更新文件失败，请检查磁盘空间".to_string())?;
            hasher.update(&chunk);
        }
        file.flush()
            .map_err(|_| "写入更新文件失败".to_string())?;
        Ok((format!("{:x}", hasher.finalize()), written))
    });

    let mut downloaded: u64 = 0;
    let mut last_emit = Instant::now() - Duration::from_secs(1);
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "下载中断，请检查网络后重试".to_string())?
    {
        downloaded = downloaded.saturating_add(chunk.len() as u64);
        if downloaded > MAX_UPDATE_BYTES {
            drop(tx);
            let _ = writer_handle.await;
            return Err("更新包体积超出允许限制".to_string());
        }
        if tx.send(chunk.to_vec()).await.is_err() {
            break;
        }
        if last_emit.elapsed() >= Duration::from_millis(120) {
            last_emit = Instant::now();
            emit_progress(
                app,
                "downloading",
                downloaded,
                total,
                format!("正在下载新版本 {}…", req.target_version),
            );
        }
    }
    drop(tx);

    let (actual_sha, written) = writer_handle
        .await
        .map_err(|_| "写入更新任务异常中断".to_string())??;

    if written == 0 {
        return Err("下载的更新包为空，请重试".to_string());
    }

    emit_progress(
        app,
        "verifying",
        written,
        total.or(Some(written)),
        "正在校验安装包…",
    );

    if let Some(expected_sha) = req.expected_sha256 {
        if actual_sha != expected_sha {
            return Err("安装包校验失败（SHA-256 不匹配），请重试".to_string());
        }
    }

    let part_for_rename = part_path.clone();
    let final_for_rename = final_path.clone();
    tokio::task::spawn_blocking(move || {
        let _ = std::fs::remove_file(&final_for_rename);
        std::fs::rename(&part_for_rename, &final_for_rename)
            .map_err(|_| "保存安装包失败".to_string())
    })
    .await
    .map_err(|_| "保存安装包任务异常中断".to_string())??;

    part_guard.defuse();
    Ok((final_path, written))
}
