/* Local persistence repository: SQLite (via Tauri IPC) & localStorage fallback,
 * optimistic concurrency recovery on localGeneration conflicts, and legacy settings migration. */
import {
  PROTOCOL_VERSION,
  LEGACY_SURFACE_SETTING_KEYS,
  mergeRevisions,
  newDocument,
} from '../domain/sync-model.js';

export const CACHE_KEY = 'floating-todo/v3-preview';

export function stripLegacySurfaceSettings(doc) {
  let removed = false;
  if (doc?.local?.settings && typeof doc.local.settings === 'object') {
    for (const key of LEGACY_SURFACE_SETTING_KEYS) {
      if (key in doc.local.settings) {
        delete doc.local.settings[key];
        removed = true;
      }
    }
  }
  return removed;
}

/**
 * @param {{
 *   getInvoke: () => any,
 *   native?: boolean,
 *   getDoc: () => any,
 *   setDoc: (next: any) => void,
 *   onMergedRefresh?: (notify?: boolean) => any,
 *   onError?: (err: any) => void,
 * }} opts
 */
export function createLocalRepo({
  getInvoke,
  native = false,
  getDoc,
  setDoc,
  onMergedRefresh = () => {},
  onError = () => {},
}) {
  let queue = Promise.resolve();
  let persistedGeneration = 0;
  let storageError = null;

  async function readRaw() {
    if (native) return getInvoke()('storage_load');
    return localStorage.getItem(CACHE_KEY);
  }

  function validateDiskDoc(saved) {
    const disk = JSON.parse(saved);
    if (disk.schemaVersion !== 3 || disk.protocolVersion !== PROTOCOL_VERSION) {
      throw new Error('本地数据库来自不支持的版本');
    }
    const check = newDocument();
    mergeRevisions(check, disk.revisions);
    return disk;
  }

  async function saveNativeMigrationWithRecovery() {
    const invoke = getInvoke();
    for (let attempt = 0; attempt < 3; attempt++) {
      const json = JSON.stringify(getDoc());
      try {
        const generation = await invoke('storage_save', { json, expectedGeneration: persistedGeneration });
        persistedGeneration = generation ?? persistedGeneration + 1;
        return;
      } catch (error) {
        const saved = await invoke('storage_load').catch(() => null);
        if (!saved) throw error;
        let disk;
        try {
          disk = JSON.parse(saved);
        } catch {
          throw error;
        }
        const diskGen = disk?.localGeneration || 0;
        if (
          diskGen <= persistedGeneration ||
          disk.schemaVersion !== 3 ||
          disk.protocolVersion !== PROTOCOL_VERSION
        ) {
          throw error;
        }
        const check = newDocument();
        try {
          mergeRevisions(check, disk.revisions);
        } catch {
          throw error;
        }
        const stillHasLegacy = stripLegacySurfaceSettings(disk);
        setDoc(disk);
        persistedGeneration = diskGen;
        onMergedRefresh(false);
        if (!stillHasLegacy) return;
      }
    }
    throw new Error('本地保存冲突过多，请稍后重试');
  }

  async function saveNativeWithRecovery() {
    const invoke = getInvoke();
    for (let attempt = 0; attempt < 3; attempt++) {
      const json = JSON.stringify(getDoc());
      try {
        const generation = await invoke('storage_save', { json, expectedGeneration: persistedGeneration });
        persistedGeneration = generation ?? persistedGeneration + 1;
        return;
      } catch (error) {
        const saved = await invoke('storage_load').catch(() => null);
        if (!saved) throw error;
        let disk;
        try {
          disk = JSON.parse(saved);
        } catch {
          throw error;
        }
        const diskGen = disk?.localGeneration || 0;
        if (
          diskGen <= persistedGeneration ||
          disk.schemaVersion !== 3 ||
          disk.protocolVersion !== PROTOCOL_VERSION
        ) {
          throw error;
        }
        const next = structuredClone(getDoc());
        const known = new Set(next.revisions.map((r) => r.revisionId));
        const added = mergeRevisions(next, disk.revisions);
        const diskOutbox = new Set(disk.outbox || []);
        const pending = new Set(next.outbox);
        for (const r of disk.revisions) {
          if (!known.has(r.revisionId) && diskOutbox.has(r.revisionId)) {
            pending.add(r.revisionId);
          }
        }
        next.outbox = [...pending];
        setDoc(next);
        persistedGeneration = diskGen;
        if (added > 0) onMergedRefresh(true);
      }
    }
    throw new Error('本地保存冲突过多，请稍后重试');
  }

  function persistMigration() {
    const run = queue.catch(() => {}).then(async () => {
      if (native) {
        await saveNativeMigrationWithRecovery();
      } else {
        localStorage.setItem(CACHE_KEY, JSON.stringify(getDoc()));
      }
      storageError = null;
    });
    queue = run.catch(() => {});
    return run;
  }

  function persist() {
    queue = queue.catch(() => {}).then(async () => {
      if (native) {
        await saveNativeWithRecovery();
      } else {
        localStorage.setItem(CACHE_KEY, JSON.stringify(getDoc()));
      }
      storageError = null;
    });
    queue.catch((error) => {
      storageError = String(error);
      onError(error);
    });
    return queue;
  }

  async function loadOrNull() {
    const saved = await readRaw();
    if (!saved) return null;
    const disk = validateDiskDoc(saved);
    persistedGeneration = disk.localGeneration || 0;
    return disk;
  }

  async function reloadIfAdvanced() {
    await queue.catch(() => {});
    const saved = await readRaw();
    if (!saved) return false;
    const disk = JSON.parse(saved);
    const diskGen = disk.localGeneration || 0;
    if (diskGen <= persistedGeneration) return false;
    if (disk.schemaVersion !== 3 || disk.protocolVersion !== PROTOCOL_VERSION) return false;
    const check = newDocument();
    mergeRevisions(check, disk.revisions);
    setDoc(disk);
    persistedGeneration = diskGen;
    return true;
  }

  return {
    get queue() { return queue; },
    set queue(v) { queue = v; },
    get persistedGeneration() { return persistedGeneration; },
    set persistedGeneration(v) { persistedGeneration = v; },
    get storageError() { return storageError; },
    set storageError(v) { storageError = v; },
    loadOrNull,
    persist,
    persistMigration,
    reloadIfAdvanced,
  };
}
