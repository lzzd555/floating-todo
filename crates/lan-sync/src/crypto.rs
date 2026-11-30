//! Cryptographic primitives and authenticated envelope helpers for LAN/Iroh sync.

use aes_gcm::{
    aead::{Aead, Payload},
    Aes256Gcm, KeyInit, Nonce,
};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use rand::{Rng, RngCore};
use serde_json::{json, Value};
use sha2::Sha256;
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

use crate::transport::Result;

pub(crate) const PROTOCOL: &str = "floating-todo-lan/1";

pub(crate) fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub(crate) fn random_hex(n: usize) -> String {
    let mut b = vec![0; n];
    rand::thread_rng().fill_bytes(&mut b);
    hex::encode(b)
}

pub(crate) fn code(digits: u32) -> String {
    format!(
        "{:0width$}",
        rand::thread_rng().gen_range(0..10u64.pow(digits)),
        width = digits as usize
    )
}

pub(crate) fn field<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v[key].as_str().ok_or_else(|| format!("缺少 {key}"))
}

pub(crate) fn valid_id(id: &str) -> bool {
    Uuid::parse_str(id).is_ok()
}

pub(crate) fn proof(key: &[u8], text: &str) -> String {
    let mut h = <Hmac<Sha256> as Mac>::new_from_slice(key)
        .expect("HMAC-SHA256 accepts keys of any length");
    h.update(text.as_bytes());
    hex::encode(h.finalize().into_bytes())
}

pub(crate) fn verify(key: &[u8], text: &str, value: &str) -> Result<()> {
    let mut h = <Hmac<Sha256> as Mac>::new_from_slice(key)
        .expect("HMAC-SHA256 accepts keys of any length");
    h.update(text.as_bytes());
    h.verify_slice(&hex::decode(value).map_err(|_| "认证失败")?)
        .map_err(|_| "短码或配对认证失败".into())
}

pub(crate) fn context(a: &str, b: &str, mode: &str, session: &str, am: &str, bm: &str) -> String {
    json!([PROTOCOL, a, b, mode, session, am, bm]).to_string()
}

pub(crate) fn crypt_key(key: &[u8], from: &str, to: &str, kind: &str) -> [u8; 32] {
    let mut out = [0; 32];
    Hkdf::<Sha256>::new(None, key)
        .expand(
            json!([PROTOCOL, from, to, kind]).to_string().as_bytes(),
            &mut out,
        )
        .expect("32-byte HKDF-SHA256 output is always valid");
    out
}

pub(crate) fn seal(
    key: &[u8],
    from: &str,
    to: &str,
    kind: &str,
    request: &str,
    body: &Value,
) -> Result<Value> {
    let header = json!({"from": from, "to": to, "kind": kind, "request": request});
    let mut nonce_bytes = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut nonce_bytes);
    let cipher = Aes256Gcm::new_from_slice(&crypt_key(key, from, to, kind))
        .expect("32-byte AES-256-GCM key is always valid");
    let data = cipher
        .encrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: body.to_string().as_bytes(),
                aad: header.to_string().as_bytes(),
            },
        )
        .map_err(|_| "加密失败")?;
    Ok(json!({
        "header": header,
        "nonce": hex::encode(nonce_bytes),
        "data": hex::encode(data)
    }))
}

pub(crate) fn unseal(
    key: &[u8],
    v: &Value,
    from: &str,
    to: &str,
    kind: &str,
    request: &str,
) -> Result<Value> {
    let header = json!({"from": from, "to": to, "kind": kind, "request": request});
    if v["header"] != header {
        return Err("消息身份不匹配".into());
    }
    let n = hex::decode(field(v, "nonce")?).map_err(|_| "无效消息")?;
    if n.len() != 12 {
        return Err("无效 nonce".into());
    }
    let bytes = hex::decode(field(v, "data")?).map_err(|_| "无效消息")?;
    let cipher = Aes256Gcm::new_from_slice(&crypt_key(key, from, to, kind))
        .expect("32-byte AES-256-GCM key is always valid");
    let plain = cipher
        .decrypt(
            Nonce::from_slice(&n),
            Payload {
                msg: &bytes,
                aad: header.to_string().as_bytes(),
            },
        )
        .map_err(|_| "消息认证失败")?;
    serde_json::from_slice(&plain).map_err(|e| e.to_string())
}

/// The OS credential manager holds only this wrapping key; the encrypted vault can grow.
pub fn storage_key() -> String {
    random_hex(32)
}

pub fn encrypt_vault(key: &str, id: &str, vault: &str) -> Result<String> {
    let key = hex::decode(key).map_err(|_| "凭据密钥损坏")?;
    Ok(seal(&key, id, id, "vault", "storage", &json!({"vault": vault}))?.to_string())
}

pub fn decrypt_vault(key: &str, id: &str, encrypted: &str) -> Result<String> {
    let key = hex::decode(key).map_err(|_| "凭据密钥损坏")?;
    let v = serde_json::from_str(encrypted).map_err(|_| "凭据文件损坏")?;
    let value = unseal(&key, &v, id, id, "vault", "storage")?;
    Ok(field(&value, "vault")?.to_owned())
}
