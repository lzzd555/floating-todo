//! Native LAN and cross-network (Iroh) transport. Only explicit short-code pairing grants read access.
//! Revisions are published after the application's durable single-writer commit.

mod crypto;
mod discovery;
pub mod iroh_transport;
mod pairing;
mod server;
mod state;
mod sync;
pub mod transport;

use mdns_sd::ServiceDaemon;
use serde_json::{json, Value};
use std::{
    net::Ipv4Addr,
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};
use tokio::task::JoinHandle;

pub use crypto::{decrypt_vault, encrypt_vault, storage_key};
pub use iroh_transport::IrohRelayOption;
pub use state::Vault;
pub use transport::{
    endpoint, parse_endpoint, parse_relay_url, HttpTransport, PeerEndpoint, Transport,
    TransportRouter, MAX_BODY,
};

use crypto::{now, valid_id};
use iroh_transport::{load_or_generate_secret, IrohTransport};
use state::{lock_unpoisoned, Data, Peer, RemoteOrigin, Save};
use transport::Result;

pub const PORT: u16 = 47831;

#[derive(Clone, Debug)]
pub struct StartConfig {
    pub port: u16,
    pub discovery: bool,
    pub iroh_enabled: bool,
    pub relay_url: Option<String>,
    #[cfg(test)]
    pub iroh_local_only: bool,
}

impl Default for StartConfig {
    fn default() -> Self {
        Self {
            port: PORT,
            discovery: true,
            iroh_enabled: true,
            relay_url: None,
            #[cfg(test)]
            iroh_local_only: false,
        }
    }
}

#[derive(Clone)]
pub struct Node {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) data: Arc<Mutex<Data>>,
    persist_lock: Arc<Mutex<()>>,
    save: Save,
    transport: TransportRouter,
    pub(crate) iroh: Option<Arc<IrohTransport>>,
    pub(crate) port: u16,
    pub(crate) permits: Arc<tokio::sync::Semaphore>,
    pub(crate) outbound_ready: Arc<tokio::sync::Notify>,
    pub(crate) changed: Arc<tokio::sync::Notify>,
}

pub struct Runtime {
    pub node: Node,
    http_shutdown: Option<tokio::sync::oneshot::Sender<()>>,
    http_task: Option<JoinHandle<()>>,
    tasks: Vec<JoinHandle<()>>,
    mdns: Option<ServiceDaemon>,
}

impl Runtime {
    pub fn on_change(&mut self, callback: Arc<dyn Fn() + Send + Sync>) {
        let changed = self.node.changed.clone();
        self.tasks.push(tokio::spawn(async move {
            loop {
                changed.notified().await;
                callback();
            }
        }));
    }

    /// Gracefully stops the HTTP listener, background tasks, mDNS daemon, and Iroh endpoint
    /// so the listening TCP port is released before returning.
    pub async fn shutdown(mut self) {
        self.node.lock_data().enabled = false;
        if let Some(tx) = self.http_shutdown.take() {
            let _ = tx.send(());
        }
        for task in self.tasks.drain(..) {
            task.abort();
        }
        if let Some(http_task) = self.http_task.take() {
            let _ = tokio::time::timeout(Duration::from_secs(2), http_task).await;
        }
        if let Some(iroh) = &self.node.iroh {
            let _ = tokio::time::timeout(Duration::from_secs(2), iroh.close()).await;
        }
        if let Some(mdns) = self.mdns.take() {
            let _ = tokio::task::spawn_blocking(move || {
                let _ = mdns.shutdown();
            })
            .await;
        }
    }
}

impl Drop for Runtime {
    fn drop(&mut self) {
        self.node.lock_data().enabled = false;
        if let Some(tx) = self.http_shutdown.take() {
            let _ = tx.send(());
        }
        if let Some(http_task) = self.http_task.take() {
            http_task.abort();
        }
        for task in &self.tasks {
            task.abort();
        }
        if let Some(m) = self.mdns.take() {
            let _ = m.shutdown();
        }
        if let Some(iroh) = &self.node.iroh {
            iroh.close_in_background();
        }
    }
}

