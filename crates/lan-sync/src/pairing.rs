//! SPAKE2 short-code pairing, code rotation, and peer trust lifecycle.

use serde_json::{json, Value};
use spake2::{Ed25519Group, Identity, Password, Spake2};

use crate::crypto::{code, context, field, now, proof, random_hex, valid_id, verify, PROTOCOL};
use crate::state::{Peer, Pending, RemoteOrigin};
use crate::transport::{endpoint, parse_relay_url, Result};
use crate::Node;

struct PairingGuard<'a>(&'a Node);

impl Drop for PairingGuard<'_> {
    fn drop(&mut self) {
        self.0.lock_data().pairing = false;
    }
}

impl Node {
    pub fn codes(&self) -> Value {
        self.lock_data().codes()
    }

    pub fn rotate(&self, fixed: bool) -> Result<Value> {
        if fixed {
            self.mutate_vault(|d, v| {
                loop {
                    v.fixed = code(8);
                    if v.fixed != d.vault.fixed {
                        break;
                    }
                }
                Ok(())
            })?;
        }
        let mut d = self.lock_data();
        if !fixed {
            d.expires = 0;
        }
        d.pending.clear();
        Ok(d.codes())
    }

    pub fn revoke(&self, id: &str) -> Result<()> {
        self.mutate_vault(|_d, v| {
            v.peers.remove(id);
            Ok(())
        })?;
        let mut d = self.lock_data();
        d.dirty.remove(id);
        d.hints.remove(id);
        d.outbound.remove(id);
        d.outbound_revisions.remove(id);
        d.pending.retain(|_, p| p.id != id);
        Ok(())
    }

    pub async fn pair(&self, url: &str, mode: &str, code_str: &str) -> Result<()> {
        if !matches!(mode, "dynamic" | "fixed")
            || code_str.len() != if mode == "dynamic" { 6 } else { 8 }
            || !code_str.bytes().all(|b| b.is_ascii_digit())
        {
            return Err("请输入正确位数的数字短码".into());
        }
        {
            let mut d = self.lock_data();
            if d.pairing {
                return Err("正在配对".into());
            }
            d.pairing = true;
        }
        let _guard = PairingGuard(self);
        self.pair_inner(url, mode, code_str).await
    }

    async fn pair_inner(&self, url: &str, mode: &str, code_str: &str) -> Result<()> {
        let url = endpoint(url)?;
        let h = self.request(&url, "/hello", None).await?;
        let b = field(&h, "id")?;
        if h["protocol"] != PROTOCOL || !valid_id(b) || self.id == b {
            return Err("不支持的配对目标".into());
        }
        // Already paired keys are retained until both confirmations complete.
        let (pake, msg) = Spake2::<Ed25519Group>::start_a(
            &Password::new(code_str.as_bytes()),
            &Identity::new(self.id.as_bytes()),
            &Identity::new(b.as_bytes()),
        );
        let am = hex::encode(msg);
        let mut start_payload = json!({
            "id": self.id,
            "name": self.name,
            "mode": mode,
            "message": am,
            "port": self.port
        });
        if url.starts_with("iroh://") {
            if let Some(iroh) = &self.iroh {
                if let Some(relay) = iroh.active_relay_url() {
                    start_payload["relay"] = json!(relay);
                }
                #[cfg(test)]
                if let Some(sock) = iroh.local_direct_addr() {
                    start_payload["direct"] = json!(sock.to_string());
                }
            }
        }
        let response = self
            .request(&url, "/pair/start", Some(start_payload))
            .await?;
        let bm = field(&response, "message")?;
        let session = field(&response, "session")?;
        let key = pake
            .finish(&hex::decode(bm).map_err(|_| "无效握手")?)
            .map_err(|_| "无效握手")?;
        let ctx = context(&self.id, b, mode, session, &am, bm);
        verify(&key, &format!("server:{ctx}"), field(&response, "proof")?)?;
        let result = self
            .request(
                &url,
                "/pair/finish",
                Some(json!({
                    "session": session,
                    "proof": proof(&key, &format!("client:{ctx}"))
                })),
            )
            .await?;
        verify(&key, &format!("complete:{ctx}"), field(&result, "proof")?)?;
        self.put_peer(Peer {
            id: b.into(),
            name: field(&h, "name")?.chars().take(40).collect(),
            url,
            key: hex::encode(key),
            fallback_url: None,
        })
    }

