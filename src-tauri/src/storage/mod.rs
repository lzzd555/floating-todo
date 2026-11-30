//! Shared SQLite document storage, WAL-safe iOS App Group migration, widget refresh hooks,
//! and WebDAV sync transport.

pub mod webdav;

use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde_json::Value;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Manager};

pub const DB_FILENAME: &str = "todo-v3.sqlite3";

static INITIALIZED_DBS: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();

fn initialized_dbs() -> &'static Mutex<HashSet<PathBuf>> {
    INITIALIZED_DBS.get_or_init(|| Mutex::new(HashSet::new()))
}

/// Resolve the shared data directory for SQLite storage.
/// On iOS, prefers the cached App Group container so the main app and WidgetKit extension
/// share `todo-v3.sqlite3`, safely checkpointing and atomically migrating any legacy sandbox DB.
pub fn storage_dir(app: &AppHandle) -> Result<PathBuf, String> {
    #[cfg(target_os = "ios")]
    {
        if let Some(group_dir) = crate::ios_bridge::app_group_dir() {
            std::fs::create_dir_all(&group_dir).map_err(|e| e.to_string())?;
            let target_db = group_dir.join(DB_FILENAME);
            if !target_db.exists() {
                if let Ok(legacy_dir) = app.path().app_data_dir() {
                    let legacy_db = legacy_dir.join(DB_FILENAME);
                    if legacy_db.exists() {
                        let _ = migrate_sqlite_safely(&legacy_db, &target_db);
                    }
                }
            }
            return Ok(group_dir);
        }
    }
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// Flushes WAL frames on `source_db` before copying to a sibling temporary file and atomically
/// renaming into `target_db`, preventing WAL data loss or half-written target files.
#[cfg(any(target_os = "ios", test))]
fn migrate_sqlite_safely(source_db: &Path, target_db: &Path) -> Result<(), String> {
    if let Ok(src) = Connection::open(source_db) {
        let _ = src.busy_timeout(Duration::from_secs(5));
        let _ = src.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    }
    let temp_target = target_db.with_extension("sqlite3.migrating");
    let _ = std::fs::remove_file(&temp_target);
    if let Err(err) = std::fs::copy(source_db, &temp_target) {
        let _ = std::fs::remove_file(&temp_target);
        return Err(err.to_string());
    }
    if let Err(err) = std::fs::rename(&temp_target, target_db) {
        let _ = std::fs::remove_file(&temp_target);
        return Err(err.to_string());
    }
    Ok(())
}

pub fn storage_db_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(storage_dir(app)?.join(DB_FILENAME))
}

/// Platform hook invoked after local SQLite commits to refresh native Home Screen Widgets.
pub fn notify_widgets(app: &AppHandle) {
    let _ = app;
    #[cfg(target_os = "ios")]
    {
        crate::ios_bridge::reload_widgets();
    }
    #[cfg(target_os = "android")]
    {
        crate::android_bridge::notify_widgets();
    }
}

/// Opens an existing SQLite database for reading without running DDL or `journal_mode` writes.
/// Opens read-write first so SQLite WAL mode can map/create `-shm` across processes, falling
/// back to read-only if the directory is not writable.
pub fn open_read_connection(path: &Path) -> Result<Connection, String> {
    let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let db = match Connection::open_with_flags(path, flags) {
        Ok(conn) => conn,
        Err(_) => Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| e.to_string())?,
    };
    db.busy_timeout(Duration::from_secs(5))
        .map_err(|e| e.to_string())?;
    Ok(db)
}

/// Opens a writable SQLite connection with 5s busy timeout and runs one-time schema/WAL setup
/// per database path per process.
pub fn open_writable_connection(path: &Path) -> Result<Connection, String> {
    let db = Connection::open(path).map_err(|e| e.to_string())?;
    db.busy_timeout(Duration::from_secs(5))
        .map_err(|e| e.to_string())?;

    let needs_init = {
        let initialized = initialized_dbs()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        !initialized.contains(path)
    };
    if needs_init {
        initialize_connection(&db)?;
        let mut initialized = initialized_dbs()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        initialized.insert(path.to_path_buf());
    } else {
        db.execute_batch("PRAGMA synchronous=FULL;")
            .map_err(|e| e.to_string())?;
    }
    Ok(db)
}

