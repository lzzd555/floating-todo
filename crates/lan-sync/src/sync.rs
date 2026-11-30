//! Revision publishing, outbound push notifications, anti-entropy pull, and encrypted RPC serving.

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    time::Duration,
};

use crate::crypto::{field, now, random_hex, seal, unseal};
use crate::state::Peer;
use crate::transport::Result;
use crate::Node;

pub(crate) const MAX_RECORD: usize = 128 * 1024;

impl Node {
    pub fn publish(&self, revisions: Vec<Value>) -> Result<()> {
        let mut records = BTreeMap::new();
        let mut hashes = BTreeMap::new();
        for r in revisions {
            let id = field(&r, "revisionId")?.to_owned();
            let raw = r.to_string();
            hashes.insert(id.clone(), hex::encode(Sha256::digest(raw.as_bytes())));
            records.insert(id, r);
        }
        let hash_bytes = serde_json::to_vec(&hashes).map_err(|e| e.to_string())?;
        let root = hex::encode(Sha256::digest(hash_bytes));
        let mut d = self.lock_data();
        let changed: Vec<_> = hashes
            .iter()
            .filter(|(id, hash)| d.hashes.get(*id) != Some(*hash))
            .collect();
        let mut recipients = Vec::new();
        let peer_ids: Vec<_> = d.vault.peers.keys().cloned().collect();
        for peer in peer_ids {
            let peer_changed: Vec<_> = changed
                .iter()
                .filter(|(id, hash)| {
                    !d.sources
                        .get(*id)
                        .is_some_and(|(received_hash, sources)| {
                            received_hash == *hash && sources.contains(&peer)
                        })
                })
                .map(|(id, _)| (*id).clone())
                .collect();
            if !peer_changed.is_empty() {
                let queued = d.outbound_revisions.entry(peer.clone()).or_default();
                for id in peer_changed {
                    if queued.len() >= 200 {
                        break;
                    }
                    queued.insert(id);
                }
                recipients.push(peer);
            }
        }
        d.outbound.extend(recipients);
        d.sources.retain(|id, _| !hashes.contains_key(id));
        if !d.outbound.is_empty() {
            self.outbound_ready.notify_one();
        }
        d.revisions = records;
        d.hashes = hashes;
        d.root = root;
        Ok(())
    }

    async fn push_revisions(&self, p: &Peer, revisions: &[Value]) -> Result<()> {
        if revisions.is_empty() {
            return Ok(());
        }
        let mut batch = Vec::new();
        let mut bytes = 0usize;
        for r in revisions {
            let size = r.to_string().len();
            if size > MAX_RECORD {
                continue;
            }
            if !batch.is_empty() && (batch.len() >= 100 || bytes + size > 180 * 1024) {
                self.rpc(p, json!({"op": "push", "revisions": batch}))
                    .await?;
                batch.clear();
                bytes = 0;
            }
            bytes += size;
            batch.push(r.clone());
        }
        if !batch.is_empty() {
            self.rpc(p, json!({"op": "push", "revisions": batch}))
                .await?;
        }
        Ok(())
    }

    pub(crate) async fn send_notifications(&self) {
        let (jobs, root) = {
            let mut d = self.lock_data();
            if !d.enabled {
                return;
            }
            let ids = std::mem::take(&mut d.outbound);
            let jobs = ids
                .iter()
                .filter_map(|id| {
                    let peer = d.vault.peers.get(id)?.clone();
                    let rev_ids = d.outbound_revisions.remove(id).unwrap_or_default();
                    let revs = rev_ids
                        .iter()
                        .filter_map(|rid| d.revisions.get(rid).cloned())
                        .collect::<Vec<_>>();
                    Some((peer, revs))
                })
                .collect::<Vec<_>>();
            (jobs, d.root.clone())
        };
        // Fan out to EVERY eligible neighbor; four sockets at a time only bounds resources.
        for chunk in jobs.chunks(4) {
            let mut tasks = tokio::task::JoinSet::new();
            for (p, revs) in chunk {
                let (n, p, revs, root) = (self.clone(), p.clone(), revs.clone(), root.clone());
                tasks.spawn(async move {
                    let pushed = if !revs.is_empty() {
                        n.push_revisions(&p, &revs).await.is_ok()
                    } else {
                        false
                    };
                    if !pushed || revs.len() >= 200 {
                        let _ = n.rpc(&p, json!({"op": "changed", "root": root})).await;
                    }
                });
            }
            while tasks.join_next().await.is_some() {}
        }
        // A lost hint is repaired by anti-entropy polling, not an unbounded retry queue.
    }

