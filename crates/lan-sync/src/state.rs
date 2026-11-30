//! Persistent vault and runtime state structures for a LAN/Iroh sync node.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    net::IpAddr,
    sync::{Arc, Mutex, MutexGuard},
};

use crate::crypto::{code, now};
use crate::transport::Result;

pub(crate) type Save = Arc<dyn Fn(&str) -> Result<()> + Send + Sync>;

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Peer {
    pub id: String,
    pub name: String,
    pub url: String,
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_url: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Vault {
    pub(crate) fixed: String,
    pub(crate) peers: BTreeMap<String, Peer>,
    #[serde(default)]
    pub(crate) attempts: Vec<u64>,
    #[serde(default)]
    pub(crate) iroh_secret: Option<String>,
}

impl Default for Vault {
    fn default() -> Self {
        Self {
            fixed: code(8),
            peers: BTreeMap::new(),
            attempts: vec![],
            iroh_secret: None,
        }
    }
}

pub(crate) struct Pending {
    pub key: Vec<u8>,
    pub context: String,
    pub id: String,
    pub name: String,
    pub url: String,
    pub expires: u64,
    pub mode: String,
    pub code: String,
}

#[derive(Clone, Serialize)]
pub(crate) struct Candidate {
    pub id: String,
    pub name: String,
    pub url: String,
    pub source: String,
    pub seen: u64,
}

#[derive(Default)]
pub(crate) struct Health {
    pub failures: u32,
    pub retry: u64,
    pub last_success: u64,
    pub error: String,
}

pub(crate) enum RemoteOrigin {
    Ip(IpAddr),
    Iroh(iroh::EndpointId),
}

pub(crate) struct Data {
    pub id: String,
    pub name: String,
    pub vault: Vault,
    pub enabled: bool,
    pub dynamic: String,
    pub expires: u64,
    pub pending: HashMap<String, Pending>,
    pub candidates: BTreeMap<String, Candidate>,
    pub revisions: BTreeMap<String, Value>,
    pub hashes: BTreeMap<String, String>,
    pub root: String,
    pub health: BTreeMap<String, Health>,
    pub pairing: bool,
    pub pull_cursor: usize,
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    pub discovery_cursor: usize,
    pub outbound: BTreeSet<String>,
    pub outbound_revisions: BTreeMap<String, BTreeSet<String>>,
    pub pushed: BTreeMap<String, Value>,
    pub dirty: BTreeSet<String>,
    pub hints: BTreeMap<String, String>,
    pub sources: BTreeMap<String, (String, BTreeSet<String>)>,
}

impl Data {
    pub(crate) fn new(id: String, name: String, vault: Vault) -> Self {
        Self {
            id,
            name: name.chars().take(40).collect(),
            vault,
            enabled: true,
            dynamic: code(6),
            expires: now() + 60_000,
            pending: HashMap::new(),
            candidates: BTreeMap::new(),
            revisions: BTreeMap::new(),
            hashes: BTreeMap::new(),
            root: String::new(),
            health: BTreeMap::new(),
            pairing: false,
            pull_cursor: 0,
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            discovery_cursor: 0,
            outbound: BTreeSet::new(),
            outbound_revisions: BTreeMap::new(),
            pushed: BTreeMap::new(),
            dirty: BTreeSet::new(),
            hints: BTreeMap::new(),
            sources: BTreeMap::new(),
        }
    }

    pub(crate) fn codes(&mut self) -> Value {
        if now() >= self.expires {
            let previous = self.dynamic.clone();
            loop {
                self.dynamic = code(6);
                if self.dynamic != previous {
                    break;
                }
            }
            self.expires = now() + 60_000;
        }
        json!({
            "dynamic": self.dynamic,
            "fixed": self.vault.fixed,
            "expires": self.expires
        })
    }
}

/// Lock helper that recovers from mutex poisoning instead of panicking or double-panicking in Drop.
pub(crate) fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|err| err.into_inner())
}