impl Node {
    pub(crate) fn lock_data(&self) -> MutexGuard<'_, Data> {
        lock_unpoisoned(&self.data)
    }

    /// Serializes vault mutations through `persist_lock` -> `data` while running blocking
    /// persistence callbacks completely outside the `data` mutex.
    pub(crate) fn mutate_vault<F>(&self, mutate: F) -> Result<()>
    where
        F: FnOnce(&Data, &mut Vault) -> Result<()>,
    {
        let _persist_guard = lock_unpoisoned(&self.persist_lock);
        let next_vault = {
            let d = self.lock_data();
            let mut vault = d.vault.clone();
            mutate(&d, &mut vault)?;
            vault
        };
        let encoded = serde_json::to_string(&next_vault).map_err(|e| e.to_string())?;
        (self.save)(&encoded)?;
        self.lock_data().vault = next_vault;
        Ok(())
    }

    pub(crate) fn put_peer(&self, peer: Peer) -> Result<()> {
        let peer_id = peer.id.clone();
        self.mutate_vault(|d, vault| {
            if !d.enabled {
                return Err("同步已关闭".into());
            }
            if vault.peers.len() >= 16 && !vault.peers.contains_key(&peer.id) {
                return Err("最多配对 16 台设备".into());
            }
            vault.peers.insert(peer.id.clone(), peer);
            Ok(())
        })?;
        self.lock_data().dirty.insert(peer_id);
        Ok(())
    }

    pub(crate) fn update_peer_if_key_matches(&self, peer: Peer) -> Result<bool> {
        let peer_id = peer.id.clone();
        let mut updated = false;
        self.mutate_vault(|d, vault| {
            if !d.enabled {
                return Err("同步已关闭".into());
            }
            if vault.peers.get(&peer_id).map(|x| &x.key) == Some(&peer.key) {
                vault.peers.insert(peer_id.clone(), peer);
                updated = true;
            }
            Ok(())
        })?;
        if updated {
            self.lock_data().dirty.insert(peer_id);
        }
        Ok(updated)
    }

    pub(crate) fn charge_attempt(&self) -> Result<()> {
        self.mutate_vault(|d, vault| {
            if !d.enabled {
                return Err("同步已关闭".into());
            }
            vault.attempts.retain(|t| now().saturating_sub(*t) < 60_000);
            if vault.attempts.len() >= 5 {
                return Err("配对尝试过多，请一分钟后重试".into());
            }
            vault.attempts.push(now());
            Ok(())
        })
    }

    pub(crate) async fn request(&self, url: &str, path: &str, body: Option<Value>) -> Result<Value> {
        self.transport.request(url, path, body).await
    }

    pub async fn start(
        id: String,
        name: String,
        vault: Vault,
        save: Save,
        port: u16,
        discovery: bool,
    ) -> Result<Runtime> {
        Self::start_with_config(
            id,
            name,
            vault,
            save,
            StartConfig {
                port,
                discovery,
                iroh_enabled: false,
                relay_url: None,
                #[cfg(test)]
                iroh_local_only: false,
            },
        )
        .await
    }

    pub async fn start_with_config(
        id: String,
        name: String,
        mut vault: Vault,
        save: Save,
        config: StartConfig,
    ) -> Result<Runtime> {
        if !valid_id(&id) {
            return Err("无效设备标识".into());
        }
        let listener = tokio::net::TcpListener::bind((Ipv4Addr::UNSPECIFIED, config.port))
            .await
            .map_err(|e| format!("监听失败：{e}"))?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let http_transport: Arc<dyn Transport> = Arc::new(HttpTransport::new()?);
        let mut transports: Vec<Arc<dyn Transport>> = vec![http_transport];
        let iroh = if config.iroh_enabled {
            let had_secret = vault.iroh_secret.as_deref().is_some_and(|s| !s.is_empty());
            let (secret_key, encoded) = load_or_generate_secret(vault.iroh_secret.as_deref())?;
            if !had_secret {
                vault.iroh_secret = Some(encoded);
                (save)(&serde_json::to_string(&vault).map_err(|e| e.to_string())?)?;
            }
            let relay_opt = if let Some(raw) = config
                .relay_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                IrohRelayOption::Custom(parse_relay_url(raw)?)
            } else {
                #[cfg(test)]
                {
                    if config.iroh_local_only {
                        IrohRelayOption::LocalOnly
                    } else {
                        IrohRelayOption::DefaultPublic
                    }
                }
                #[cfg(not(test))]
                {
                    IrohRelayOption::DefaultPublic
                }
            };
            let transport = IrohTransport::bind(secret_key, relay_opt).await?;
            transports.push(transport.clone());
            Some(transport)
        } else {
            None
        };

        let clamped_name: String = name.chars().take(40).collect();
        let node = Self {
            id: id.clone(),
            name: clamped_name.clone(),
            data: Arc::new(Mutex::new(Data::new(id, clamped_name, vault))),
            persist_lock: Arc::new(Mutex::new(())),
            save,
            transport: TransportRouter::new(transports),
            iroh: iroh.clone(),
            port,
            permits: Arc::new(tokio::sync::Semaphore::new(8)),
            outbound_ready: Arc::new(tokio::sync::Notify::new()),
            changed: Arc::new(tokio::sync::Notify::new()),
        };
        node.publish(vec![])?;

        let router = server::build_router(node.clone());
        let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
        let http_task = tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                router.into_make_service_with_connect_info::<std::net::SocketAddr>(),
            )
            .with_graceful_shutdown(async move {
                let _ = shutdown_rx.await;
            })
            .await;
        });

        let mut runtime = Runtime {
            node: node.clone(),
            http_shutdown: Some(shutdown_tx),
            http_task: Some(http_task),
            tasks: Vec::new(),
            mdns: None,
        };

        if let Some(iroh_transport) = iroh {
            let handler_node = node.clone();
            let iroh_task = iroh_transport.spawn_server(
                node.permits.clone(),
                Arc::new(move |remote_id, path, body| {
                    handler_node.handle_rpc(RemoteOrigin::Iroh(remote_id), &path, body)
                }),
            );
            runtime.tasks.push(iroh_task);
        }

        let notifications = node.clone();
        runtime.tasks.push(tokio::spawn(async move {
            loop {
                notifications.outbound_ready.notified().await;
                tokio::time::sleep(Duration::from_millis(250)).await;
                notifications.send_notifications().await;
            }
        }));

        if config.discovery {
            if let Some((daemon, mdns_task)) = discovery::start_mdns(&node, port) {
                runtime.mdns = Some(daemon);
                runtime.tasks.push(mdns_task);
            }
            let n = node.clone();
            runtime.tasks.push(tokio::spawn(async move {
                loop {
                    n.refresh_candidates().await;
                    n.tailscale().await;
                    tokio::time::sleep(Duration::from_secs(30)).await;
                }
            }));
        }

        Ok(runtime)
    }

    pub fn status(&self) -> Value {
        let mut d = self.lock_data();
        d.candidates
            .retain(|_, c| now().saturating_sub(c.seen) < 120_000);
        let iroh_status = if let Some(iroh) = &self.iroh {
            json!({
                "enabled": true,
                "endpointId": iroh.endpoint_id().to_string(),
                "address": iroh.share_address(),
                "relayUrl": iroh
                    .custom_relay_url()
                    .map(|u| u.as_str().trim_end_matches('/').to_owned())
                    .unwrap_or_default(),
                "homeRelay": iroh.home_relay().unwrap_or_default(),
            })
        } else {
            json!({
                "enabled": false,
                "endpointId": "",
                "address": "",
                "relayUrl": "",
                "homeRelay": "",
            })
        };
        json!({
            "enabled": d.enabled,
            "id": d.id,
            "name": d.name,
            "port": self.port,
            "iroh": iroh_status,
            "candidates": d.candidates.values().collect::<Vec<_>>(),
            "peers": d.vault.peers.values().map(|p| {
                let h = d.health.get(&p.id);
                json!({
                    "id": p.id,
                    "name": p.name,
                    "url": p.url,
                    "error": h.map(|x| x.error.clone()).unwrap_or_default(),
                    "lastSuccess": h.map(|x| x.last_success).unwrap_or(0)
                })
            }).collect::<Vec<_>>()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::{context, proof, seal, unseal};
    use spake2::{Ed25519Group, Identity, Password, Spake2};
    use std::collections::BTreeSet;
    use uuid::Uuid;

    async fn device() -> Runtime {
        Node::start(
            Uuid::new_v4().to_string(),
            "test".into(),
            Vault::default(),
            Arc::new(|_| Ok(())),
            0,
            false,
        )
        .await
        .unwrap()
    }
    fn url(r: &Runtime) -> String {
        format!("http://127.0.0.1:{}", r.node.port)
    }
    fn record(id: usize) -> Value {
        json!({"revisionId": format!("revision-{id:06}"), "payload": {"text": format!("record {id}")}})
    }
    async fn pair(a: &Runtime, b: &Runtime, mode: &str) {
        let code = b.node.codes()[mode].as_str().unwrap().to_string();
        a.node.pair(&url(b), mode, &code).await.unwrap();
    }

    #[tokio::test]
    async fn pairing_encryption_pagination_relay_and_revoke() {
        let a = device().await;
        let b = device().await;
        let c = device().await;
        pair(&a, &b, "dynamic").await;
        pair(&b, &c, "fixed").await;
        a.node.publish((0..305).map(record).collect()).unwrap();
        for _ in 0..4 {
            let received = b.node.pull().await.unwrap();
            let mut records = b
                .node
                .lock_data()
                .revisions
                .values()
                .cloned()
                .collect::<Vec<_>>();
            records.extend(received);
            b.node.publish(records).unwrap();
        }
        assert_eq!(b.node.lock_data().revisions.len(), 305);
        for _ in 0..4 {
            let received = c.node.pull().await.unwrap();
            let mut records = c
                .node
                .lock_data()
                .revisions
                .values()
                .cloned()
                .collect::<Vec<_>>();
            records.extend(received);
            c.node.publish(records).unwrap();
        }
        assert_eq!(a.node.lock_data().root, c.node.lock_data().root);
        let aid = a.node.status()["id"].as_str().unwrap().to_owned();
        b.node.revoke(&aid).unwrap();
        let peer = a
            .node
            .lock_data()
            .vault
            .peers
            .values()
            .next()
            .unwrap()
            .clone();
        assert!(a.node.rpc(&peer, json!({"op": "status"})).await.is_err());
    }

    #[tokio::test]
    async fn wrong_codes_rate_limit_and_restart_credentials() {
        let saved = Arc::new(Mutex::new(String::new()));
        let copy = saved.clone();
        let b = Node::start(
            Uuid::new_v4().to_string(),
            "b".into(),
            Vault::default(),
            Arc::new(move |v| {
                *copy.lock().unwrap() = v.into();
                Ok(())
            }),
            0,
            false,
        )
        .await
        .unwrap();
        let a = device().await;
        let fixed = b.node.codes()["fixed"].as_str().unwrap().to_string();
        let wrong = if fixed == "00000000" {
            "11111111"
        } else {
            "00000000"
        };
        for _ in 0..5 {
            assert!(a.node.pair(&url(&b), "fixed", wrong).await.is_err());
        }
        assert!(a.node.pair(&url(&b), "fixed", &fixed).await.is_err());
        let vault: Vault = serde_json::from_str(&saved.lock().unwrap()).unwrap();
        assert_eq!(vault.attempts.len(), 5);
        assert_eq!(vault.fixed, fixed);
        let id = b.node.status()["id"].as_str().unwrap().to_string();
        b.shutdown().await;
        let restarted = Node::start(id, "b".into(), vault, Arc::new(|_| Ok(())), 0, false)
            .await
            .unwrap();
        assert!(a
            .node
            .pair(&url(&restarted), "fixed", &fixed)
            .await
            .is_err());
    }

    #[tokio::test]
    async fn notifications_reach_every_neighbor_exclude_sources_and_coalesce() {
        let hub = device().await;
        let a = device().await;
        let b = device().await;
        let c = device().await;
        for peer in [&a, &b, &c] {
            pair(&hub, peer, "fixed").await;
        }
        for peer in [&a, &b, &c] {
            peer.node.lock_data().dirty.clear();
        }
        hub.node.publish(vec![record(1)]).unwrap();
        hub.node.publish(vec![record(1), record(2)]).unwrap();
        assert_eq!(hub.node.lock_data().outbound.len(), 3);
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if [&a, &b, &c]
                    .iter()
                    .all(|p| !p.node.lock_data().dirty.is_empty())
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let id = hub.node.status()["id"].as_str().unwrap().to_string();
        for peer in [&a, &b, &c] {
            assert!(peer.node.lock_data().dirty.contains(&id));
        }
        let incoming = a.node.pull().await.unwrap();
        assert_eq!(incoming.len(), 2);
        a.node.publish(incoming.clone()).unwrap();
        assert!(a.node.lock_data().outbound.is_empty());
        a.node.publish(incoming).unwrap();
        assert!(a.node.lock_data().outbound.is_empty());
        hub.node
            .lock_data()
            .outbound
            .insert(a.node.status()["id"].as_str().unwrap().into());
        hub.node.send_notifications().await;
        assert!(a.node.lock_data().dirty.is_empty());
        hub.node
            .publish(vec![record(1), record(2), record(3)])
            .unwrap();
        hub.node.lock_data().outbound.clear();
        a.node.request_poll();
        assert_eq!(a.node.pull().await.unwrap().len(), 1);
        hub.node.request_poll();
        assert_eq!(hub.node.lock_data().dirty.len(), 3);
        hub.node.pull().await.unwrap();
        assert_eq!(hub.node.lock_data().dirty.len(), 1);
        hub.node.pull().await.unwrap();
        assert!(hub.node.lock_data().dirty.is_empty());
    }

    #[tokio::test]
    async fn ring_relays_preserve_identity_and_stop_after_convergence() {
        let a = device().await;
        let b = device().await;
        let c = device().await;
        pair(&a, &b, "fixed").await;
        pair(&b, &c, "fixed").await;
        pair(&c, &a, "fixed").await;
        a.node.publish(vec![record(7)]).unwrap();
        a.node.send_notifications().await;
        let records = b.node.pull().await.unwrap();
        b.node.publish(records).unwrap();
        let c_id = c.node.status()["id"].as_str().unwrap().to_string();
        assert_eq!(b.node.lock_data().outbound, BTreeSet::from([c_id]));
        b.node.send_notifications().await;
        let records = c.node.pull().await.unwrap();
        c.node.publish(records).unwrap();
        assert!(c.node.lock_data().outbound.is_empty());
        assert!(a.node.pull().await.unwrap().is_empty());
        assert_eq!(a.node.lock_data().root, c.node.lock_data().root);
    }

    #[test]
    fn envelope_binds_identity_direction_and_request() {
        let key = [42; 32];
        let body = json!({"secret": "value"});
        let mut packet = seal(&key, "a", "b", "request", "id", &body).unwrap();
        assert_eq!(
            unseal(&key, &packet, "a", "b", "request", "id").unwrap(),
            body
        );
        assert!(unseal(&key, &packet, "a", "b", "request", "other").is_err());
        assert!(unseal(&key, &packet, "b", "a", "request", "id").is_err());
        packet["data"] = json!("00000000000000000000000000000000");
        assert!(unseal(&key, &packet, "a", "b", "request", "id").is_err());
    }

    #[test]
    fn endpoints_reject_public_redirect_credentials_and_paths() {
        for url in [
            "http://example.com:47831",
            "https://192.168.1.2",
            "http://1.1.1.1:47831",
            "http://user:pass@192.168.1.2",
            "http://192.168.1.2/path",
            "http://192.168.1.2/?query",
            "http://192.168.1.2:0",
        ] {
            assert!(endpoint(url).is_err(), "{url}");
        }
        assert_eq!(
            endpoint("HTTP://100.64.0.5:47831/").unwrap(),
            "http://100.64.0.5:47831"
        );
    }

    #[tokio::test]
    async fn failed_secret_save_does_not_grant_trust_and_rotation_clears_pending() {
        let b = Node::start(
            Uuid::new_v4().to_string(),
            "b".into(),
            Vault::default(),
            Arc::new(|_| Err("keychain unavailable".into())),
            0,
            false,
        )
        .await
        .unwrap();
        let a = device().await;
        assert!(a
            .node
            .pair(
                &url(&b),
                "dynamic",
                b.node.codes()["dynamic"].as_str().unwrap()
            )
            .await
            .is_err());
        assert!(b.node.lock_data().vault.peers.is_empty());
        let c = device().await;
        let codes = c.node.codes();
        let a_id = a.node.status()["id"].as_str().unwrap().to_string();
        let b_id = c.node.status()["id"].as_str().unwrap().to_string();
        let (p, msg) = Spake2::<Ed25519Group>::start_a(
            &Password::new(codes["dynamic"].as_str().unwrap().as_bytes()),
            &Identity::new(a_id.as_bytes()),
            &Identity::new(b_id.as_bytes()),
        );
        let am = hex::encode(msg);
        let start = a
            .node
            .request(
                &url(&c),
                "/pair/start",
                Some(
                    json!({"id": a_id, "name": "a", "mode": "dynamic", "message": am, "port": a.node.port}),
                ),
            )
            .await
            .unwrap();
        let key = p
            .finish(&hex::decode(start["message"].as_str().unwrap()).unwrap())
            .unwrap();
        let ctx = context(
            &a_id,
            &b_id,
            "dynamic",
            start["session"].as_str().unwrap(),
            &am,
            start["message"].as_str().unwrap(),
        );
        c.node.rotate(false).unwrap();
        assert!(a
            .node
            .request(
                &url(&c),
                "/pair/finish",
                Some(
                    json!({"session": start["session"], "proof": proof(&key, &format!("client:{ctx}"))})
                )
            )
            .await
            .is_err());
    }

    #[tokio::test]
    async fn oversized_records_and_tampered_ids_are_reported() {
        let a = device().await;
        let b = device().await;
        pair(&a, &b, "fixed").await;
        a.node.publish(vec![record(1)]).unwrap();
        b.node
            .publish(vec![
                json!({"revisionId": "revision-000001", "payload": {"text": "tampered"}}),
            ])
            .unwrap();
        assert!(b.node.pull().await.unwrap().is_empty());
        assert!(b.node.status()["peers"][0]["error"]
            .as_str()
            .unwrap()
            .contains("内容变化"));
        let c = device().await;
        pair(&c, &a, "fixed").await;
        a.node
            .publish(vec![
                json!({"revisionId": "large", "payload": {"text": "x".repeat(sync::MAX_RECORD)}}),
            ])
            .unwrap();
        assert!(c.node.pull().await.unwrap().is_empty());
        assert!(!c.node.status()["peers"][0]["error"]
            .as_str()
            .unwrap()
            .is_empty());
    }

    #[test]
    fn iroh_endpoints_and_relay_urls_validate_strictly() {
        let key = iroh::SecretKey::generate();
        let id = key.public();
        let plain = format!("iroh://{id}");
        assert_eq!(endpoint(&plain).unwrap(), plain);
        let with_relay = format!("iroh://{id}?relay=https://relay.example.com");
        assert_eq!(endpoint(&with_relay).unwrap(), with_relay);
        assert!(parse_relay_url("https://relay.example.com").is_ok());

        for bad in [
            "iroh://",
            "iroh://not-a-valid-node-id",
            &format!("iroh://user@{id}"),
            &format!("iroh://{id}?relay=http://public.example.com"),
            &format!("iroh://{id}?relay=https://user:pass@relay.example.com"),
            &format!("iroh://{id}?unknown=1"),
            &format!("iroh://{id}#frag"),
        ] {
            assert!(endpoint(bad).is_err(), "should reject {bad}");
        }
        assert!(parse_relay_url("http://public.example.com").is_err());
        assert!(parse_relay_url("https://user:pass@relay.example.com").is_err());
    }

    #[tokio::test]
    async fn runtime_shutdown_releases_tcp_port_immediately() {
        let id = Uuid::new_v4().to_string();
        let first = Node::start(id.clone(), "a".into(), Vault::default(), Arc::new(|_| Ok(())), 0, false)
            .await
            .unwrap();
        let port = first.node.port;
        first.shutdown().await;
        let second = Node::start(id, "a".into(), Vault::default(), Arc::new(|_| Ok(())), port, false)
            .await
            .unwrap();
        assert_eq!(second.node.port, port);
        second.shutdown().await;
    }

    #[tokio::test]
    async fn outbound_push_flush_and_bidirectional_pull_sync_unreachable_sender() {
        // 1. flush_outbound pushes pending revisions before shutdown so peer receives them offline.
        let a = device().await;
        let b = device().await;
        pair(&a, &b, "fixed").await;
        b.node.lock_data().dirty.clear();

        a.node.publish(vec![record(10), record(11)]).unwrap();
        a.node.flush_outbound().await;
        a.shutdown().await;

        let drained = b.node.pull().await.unwrap();
        assert_eq!(drained.len(), 2);
        b.node.publish(drained).unwrap();

        // 2. Bidirectional push during pull() when sender is unreachable inbound (mobile NAT case).
        let mobile = device().await;
        let desktop = device().await;
        pair(&mobile, &desktop, "fixed").await;

        // Make desktop unable to dial mobile inbound by pointing desktop's peer URL to a closed port.
        let mobile_id = mobile.node.status()["id"].as_str().unwrap().to_owned();
        {
            let mut d = desktop.node.lock_data();
            if let Some(peer) = d.vault.peers.get_mut(&mobile_id) {
                peer.url = "http://127.0.0.1:1".into();
            }
            d.dirty.clear();
            d.outbound.clear();
            d.outbound_revisions.clear();
        }

        // Mobile has a local edit (without triggering background push) and pulls from desktop.
        mobile.node.publish(vec![record(42)]).unwrap();
        {
            let mut d = mobile.node.lock_data();
            d.outbound.clear();
            d.outbound_revisions.clear();
        }
        mobile.node.request_poll();
        let _ = mobile.node.pull().await.unwrap();

        // Desktop received record(42) over mobile's outbound pull channel and drains it via pull().
        let received_on_desktop = desktop.node.pull().await.unwrap();
        assert_eq!(received_on_desktop.len(), 1);
        assert_eq!(received_on_desktop[0]["revisionId"], "revision-000042");

        // 3. Push rejects tampered content for an already-known revision ID.
        desktop.node.publish(received_on_desktop).unwrap();
        let desktop_peer = mobile
            .node
            .lock_data()
            .vault
            .peers
            .values()
            .next()
            .unwrap()
            .clone();
        let tampered = json!({"revisionId": "revision-000042", "payload": {"text": "tampered"}});
        assert!(mobile
            .node
            .rpc(&desktop_peer, json!({"op": "push", "revisions": [tampered]}))
            .await
            .is_err());

        mobile.shutdown().await;
        desktop.shutdown().await;
        b.shutdown().await;
    }

    #[tokio::test]
    async fn iroh_quic_pairing_sync_notifications_revoke_and_persistent_key() {
        let saved_b = Arc::new(Mutex::new(String::new()));
        let copy_b = saved_b.clone();
        let b_id = Uuid::new_v4().to_string();
        let a = Node::start_with_config(
            Uuid::new_v4().to_string(),
            "iroh-a".into(),
            Vault::default(),
            Arc::new(|_| Ok(())),
            StartConfig {
                port: 0,
                discovery: false,
                iroh_enabled: true,
                relay_url: None,
                iroh_local_only: true,
            },
        )
        .await
        .unwrap();
        let b = Node::start_with_config(
            b_id.clone(),
            "iroh-b".into(),
            Vault::default(),
            Arc::new(move |v| {
                *copy_b.lock().unwrap() = v.into();
                Ok(())
            }),
            StartConfig {
                port: 0,
                discovery: false,
                iroh_enabled: true,
                relay_url: None,
                iroh_local_only: true,
            },
        )
        .await
        .unwrap();

        let b_status = b.node.status();
        assert_eq!(b_status["iroh"]["enabled"], true);
        let b_endpoint_id = b_status["iroh"]["endpointId"].as_str().unwrap().to_owned();
        assert!(b_status["iroh"]["address"]
            .as_str()
            .unwrap()
            .starts_with("iroh://"));

        // Discover & pair over real Iroh QUIC stream.
        let b_addr = b.node.iroh.as_ref().unwrap().test_direct_address();
        a.node.discover(&b_addr, "manual").await.unwrap();
        let code = b.node.codes()["dynamic"].as_str().unwrap().to_owned();
        a.node.pair(&b_addr, "dynamic", &code).await.unwrap();

        // Roam onto LAN via discover -> preserves iroh:// fallback URL.
        a.node.discover(&url(&b), "mdns").await.unwrap();
        {
            let d = a.node.lock_data();
            let peer = d.vault.peers.get(&b_id).unwrap();
            assert_eq!(peer.url, url(&b));
            assert_eq!(peer.fallback_url.as_deref(), Some(b_addr.as_str()));
        }

        // A publishes -> B receives change notification -> B pulls from A.
        b.node.lock_data().dirty.clear();
        a.node.publish(vec![record(1), record(2)]).unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if !b.node.lock_data().dirty.is_empty() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("change notification");
        let pulled_on_b = b.node.pull().await.unwrap();
        assert_eq!(pulled_on_b.len(), 2);
        b.node.publish(pulled_on_b).unwrap();
        assert_eq!(a.node.lock_data().root, b.node.lock_data().root);

        // Bidirectional check: B publishes new record -> A pulls from B.
        let mut b_recs: Vec<Value> = b
            .node
            .lock_data()
            .revisions
            .values()
            .cloned()
            .collect();
        b_recs.push(record(3));
        b.node.publish(b_recs).unwrap();
        a.node.request_poll();
        let pulled_on_a = a.node.pull().await.unwrap();
        assert_eq!(pulled_on_a.len(), 1);

        // Revoke A on B -> A's RPC is rejected.
        let a_id = a.node.status()["id"].as_str().unwrap().to_owned();
        b.node.revoke(&a_id).unwrap();
        let peer_b = a
            .node
            .lock_data()
            .vault
            .peers
            .values()
            .next()
            .unwrap()
            .clone();
        assert!(a.node.rpc(&peer_b, json!({"op": "status"})).await.is_err());

        // Restart B with persisted Vault -> endpointId must remain identical.
        let persisted_vault: Vault = serde_json::from_str(&saved_b.lock().unwrap()).unwrap();
        assert!(persisted_vault.iroh_secret.is_some());
        b.shutdown().await;
        let b_restarted = Node::start_with_config(
            b_id,
            "iroh-b".into(),
            persisted_vault,
            Arc::new(|_| Ok(())),
            StartConfig {
                port: 0,
                discovery: false,
                iroh_enabled: true,
                relay_url: None,
                iroh_local_only: true,
            },
        )
        .await
        .unwrap();
        assert_eq!(
            b_restarted.node.status()["iroh"]["endpointId"],
            b_endpoint_id
        );
        b_restarted.shutdown().await;
        a.shutdown().await;
    }
}

#[cfg(test)]
mod discovery_tests {
    use super::*;
    use uuid::Uuid;

    #[tokio::test]
    #[ignore = "requires multicast and OS firewall approval; run explicitly on network test hosts"]
    async fn mdns_discovers_two_real_tcp_nodes_and_reuses_pairing_after_restart() {
        let saved = Arc::new(Mutex::new(String::new()));
        let copy = saved.clone();
        let a = Node::start(
            Uuid::new_v4().to_string(),
            "discovery-a".into(),
            Vault::default(),
            Arc::new(|_| Ok(())),
            0,
            true,
        )
        .await
        .unwrap();
        let id = Uuid::new_v4().to_string();
        let b = Node::start(
            id.clone(),
            "discovery-b".into(),
            Vault::default(),
            Arc::new(move |v| {
                *copy.lock().unwrap() = v.into();
                Ok(())
            }),
            0,
            true,
        )
        .await
        .unwrap();
        let target = tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                let status = a.node.status();
                if let Some(c) = status["candidates"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|c| c["id"] == id)
                {
                    break c["url"].as_str().unwrap().to_string();
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .expect("mDNS discovery");
        assert!(target.starts_with("http://"));
        a.node
            .pair(&target, "fixed", b.node.codes()["fixed"].as_str().unwrap())
            .await
            .unwrap();
        let vault: Vault = serde_json::from_str(&saved.lock().unwrap()).unwrap();
        b.shutdown().await;
        let restarted = Node::start(
            id.clone(),
            "discovery-b".into(),
            vault,
            Arc::new(|_| Ok(())),
            0,
            false,
        )
        .await
        .unwrap();
        let ip = reqwest::Url::parse(&target)
            .unwrap()
            .host_str()
            .unwrap()
            .to_owned();
        let new_url = format!("http://{ip}:{}", restarted.node.port);
        a.node.discover(&new_url, "mdns").await.unwrap();
        assert_eq!(a.node.status()["peers"][0]["url"], new_url);
        restarted
            .node
            .publish(vec![json!({"revisionId": "restart-test", "value": true})])
            .unwrap();
        assert_eq!(a.node.pull().await.unwrap().len(), 1);
    }

    #[test]
    fn encrypted_vault_detects_tampering_and_wrong_identity() {
        let key = storage_key();
        let encrypted = encrypt_vault(&key, "device", "private credentials").unwrap();
        assert!(!encrypted.contains("private credentials"));
        assert_eq!(
            decrypt_vault(&key, "device", &encrypted).unwrap(),
            "private credentials"
        );
        assert!(decrypt_vault(&key, "other", &encrypted).is_err());
        assert!(decrypt_vault(&storage_key(), "device", &encrypted).is_err());
    }
}