    pub async fn flush_outbound(&self) {
        let has_outbound = !self.lock_data().outbound.is_empty();
        if has_outbound {
            let _ = tokio::time::timeout(Duration::from_secs(2), self.send_notifications()).await;
        }
    }

    pub(crate) async fn rpc(&self, p: &Peer, body: Value) -> Result<Value> {
        match self.rpc_url(&p.url, &p.id, &p.key, &body).await {
            Ok(resp) => Ok(resp),
            Err(primary_err) => {
                if let Some(alt) = p.fallback_url.as_deref().filter(|u| *u != p.url.as_str()) {
                    if let Ok(resp) = self.rpc_url(alt, &p.id, &p.key, &body).await {
                        // Promote working fallback endpoint so subsequent RPCs avoid timeout delay.
                        let mut promoted = p.clone();
                        promoted.fallback_url = Some(promoted.url);
                        promoted.url = alt.to_owned();
                        let _ = self.update_peer_if_key_matches(promoted);
                        return Ok(resp);
                    }
                }
                Err(primary_err)
            }
        }
    }

    async fn rpc_url(
        &self,
        url: &str,
        peer_id: &str,
        peer_key_hex: &str,
        body: &Value,
    ) -> Result<Value> {
        let key = hex::decode(peer_key_hex).map_err(|_| "配对凭据损坏")?;
        let req = random_hex(16);
        let response = self
            .request(
                url,
                "/read",
                Some(seal(&key, &self.id, peer_id, "request", &req, body)?),
            )
            .await?;
        unseal(&key, &response, peer_id, &self.id, "response", &req)
    }

    pub fn request_poll(&self) {
        let mut d = self.lock_data();
        let ids: Vec<_> = d.vault.peers.keys().cloned().collect();
        d.dirty.extend(ids);
        self.changed.notify_one();
    }

    pub async fn pull(&self) -> Result<Vec<Value>> {
        let pushed_batch = {
            let mut d = self.lock_data();
            let take_ids: Vec<_> = d.pushed.keys().take(200).cloned().collect();
            let mut drained = Vec::with_capacity(take_ids.len());
            for id in take_ids {
                if let Some(rec) = d.pushed.remove(&id) {
                    let senders: Vec<String> = d
                        .sources
                        .get(&id)
                        .map(|(_, s)| s.iter().cloned().collect())
                        .unwrap_or_default();
                    for sender in senders {
                        d.dirty.remove(&sender);
                    }
                    drained.push(rec);
                }
            }
            if !drained.is_empty()
                && (!d.pushed.is_empty()
                    || d.dirty
                        .iter()
                        .any(|id| d.health.get(id).is_none_or(|h| now() >= h.retry)))
            {
                self.changed.notify_one();
            }
            drained
        };
        if !pushed_batch.is_empty() {
            return Ok(pushed_batch);
        }

        let peers = {
            let mut d = self.lock_data();
            let mut urgent = d
                .dirty
                .iter()
                .filter_map(|id| d.vault.peers.get(id))
                .filter(|p| d.health.get(&p.id).is_none_or(|h| now() >= h.retry))
                .cloned()
                .collect::<Vec<_>>();
            if !urgent.is_empty() {
                let offset = d.pull_cursor % urgent.len();
                urgent.rotate_left(offset);
            }
            urgent.truncate(2);

            if urgent.len() < 2 {
                let mut peers = d
                    .vault
                    .peers
                    .values()
                    .filter(|p| d.health.get(&p.id).is_none_or(|h| now() >= h.retry))
                    .cloned()
                    .collect::<Vec<_>>();
                if !peers.is_empty() {
                    let offset = d.pull_cursor % peers.len();
                    peers.rotate_left(offset);
                    let needed = 2 - urgent.len();
                    d.pull_cursor = (offset + needed) % peers.len();
                    for p in peers {
                        if urgent.len() >= 2 {
                            break;
                        }
                        if !urgent.iter().any(|q| q.id == p.id) {
                            urgent.push(p);
                        }
                    }
                }
            } else {
                d.pull_cursor = d.pull_cursor.wrapping_add(2);
            }

            for p in &urgent {
                d.dirty.remove(&p.id);
            }
            urgent
        };
        // Two independent peers per pass: bounded work and fair service when one is offline.
        let mut tasks = tokio::task::JoinSet::new();
        for p in peers {
            let n = self.clone();
            tasks.spawn(async move {
                let received = tokio::time::timeout(Duration::from_secs(20), n.pull_peer(&p))
                    .await
                    .unwrap_or_else(|_| Err("设备同步超时".into()));
                (p, received)
            });
        }
        let mut result = Vec::new();
        let mut seen_ids: BTreeSet<String> = BTreeSet::new();
        while let Some(task) = tasks.join_next().await {
            let (p, received) = task.map_err(|e| e.to_string())?;
            let mut d = self.lock_data();
            if d.vault.peers.get(&p.id).map(|x| &x.key) != Some(&p.key) {
                continue;
            }
            let h = d.health.entry(p.id.clone()).or_default();
            match received {
                Ok(r) => {
                    h.failures = 0;
                    h.retry = 0;
                    h.error.clear();
                    h.last_success = now();
                    for record in r {
                        let id = field(&record, "revisionId")?.to_owned();
                        let hash = hex::encode(Sha256::digest(record.to_string().as_bytes()));
                        if d.sources.len() >= 4096 {
                            d.sources.clear();
                        }
                        let entry = d
                            .sources
                            .entry(id.clone())
                            .or_insert_with(|| (hash.clone(), BTreeSet::new()));
                        if entry.0 == hash {
                            entry.1.insert(p.id.clone());
                        }
                        if seen_ids.insert(id.clone()) {
                            if result.len() < 200 {
                                result.push(record);
                            } else if d.pushed.len() < 400 {
                                d.pushed.insert(id, record);
                            }
                        }
                    }
                }
                Err(e) => {
                    h.failures += 1;
                    h.retry = now() + 1000 * (2u64.pow(h.failures.min(6))).min(60);
                    h.error = e;
                }
            }
        }
        let d = self.lock_data();
        if !d.pushed.is_empty()
            || d.dirty
                .iter()
                .any(|id| d.health.get(id).is_none_or(|h| now() >= h.retry))
        {
            self.changed.notify_one();
        }
        Ok(result)
    }