    pub(crate) fn handle_pair_start(&self, origin: RemoteOrigin, v: Value) -> Result<Value> {
        let id = field(&v, "id")?.to_owned();
        if !valid_id(&id) || id == self.id {
            return Err("无效设备".into());
        }
        let mode = field(&v, "mode")?.to_owned();
        if !matches!(mode.as_str(), "dynamic" | "fixed") {
            return Err("无效短码类型".into());
        }
        let am = field(&v, "message")?.to_owned();
        let peer_name: String = field(&v, "name")?.chars().take(40).collect();
        let url = match origin {
            RemoteOrigin::Ip(ip) => {
                let port = v["port"]
                    .as_u64()
                    .filter(|p| *p > 0 && *p <= 65535)
                    .ok_or("无效端口")?;
                endpoint(&format!("http://{ip}:{port}"))?
            }
            RemoteOrigin::Iroh(remote_id) => {
                let mut raw = format!("iroh://{remote_id}");
                let mut sep = '?';
                if let Some(relay_str) = v["relay"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    let parsed = parse_relay_url(relay_str)?;
                    raw.push(sep);
                    raw.push_str("relay=");
                    raw.push_str(parsed.as_str().trim_end_matches('/'));
                    sep = '&';
                }
                #[cfg(test)]
                if let Some(direct_str) = v["direct"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    raw.push(sep);
                    raw.push_str("addr=");
                    raw.push_str(direct_str);
                }
                let _ = sep;
                endpoint(&raw)?
            }
        };

        // Charge rate-limit attempt and read active code without holding Data across disk persistence.
        self.charge_attempt()?;
        let password = {
            let mut d = self.lock_data();
            if !d.enabled {
                return Err("同步已关闭".into());
            }
            let codes = d.codes();
            field(&codes, &mode)?.to_owned()
        };

        // Perform SPAKE2 and HMAC computation outside the state mutex.
        let (p, msg) = Spake2::<Ed25519Group>::start_b(
            &Password::new(password.as_bytes()),
            &Identity::new(id.as_bytes()),
            &Identity::new(self.id.as_bytes()),
        );
        let key = p
            .finish(&hex::decode(&am).map_err(|_| "无效握手")?)
            .map_err(|_| "无效握手")?;
        let bm = hex::encode(msg);
        let session = random_hex(16);
        let ctx = context(&id, &self.id, &mode, &session, &am, &bm);
        let server_proof = proof(&key, &format!("server:{ctx}"));

        let mut d = self.lock_data();
        if !d.enabled {
            return Err("同步已关闭".into());
        }
        d.pending.retain(|_, p| p.expires > now());
        if d.pending.len() >= 16 {
            return Err("配对繁忙".into());
        }
        d.pending.insert(
            session.clone(),
            Pending {
                key,
                context: ctx,
                id,
                name: peer_name,
                url,
                expires: now() + 30_000,
                mode,
                code: password,
            },
        );
        Ok(json!({
            "message": bm,
            "session": session,
            "proof": server_proof
        }))
    }

    pub(crate) fn handle_pair_finish(&self, v: Value) -> Result<Value> {
        let session = field(&v, "session")?;
        let client_proof = field(&v, "proof")?;
        let p = {
            let mut d = self.lock_data();
            if !d.enabled {
                return Err("同步已关闭".into());
            }
            let pending = d.pending.remove(session).ok_or("配对请求过期")?;
            let codes = d.codes();
            if pending.expires < now() || codes[&pending.mode] != pending.code {
                return Err("短码已失效".into());
            }
            pending
        };

        // Verify client proof and compute completion proof outside the state mutex.
        verify(&p.key, &format!("client:{}", p.context), client_proof)?;
        let complete_proof = proof(&p.key, &format!("complete:{}", p.context));

        self.put_peer(Peer {
            id: p.id,
            name: p.name,
            url: p.url,
            key: hex::encode(&p.key),
            fallback_url: None,
        })?;
        self.changed.notify_one();
        Ok(json!({ "proof": complete_proof }))
    }
}
