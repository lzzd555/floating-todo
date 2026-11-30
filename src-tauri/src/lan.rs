//! Tauri command layer for LAN and Iroh cross-network sync.

use floating_todo_lan::{Node, Runtime, StartConfig, Vault, PORT};
use rusqlite::OptionalExtension;
use serde_json::Value;
use std::path::Path;
use std::sync::{Arc, Mutex};
#[cfg(target_os = "android")]
use std::sync::OnceLock;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::credential_store::{self, GetError, SERVICE_LAN};

#[derive(Default)]
pub struct LanState {
    node: Mutex<Option<Node>>,
    runtime: tokio::sync::Mutex<Option<Runtime>>,
}

#[cfg(target_os = "android")]
static ACTIVE_NODE: OnceLock<Mutex<Option<Node>>> = OnceLock::new();

#[cfg(target_os = "android")]
fn active_node_slot() -> &'static Mutex<Option<Node>> {
    ACTIVE_NODE.get_or_init(|| Mutex::new(None))
}

fn set_active_node(state: &LanState, next: Option<Node>) {
    #[cfg(target_os = "android")]
    {
        *active_node_slot().lock().unwrap_or_else(|e| e.into_inner()) = next.clone();
    }
    *state.node.lock().unwrap_or_else(|e| e.into_inner()) = next;
}

fn node(state: &LanState) -> Result<Node, String> {
    state
        .node
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
        .ok_or_else(|| "请先开启局域网同步".into())
}

/// Publishes already-parsed revisions directly after a durable SQLite commit (avoids double JSON parse).
pub fn publish_revisions(app: &AppHandle, revisions: Vec<Value>) {
    if let Some(state) = app.try_state::<LanState>() {
        if let Ok(n) = node(&state) {
            let _ = n.publish(revisions);
        }
    }
}

/// Publishes revisions from contexts without an `AppHandle` (such as Android widget JNI toggles).
#[cfg(target_os = "android")]
pub fn publish_revisions_if_running(revisions: Vec<Value>) {
    if let Some(n) = active_node_slot()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
    {
        let _ = n.publish(revisions);
    }
}

/// Gracefully flushes pending outbound pushes and shuts down the active LAN/Iroh runtime
/// so sockets and mDNS release cleanly before exit.
#[cfg(desktop)]
pub async fn shutdown(app: &AppHandle) {
    if let Some(state) = app.try_state::<LanState>() {
        if let Ok(active) = node(&state) {
            active.flush_outbound().await;
        }
        let mut guard = state.runtime.lock().await;
        set_active_node(&state, None);
        if let Some(runtime) = guard.take() {
            runtime.shutdown().await;
        }
    }
}

/// Use the user-facing computer/device name on each platform.
#[tauri::command]
pub async fn lan_device_name() -> String {
    #[cfg(target_os = "macos")]
    {
        let mut command = tokio::process::Command::new("/usr/sbin/scutil");
        command.args(["--get", "ComputerName"]).kill_on_drop(true);
        if let Ok(Ok(output)) =
            tokio::time::timeout(std::time::Duration::from_secs(2), command.output()).await
        {
            if output.status.success() {
                let name = String::from_utf8_lossy(&output.stdout).trim().to_owned();
                if !name.is_empty() {
                    return name.chars().take(40).collect();
                }
            }
        }
    }
    #[cfg(target_os = "ios")]
    {
        return "iPhone".into();
    }
    #[cfg(target_os = "android")]
    {
        if let Some(model) = crate::android_bridge::device_model() {
            return model.chars().take(40).collect();
        }
        return "Android".into();
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        for key in ["COMPUTERNAME", "HOSTNAME"] {
            if let Ok(name) = std::env::var(key) {
                let name = name.trim();
                if !name.is_empty() {
                    return name.chars().take(40).collect();
                }
            }
        }
        #[cfg(target_os = "linux")]
        if let Ok(name) = std::fs::read_to_string("/etc/hostname") {
            let name = name.trim();
            if !name.is_empty() {
                return name.chars().take(40).collect();
            }
        }
        "floating todo".into()
    }
}