    async fn pull_peer(&self, p: &Peer) -> Result<Vec<Value>> {
        let status = self.rpc(p, json!({"op": "status"})).await?;
        let (root, hashes) = {
            let d = self.lock_data();
            (d.root.clone(), d.hashes.clone())
        };
        if status["root"] == root {
            return Ok(vec![]);
        }
        let mut after = String::new();
        let mut missing = Vec::new();
        let mut expected = BTreeMap::new();
        let mut remote_ids = BTreeSet::new();
        let mut scanned_all_remote = false;
        // Bounded per pass. Server inventory is sorted by immutable ID, not mutable offset.
        for _ in 0..4096 {
            let v = self
                .rpc(p, json!({"op": "inventory", "after": after}))
                .await?;
            let rows = v["rows"].as_array().ok_or("无效清单")?;
            if rows.len() > 256 {
                return Err("清单过大".into());
            }
            for row in rows {
                let id = field(row, "id")?;
                if id <= after.as_str() {
                    return Err("清单顺序无效".into());
                }
                after = id.into();
                remote_ids.insert(id.to_owned());
                let hash = field(row, "hash")?;
                if let Some(old) = hashes.get(id) {
                    if old != hash {
                        return Err("同一版本 ID 内容变化".into());
                    }
                } else if missing.len() < 100 {
                    expected.insert(id.to_owned(), hash.to_owned());
                    missing.push(id.to_string());
                }
            }
            if rows.len() < 256 {
                scanned_all_remote = true;
                break;
            }
            if missing.len() >= 100 {
                break;
            }
        }
        // Push local revisions that the remote peer is missing over the same outbound channel,
        // enabling bidirectional sync even when this device (e.g., iOS/Android) is unreachable inbound.
        if scanned_all_remote {
            let to_push: Vec<Value> = {
                let d = self.lock_data();
                d.revisions
                    .iter()
                    .filter(|(id, _)| !remote_ids.contains(*id))
                    .take(200)
                    .map(|(_, v)| v.clone())
                    .collect()
            };
            if !to_push.is_empty() {
                let _ = self.push_revisions(p, &to_push).await;
            }
        }
        if missing.is_empty() {
            return Ok(vec![]);
        }
        let v = self.rpc(p, json!({"op": "get", "ids": missing})).await?;
        let records = v["revisions"].as_array().ok_or("无效版本批次")?;
        if records.len() > 100 {
            return Err("版本批次过大".into());
        }
        for r in records {
            let id = field(r, "revisionId")?;
            let raw = r.to_string();
            if raw.len() > MAX_RECORD
                || expected.remove(id) != Some(hex::encode(Sha256::digest(raw.as_bytes())))
            {
                return Err("版本内容与清单不符或大小超限".into());
            }
        }
        Ok(records.clone())
    }

