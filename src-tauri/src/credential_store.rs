//! Cross-platform OS credential storage.
//!
//! - macOS / iOS: Apple Keychain (`keyring` `apple-native`)
//! - Windows: Windows Credential Manager (`keyring` `windows-native`)
//! - Linux: Kernel Keyutils (`keyring` `linux-native`)
//! - Android: Android KeyStore-backed `SharedPreferences` via `WidgetBridge` JNI, with
//!   automatic one-time migration and cleanup of any legacy plaintext `credentials.sqlite3`.

use tauri::AppHandle;

pub const SERVICE_WEBDAV: &str = "com.gaopengfei.floating-todo.webdav";
pub const SERVICE_LAN: &str = "com.gaopengfei.floating-todo";

pub enum GetError {
    NoEntry,
    Other(String),
}

pub fn set_password(
    app: &AppHandle,
    service: &str,
    account: &str,
    password: &str,
) -> Result<(), String> {
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        let entry = keyring::Entry::new(service, account)
            .map_err(|e| format!("无法访问系统凭据存储：{e}"))?;
        entry
            .set_password(password)
            .map_err(|e| format!("无法保存凭据：{e}"))
    }
    #[cfg(target_os = "android")]
    {
        android_store::set(app, service, account, password)
    }
}

pub fn get_password(app: &AppHandle, service: &str, account: &str) -> Result<String, GetError> {
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        let entry = keyring::Entry::new(service, account)
            .map_err(|e| GetError::Other(format!("无法访问系统凭据存储：{e}")))?;
        match entry.get_password() {
            Ok(v) => Ok(v),
            Err(keyring::Error::NoEntry) => Err(GetError::NoEntry),
            Err(e) => Err(GetError::Other(e.to_string())),
        }
    }
    #[cfg(target_os = "android")]
    {
        android_store::get(app, service, account)
    }
}

#[cfg(target_os = "android")]
mod android_store {
    use super::*;
    use rusqlite::{params, Connection, OptionalExtension};
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Duration;
    use tauri::Manager;

    static LEGACY_MIGRATED: AtomicBool = AtomicBool::new(false);

    fn legacy_db_path(app: &AppHandle) -> Result<PathBuf, String> {
        let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        Ok(dir.join("credentials.sqlite3"))
    }

    fn open_legacy_db(path: &std::path::Path) -> Result<Connection, String> {
        let conn = Connection::open(path).map_err(|e| e.to_string())?;
        conn.busy_timeout(Duration::from_secs(5))
            .map_err(|e| e.to_string())?;
        conn.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
             CREATE TABLE IF NOT EXISTS credentials (
               service TEXT NOT NULL,
               account TEXT NOT NULL,
               secret TEXT NOT NULL,
               PRIMARY KEY (service, account)
             );",
        )
        .map_err(|e| e.to_string())?;
        Ok(conn)
    }

    fn remove_sqlite_files(path: &std::path::Path) {
        let _ = std::fs::remove_file(path);
        let mut wal = path.as_os_str().to_os_string();
        wal.push("-wal");
        let _ = std::fs::remove_file(wal);
        let mut shm = path.as_os_str().to_os_string();
        shm.push("-shm");
        let _ = std::fs::remove_file(shm);
    }

    fn migrate_legacy_to_keystore(app: &AppHandle) {
        if LEGACY_MIGRATED.load(Ordering::Acquire) || !crate::android_bridge::is_initialized() {
            return;
        }
        let Ok(path) = legacy_db_path(app) else {
            return;
        };
        if !path.exists() {
            LEGACY_MIGRATED.store(true, Ordering::Release);
            return;
        }
        let rows: Vec<(String, String, String)> = match open_legacy_db(&path) {
            Ok(conn) => {
                let mut stmt = match conn.prepare("SELECT service, account, secret FROM credentials")
                {
                    Ok(s) => s,
                    Err(_) => return,
                };
                let collected = match stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))) {
                    Ok(iter) => iter.filter_map(Result::ok).collect(),
                    Err(_) => return,
                };
                collected
            }
            Err(_) => return,
        };

        let mut all_ok = true;
        for (service, account, secret) in rows {
            let already_present = matches!(
                crate::android_bridge::credential_get(&service, &account),
                Ok(Some(_))
            );
            if !already_present {
                match crate::android_bridge::credential_set(&service, &account, &secret) {
                    Ok(true) => {}
                    _ => all_ok = false,
                }
            }
        }
        if all_ok {
            remove_sqlite_files(&path);
            LEGACY_MIGRATED.store(true, Ordering::Release);
        }
    }

    pub fn set(
        app: &AppHandle,
        service: &str,
        account: &str,
        password: &str,
    ) -> Result<(), String> {
        if crate::android_bridge::is_initialized() {
            migrate_legacy_to_keystore(app);
            if crate::android_bridge::credential_set(service, account, password)? {
                return Ok(());
            }
            return Err("Android KeyStore 保存凭据失败".into());
        }
        let path = legacy_db_path(app)?;
        open_legacy_db(&path)?
            .execute(
                "INSERT INTO credentials(service, account, secret) VALUES (?1, ?2, ?3)
                 ON CONFLICT(service, account) DO UPDATE SET secret=excluded.secret",
                params![service, account, password],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn get(app: &AppHandle, service: &str, account: &str) -> Result<String, GetError> {
        if crate::android_bridge::is_initialized() {
            migrate_legacy_to_keystore(app);
            return match crate::android_bridge::credential_get(service, account) {
                Ok(Some(secret)) => Ok(secret),
                Ok(None) => Err(GetError::NoEntry),
                Err(e) => Err(GetError::Other(e)),
            };
        }
        let path = legacy_db_path(app).map_err(GetError::Other)?;
        if !path.exists() {
            return Err(GetError::NoEntry);
        }
        let conn = open_legacy_db(&path).map_err(GetError::Other)?;
        let secret: Option<String> = conn
            .query_row(
                "SELECT secret FROM credentials WHERE service=?1 AND account=?2",
                params![service, account],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| GetError::Other(e.to_string()))?;
        secret.ok_or(GetError::NoEntry)
    }
}