#[tauri::command]
pub async fn lan_start(
    app: AppHandle,
    state: State<'_, LanState>,
    name: String,
    iroh_enabled: Option<bool>,
    relay_url: Option<String>,
) -> Result<Value, String> {
    let iroh_enabled = iroh_enabled.unwrap_or(true);
    let normalized_relay = relay_url
        .map(|s| s.trim().trim_end_matches('/').to_owned())
        .filter(|s| !s.is_empty());

    let mut guard = state.runtime.lock().await;
    if let Some(r) = guard.as_ref() {
        let current = r.node.status();
        let same_name = current["name"].as_str() == Some(name.as_str());
        let same_iroh = current["iroh"]["enabled"].as_bool() == Some(iroh_enabled);
        let current_relay = current["iroh"]["relayUrl"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        if same_name && same_iroh && current_relay == normalized_relay {
            return Ok(current);
        }
        set_active_node(&state, None);
        if let Some(old_runtime) = guard.take() {
            old_runtime.shutdown().await;
        }
    }

    let app_for_io = app.clone();
    let (id, vault, revisions, key, path) = tokio::task::spawn_blocking(move || {
        let raw = crate::storage::load_document_raw(&app_for_io)?.ok_or("请先保存本地数据")?;
        let doc: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
        let id = doc["deviceId"].as_str().ok_or("缺少设备 ID")?.to_owned();
        let revisions = doc["revisions"].as_array().ok_or("缺少版本记录")?.clone();
        let account = format!("lan-{id}");

        let data_dir = app_for_io
            .path()
            .app_data_dir()
            .map_err(|e| e.to_string())?;
        std::fs::create_dir_all(&data_dir).map_err(|e| e.to_string())?;
        let path = data_dir.join("lan-vault.sqlite3");

        let db = vault_db(&path)?;
        let encrypted: Option<String> = db
            .query_row("SELECT value FROM vault WHERE id=1", [], |r| r.get(0))
            .optional()
            .map_err(|e| e.to_string())?;
        let key = match credential_store::get_password(&app_for_io, SERVICE_LAN, &account) {
            Ok(value) => value,
            Err(GetError::NoEntry) if encrypted.is_none() => {
                let key = floating_todo_lan::storage_key();
                credential_store::set_password(&app_for_io, SERVICE_LAN, &account, &key)?;
                key
            }
            Err(GetError::NoEntry) => {
                return Err("读取系统配对密钥失败：未找到配对密钥".into())
            }
            Err(GetError::Other(e)) => return Err(format!("读取系统配对密钥失败：{e}")),
        };
        let vault = if let Some(value) = encrypted {
            serde_json::from_str::<Vault>(&floating_todo_lan::decrypt_vault(&key, &id, &value)?)
                .map_err(|_| "配对凭据损坏")?
        } else {
            let fresh = Vault::default();
            let encoded = serde_json::to_string(&fresh).map_err(|e| e.to_string())?;
            let sealed = floating_todo_lan::encrypt_vault(&key, &id, &encoded)?;
            db.execute(
                "INSERT INTO vault (id,value) VALUES (1,?1) ON CONFLICT(id) DO UPDATE SET value=excluded.value",
                [sealed],
            )
            .map_err(|e| e.to_string())?;
            fresh
        };
        Ok::<_, String>((id, vault, revisions, key, path))
    })
    .await
    .map_err(|e| e.to_string())??;

    let owner = id.clone();
    let save = Arc::new(move |value: &str| {
        let encrypted = floating_todo_lan::encrypt_vault(&key, &owner, value)?;
        vault_db(&path)?
            .execute(
                "INSERT INTO vault (id,value) VALUES (1,?1) ON CONFLICT(id) DO UPDATE SET value=excluded.value",
                [encrypted],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    });

    let mut runtime = Node::start_with_config(
        id,
        name,
        vault,
        save,
        StartConfig {
            port: PORT,
            discovery: true,
            iroh_enabled,
            relay_url: normalized_relay,
        },
    )
    .await?;

    let events = app.clone();
    runtime.on_change(Arc::new(move || {
        let _ = events.emit("lan-changed", ());
    }));
    runtime.node.publish(revisions)?;
    let status = runtime.node.status();
    set_active_node(&state, Some(runtime.node.clone()));
    *guard = Some(runtime);
    Ok(status)
}

#[tauri::command]
pub async fn lan_stop(state: State<'_, LanState>) -> Result<(), String> {
    if let Ok(active) = node(&state) {
        active.flush_outbound().await;
    }
    let mut guard = state.runtime.lock().await;
    set_active_node(&state, None);
    if let Some(runtime) = guard.take() {
        runtime.shutdown().await;
    }
    Ok(())
}

#[tauri::command]
pub fn lan_status(state: State<'_, LanState>) -> Result<Value, String> {
    Ok(node(&state).map(|n| n.status()).unwrap_or_else(|_| {
        serde_json::json!({
            "enabled": false,
            "id": "",
            "name": "",
            "port": 0,
            "peers": [],
            "candidates": [],
            "iroh": {
                "enabled": false,
                "endpointId": "",
                "address": "",
                "relayUrl": "",
                "homeRelay": ""
            }
        })
    }))
}

#[tauri::command]
pub fn lan_codes(state: State<'_, LanState>) -> Result<Value, String> {
    Ok(node(&state)?.codes())
}

#[tauri::command]
pub fn lan_rotate(state: State<'_, LanState>, fixed: bool) -> Result<Value, String> {
    node(&state)?.rotate(fixed)
}

#[tauri::command]
pub fn lan_revoke(state: State<'_, LanState>, id: String) -> Result<(), String> {
    node(&state)?.revoke(&id)
}

#[tauri::command]
pub async fn lan_discover(state: State<'_, LanState>, url: String) -> Result<Value, String> {
    let n = node(&state)?;
    n.discover(&url, "manual").await?;
    Ok(n.status())
}

#[tauri::command]
pub async fn lan_pair(
    state: State<'_, LanState>,
    url: String,
    mode: String,
    code: String,
) -> Result<(), String> {
    node(&state)?.pair(&url, &mode, &code).await
}

#[tauri::command]
pub async fn lan_pull(state: State<'_, LanState>) -> Result<Vec<Value>, String> {
    node(&state)?.pull().await
}

#[tauri::command]
pub fn lan_poll(state: State<'_, LanState>) -> Result<(), String> {
    node(&state)?.request_poll();
    Ok(())
}

fn vault_db(path: &Path) -> Result<rusqlite::Connection, String> {
    let db = rusqlite::Connection::open(path).map_err(|e| e.to_string())?;
    db.busy_timeout(std::time::Duration::from_secs(3))
        .map_err(|e| e.to_string())?;
    db.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
         CREATE TABLE IF NOT EXISTS vault(id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);",
    )
    .map_err(|e| e.to_string())?;
    Ok(db)
}