    pub(crate) fn handle_read(&self, v: Value) -> Result<Value> {
        let from = field(&v["header"], "from")?.to_owned();
        let req = field(&v["header"], "request")?.to_owned();
        if req.len() != 32 {
            return Err("无效请求".into());
        }
        let key_hex = {
            let d = self.lock_data();
            if !d.enabled {
                return Err("同步已关闭".into());
            }
            d.vault.peers.get(&from).ok_or("设备尚未配对")?.key.clone()
        };
        let key = hex::decode(&key_hex).map_err(|_| "无效凭据")?;

        // Decrypt incoming envelope outside the state mutex.
        let body = unseal(&key, &v, &from, &self.id, "request", &req)?;
        let op = field(&body, "op")?;

        // Pre-validate and hash incoming push batches outside the state mutex.
        let prehashed_push: Option<Vec<(String, String, Value)>> = if op == "push" {
            let records = body["revisions"].as_array().ok_or("无效版本批次")?;
            if records.len() > 100 {
                return Err("版本批次过大".into());
            }
            let mut items = Vec::with_capacity(records.len());
            for r in records {
                let id = field(r, "revisionId")?.to_owned();
                let raw = r.to_string();
                if raw.len() > MAX_RECORD {
                    return Err("单条版本超过 128 KiB，请缩小内容".into());
                }
                let hash = hex::encode(Sha256::digest(raw.as_bytes()));
                items.push((id, hash, r.clone()));
            }
            Some(items)
        } else {
            None
        };

        let result = {
            let mut d = self.lock_data();
            if !d.enabled {
                return Err("同步已关闭".into());
            }
            match op {
                "changed" => {
                    let root = field(&body, "root")?;
                    if root.len() != 64 || !root.bytes().all(|b| b.is_ascii_hexdigit()) {
                        return Err("无效摘要".into());
                    }
                    if let Some(h) = d.health.get_mut(&from) {
                        h.retry = 0;
                    }
                    if root != d.root && d.hints.get(&from).map(String::as_str) != Some(root) {
                        d.hints.insert(from.clone(), root.into());
                        d.dirty.insert(from.clone());
                        self.changed.notify_one();
                    }
                    json!({ "ok": true })
                }
                "push" => {
                    let items = prehashed_push.unwrap_or_default();
                    let mut accepted = 0usize;
                    for (id, hash, r) in items {
                        if let Some(existing) = d.hashes.get(&id) {
                            if existing != &hash {
                                return Err("同一版本 ID 内容变化".into());
                            }
                            continue;
                        }
                        if d.sources.len() >= 4096 {
                            d.sources.clear();
                        }
                        let entry = d
                            .sources
                            .entry(id.clone())
                            .or_insert_with(|| (hash.clone(), BTreeSet::new()));
                        if entry.0 == hash {
                            entry.1.insert(from.clone());
                        }
                        if d.pushed.len() < 400 && !d.pushed.contains_key(&id) {
                            d.pushed.insert(id, r);
                            accepted += 1;
                        }
                    }
                    let h = d.health.entry(from.clone()).or_default();
                    h.failures = 0;
                    h.retry = 0;
                    h.error.clear();
                    h.last_success = now();
                    if accepted > 0 {
                        d.dirty.insert(from.clone());
                        self.changed.notify_one();
                    }
                    json!({ "ok": true, "accepted": accepted })
                }
                "status" => json!({ "root": d.root }),
                "inventory" => {
                    let after = field(&body, "after")?;
                    let rows: Vec<_> = d
                        .hashes
                        .iter()
                        .filter(|(id, _)| id.as_str() > after)
                        .take(256)
                        .map(|(id, hash)| json!({ "id": id, "hash": hash }))
                        .collect();
                    json!({ "rows": rows })
                }
                "get" => {
                    let ids = body["ids"].as_array().ok_or("无效请求")?;
                    if ids.len() > 100 {
                        return Err("请求过大".into());
                    }
                    let mut bytes = 0;
                    let mut records = Vec::new();
                    for id in ids {
                        if let Some(r) = d.revisions.get(id.as_str().ok_or("无效 ID")?) {
                            let size = r.to_string().len();
                            if size > MAX_RECORD {
                                return Err("单条版本超过 128 KiB，请缩小内容".into());
                            }
                            if bytes + size > 200 * 1024 {
                                break;
                            }
                            bytes += size;
                            records.push(r.clone());
                        }
                    }
                    json!({ "revisions": records })
                }
                _ => return Err("无效操作".into()),
            }
        };

        // Encrypt outgoing envelope outside the state mutex.
        seal(&key, &self.id, &from, "response", &req, &result)
    }
}
