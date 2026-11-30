//! Peer discovery (best-effort mDNS, candidate refresh, and desktop Tailscale CLI probing).

use mdns_sd::{ServiceDaemon, ServiceEvent, ServiceInfo};
use serde_json::json;
use std::collections::HashMap;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
use std::time::Duration;
use tokio::task::JoinHandle;

use crate::crypto::{field, now, valid_id, PROTOCOL};
use crate::state::Candidate;
use crate::transport::{endpoint, Result};
use crate::Node;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
use crate::PORT;

pub(crate) const SERVICE: &str = "_floatingtodo._tcp.local.";

/// Best-effort mDNS registration and browsing. Failures degrade gracefully so Iroh,
/// Tailscale, and manual LAN IP sync keep working on restricted networks or iOS/Android.
pub(crate) fn start_mdns(node: &Node, port: u16) -> Option<(ServiceDaemon, JoinHandle<()>)> {
    let daemon = ServiceDaemon::new().ok()?;
    if daemon.disable_interface(mdns_sd::IfKind::IPv6).is_err() {
        let _ = daemon.shutdown();
        return None;
    }
    let id = node.id.as_str();
    let info = match ServiceInfo::new(
        SERVICE,
        id,
        &format!("todo-{id}.local."),
        "",
        port,
        [("protocol", PROTOCOL), ("id", id)].as_slice(),
    ) {
        Ok(info) => info.enable_addr_auto(),
        Err(_) => {
            let _ = daemon.shutdown();
            return None;
        }
    };
    if daemon.register(info).is_err() {
        let _ = daemon.shutdown();
        return None;
    }
    let receiver = match daemon.browse(SERVICE) {
        Ok(rx) => rx,
        Err(_) => {
            let _ = daemon.shutdown();
            return None;
        }
    };
    let n = node.clone();
    let task = tokio::spawn(async move {
        let mut probed: HashMap<String, u64> = HashMap::new();
        while let Ok(event) = receiver.recv_async().await {
            if let ServiceEvent::ServiceResolved(info) = event {
                if info.get_property_val_str("id") == Some(n.id.as_str()) {
                    continue;
                }
                for ip in info.get_addresses_v4() {
                    let url = format!("http://{ip}:{}", info.get_port());
                    probed.retain(|_, t| now().saturating_sub(*t) < 20_000);
                    if probed.contains_key(&url) || probed.len() >= 128 {
                        continue;
                    }
                    probed.insert(url.clone(), now());
                    let _ = n.discover(&url, "mdns").await;
                }
            }
        }
    });
    Some((daemon, task))
}

impl Node {
    pub async fn discover(&self, url: &str, source: &str) -> Result<()> {
        if !self.lock_data().enabled {
            return Err("同步已关闭".into());
        }
        let url = endpoint(url)?;
        let h = self.request(&url, "/hello", None).await?;
        let id = field(&h, "id")?.to_owned();
        if h["protocol"] != PROTOCOL || !valid_id(&id) {
            return Err("不支持的设备协议".into());
        }
        if self.id == id {
            return Ok(());
        }
        let (peer, has_failures) = {
            let d = self.lock_data();
            let peer = d.vault.peers.get(&id).cloned();
            let failed = d.health.get(&id).is_some_and(|h| h.failures > 0);
            (peer, failed)
        };
        if let Some(mut p) = peer {
            if p.url != url || has_failures {
                let previous_url = p.url.clone();
                if previous_url != url {
                    // Preserve cross-network iroh:// fallback when roaming onto LAN (and vice versa).
                    let previous_is_iroh = previous_url.starts_with("iroh://");
                    let next_is_iroh = url.starts_with("iroh://");
                    if previous_is_iroh != next_is_iroh {
                        p.fallback_url = Some(previous_url);
                    }
                }
                p.url = url.clone();
                self.rpc(&p, json!({"op": "status"})).await?;
                let updated = self.update_peer_if_key_matches(p)?;
                if updated {
                    self.lock_data().health.remove(&id);
                    self.changed.notify_one();
                }
            }
        }
        let mut d = self.lock_data();
        d.candidates
            .retain(|_, c| now().saturating_sub(c.seen) < 120_000);
        if d.candidates.len() < 64 || d.candidates.contains_key(&id) {
            d.candidates.insert(
                id.clone(),
                Candidate {
                    id,
                    name: field(&h, "name")?.chars().take(40).collect(),
                    url,
                    source: source.into(),
                    seen: now(),
                },
            );
        }
        Ok(())
    }

    pub(crate) async fn refresh_candidates(&self) {
        let candidates = self
            .lock_data()
            .candidates
            .values()
            .cloned()
            .collect::<Vec<_>>();
        for chunk in candidates.chunks(4) {
            let mut tasks = Vec::new();
            for c in chunk {
                let n = self.clone();
                let c = c.clone();
                tasks.push(tokio::spawn(async move {
                    let _ = n.discover(&c.url, &c.source).await;
                }));
            }
            for task in tasks {
                let _ = task.await;
            }
        }
    }

    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    pub(crate) async fn tailscale(&self) {
        #[cfg(target_os = "macos")]
        let executables: &[&str] = &[
            "tailscale",
            "/opt/homebrew/bin/tailscale",
            "/usr/local/bin/tailscale",
            "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        ];
        #[cfg(target_os = "windows")]
        let executables: &[&str] = &["tailscale", r"C:\Program Files\Tailscale\tailscale.exe"];
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        let executables: &[&str] = &["tailscale", "/usr/bin/tailscale", "/usr/local/bin/tailscale"];

        let mut output = None;
        for path in executables {
            let mut command = tokio::process::Command::new(path);
            command.args(["status", "--json"]).kill_on_drop(true);
            #[cfg(target_os = "windows")]
            command.creation_flags(0x08000000); // CREATE_NO_WINDOW for background discovery.
            match tokio::time::timeout(Duration::from_secs(4), command.output()).await {
                Ok(Ok(out)) if out.status.success() => {
                    output = Some(out);
                    break;
                }
                Ok(Err(e)) if e.kind() == std::io::ErrorKind::NotFound => continue,
                _ => break,
            }
        }
        if let Some(out) = output {
            if out.stdout.len() > 512 * 1024 {
                return;
            }
            if let Ok(v) = serde_json::from_slice::<serde_json::Value>(&out.stdout) {
                if let Some(peers) = v["Peer"].as_object() {
                    let mut urls: Vec<_> = peers
                        .values()
                        .filter(|p| p["Online"] == true)
                        .filter_map(|p| {
                            p["TailscaleIPs"]
                                .as_array()?
                                .iter()
                                .filter_map(serde_json::Value::as_str)
                                .find(|s| !s.contains(':'))
                                .map(|ip| format!("http://{ip}:{PORT}"))
                        })
                        .collect();
                    if !urls.is_empty() {
                        let mut d = self.lock_data();
                        let offset = d.discovery_cursor % urls.len();
                        urls.rotate_left(offset);
                        d.discovery_cursor = (offset + 32) % urls.len();
                        urls.truncate(32);
                    }
                    for chunk in urls.chunks(4) {
                        let mut tasks = Vec::new();
                        for url in chunk {
                            let n = self.clone();
                            let url = url.clone();
                            tasks.push(tokio::spawn(async move {
                                let _ = n.discover(&url, "tailscale").await;
                            }));
                        }
                        for t in tasks {
                            let _ = t.await;
                        }
                    }
                }
            }
        }
    }

    #[cfg(any(target_os = "ios", target_os = "android"))]
    pub(crate) async fn tailscale(&self) {}
}