pub fn checkpoint_wal_if_mobile(db: &Connection) {
    #[cfg(any(target_os = "ios", target_os = "android"))]
    {
        let _ = db.execute_batch("PRAGMA wal_checkpoint(PASSIVE);");
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        let _ = db;
    }
}

fn initialize_connection(db: &Connection) -> Result<(), String> {
    db.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
         CREATE TABLE IF NOT EXISTS document (id INTEGER PRIMARY KEY CHECK(id=1), json TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS revisions (id TEXT PRIMARY KEY, entity_key TEXT NOT NULL, json TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS outbox (revision_id TEXT PRIMARY KEY);
         DROP TABLE IF EXISTS migration_backup;",
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Synchronous helper for internal callers (e.g. `lan_start` inside `spawn_blocking`).
pub fn load_document_raw(app: &AppHandle) -> Result<Option<String>, String> {
    let path = storage_db_path(app)?;
    if !path.exists() {
        return Ok(None);
    }
    let db = open_read_connection(&path)?;
    match db
        .query_row("SELECT json FROM document WHERE id=1", [], |row| row.get(0))
        .optional()
    {
        Ok(val) => Ok(val),
        Err(rusqlite::Error::SqliteFailure(_, Some(msg))) if msg.contains("no such table") => {
            Ok(None)
        }
        Err(err) => Err(err.to_string()),
    }
}

#[tauri::command]
pub async fn storage_load(app: AppHandle) -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(move || load_document_raw(&app))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn storage_save(
    app: AppHandle,
    json: String,
    expected_generation: u64,
) -> Result<u64, String> {
    let app_for_io = app.clone();
    let (generation, revisions) = tokio::task::spawn_blocking(move || {
        let path = storage_db_path(&app_for_io)?;
        let mut db = open_writable_connection(&path)?;
        let result = save_document(&mut db, &json, expected_generation)?;
        checkpoint_wal_if_mobile(&db);
        Ok::<_, String>(result)
    })
    .await
    .map_err(|e| e.to_string())??;

    crate::lan::publish_revisions(&app, revisions);
    notify_widgets(&app);
    Ok(generation)
}

fn save_document(
    db: &mut Connection,
    json: &str,
    expected_generation: u64,
) -> Result<(u64, Vec<Value>), String> {
    let mut stored: Value = serde_json::from_str(json).map_err(|e| e.to_string())?;
    if stored["schemaVersion"] != 3 {
        return Err("不支持的数据版本".into());
    }
    if !stored["revisions"].is_array() {
        return Err("缺少版本记录".into());
    }
    if !stored["outbox"].is_array() {
        return Err("缺少上传队列".into());
    }

    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let existing: Option<String> = tx
        .query_row("SELECT json FROM document WHERE id=1", [], |row| row.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    let generation = if let Some(raw) = existing {
        let saved: Value =
            serde_json::from_str(&raw).map_err(|_| "数据库内容损坏，已停止写入")?;
        saved["localGeneration"].as_u64().unwrap_or(0)
    } else {
        0
    };
    if generation != expected_generation {
        return Err("另一个应用实例已修改数据，请关闭重复实例并重新打开应用".into());
    }

    let next_generation = generation + 1;
    stored["localGeneration"] = next_generation.into();
    let serialized = stored.to_string();
    tx.execute(
        "INSERT INTO document(id,json) VALUES(1,?1) ON CONFLICT(id) DO UPDATE SET json=excluded.json",
        [&serialized],
    )
    .map_err(|e| e.to_string())?;

    // Collect existing revision IDs so we only serialize & insert new revisions (O(delta) writes).
    let mut existing_ids: HashSet<String> = {
        let mut stmt = tx
            .prepare_cached("SELECT id FROM revisions")
            .map_err(|e| e.to_string())?;
        let iter = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        let mut set = HashSet::new();
        for item in iter {
            set.insert(item.map_err(|e| e.to_string())?);
        }
        set
    };

    let revisions = stored["revisions"].as_array().ok_or("缺少版本记录")?;
    {
        let mut insert_rev = tx
            .prepare_cached("INSERT OR IGNORE INTO revisions(id,entity_key,json) VALUES(?1,?2,?3)")
            .map_err(|e| e.to_string())?;
        for r in revisions {
            let id = r["revisionId"].as_str().ok_or("版本 ID 缺失")?;
            if existing_ids.insert(id.to_owned()) {
                let key = format!(
                    "{}:{}",
                    r["entityType"].as_str().unwrap_or(""),
                    r["entityId"].as_str().unwrap_or("")
                );
                insert_rev
                    .execute(params![id, key, r.to_string()])
                    .map_err(|e| e.to_string())?;
            }
        }
    }

    tx.execute("DELETE FROM outbox", [])
        .map_err(|e| e.to_string())?;
    {
        let outbox = stored["outbox"].as_array().ok_or("缺少上传队列")?;
        let mut insert_outbox = tx
            .prepare_cached("INSERT INTO outbox(revision_id) VALUES(?1)")
            .map_err(|e| e.to_string())?;
        for id in outbox {
            insert_outbox
                .execute([id.as_str().ok_or("上传队列格式不正确")?])
                .map_err(|e| e.to_string())?;
        }
    }

    tx.commit().map_err(|e| e.to_string())?;
    let revisions_out = match stored.get_mut("revisions").map(Value::take) {
        Some(Value::Array(arr)) => arr,
        _ => Vec::new(),
    };
    Ok((next_generation, revisions_out))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sqlite_commits_document_revisions_and_outbox_atomically() {
        let mut db = Connection::open_in_memory().unwrap();
        initialize_connection(&db).unwrap();
        let valid = serde_json::json!({
            "schemaVersion": 3,
            "revisions": [{"revisionId": "r1", "entityType": "task", "entityId": "a"}],
            "outbox": ["r1"]
        })
        .to_string();
        assert_eq!(save_document(&mut db, &valid, 0).unwrap().0, 1);

        let invalid =
            serde_json::json!({"schemaVersion": 3, "revisions": [], "outbox": [123]}).to_string();
        assert!(save_document(&mut db, &invalid, 1).is_err());

        let stored: String = db
            .query_row("SELECT json FROM document WHERE id=1", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&stored).unwrap()["localGeneration"],
            1
        );
        assert_eq!(
            db.query_row("SELECT revision_id FROM outbox", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            "r1"
        );
        assert!(save_document(&mut db, &valid, 0).is_err());
        let (gen, revs) = save_document(&mut db, &valid, 1).unwrap();
        assert_eq!(gen, 2);
        assert_eq!(revs.len(), 1);
    }

    #[test]
    fn safe_migration_flushes_wal_and_renames_atomically() {
        let dir = std::env::temp_dir().join(format!(
            "floating-todo-migrate-test-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("legacy.sqlite3");
        let dst = dir.join("group.sqlite3");

        {
            let mut db = open_writable_connection(&src).unwrap();
            let doc = serde_json::json!({
                "schemaVersion": 3,
                "revisions": [{"revisionId": "r-wal", "entityType": "memo", "entityId": "main"}],
                "outbox": []
            })
            .to_string();
            save_document(&mut db, &doc, 0).unwrap();
        }

        migrate_sqlite_safely(&src, &dst).unwrap();
        assert!(dst.exists());
        assert!(!dst.with_extension("sqlite3.migrating").exists());

        let migrated = open_read_connection(&dst).unwrap();
        let raw: String = migrated
            .query_row("SELECT json FROM document WHERE id=1", [], |r| r.get(0))
            .unwrap();
        assert!(raw.contains("r-wal"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
