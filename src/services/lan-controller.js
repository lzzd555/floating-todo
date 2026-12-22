/* LAN & Iroh cross-network peer synchronization controller. */
import { mergeRevisions } from '../domain/sync-model.js';

export function createLanController({
  getInvoke,
  native = false,
  mobile = false,
  getDoc,
  setDoc,
  getQueue,
  getStorageError,
  persist,
  refresh,
  isWebDavBusy,
  scheduleWebDav,
  canSync,
  onStatus,
  debounceMs = 250,
}) {
  let lanBusy = false;
  let lanError = '';
  let lanStopped = false;
  let lanRequested = false;
  let lanTimer = null;
  let lanInterval = null;
  let lanUnlisten = null;
  let lanPausedForBackground = false;
  let deviceNamePromise = null;

  async function lanDeviceName() {
    if (!deviceNamePromise) {
      deviceNamePromise = getInvoke()('lan_device_name')
        .then((name) => String(name || '').trim() || 'floating todo')
        .catch(() => 'floating todo');
    }
    return deviceNamePromise;
  }

  function startArgs(name, irohEnabled, relayUrl) {
    const cleanRelay = String(relayUrl || '').trim();
    return {
      name,
      irohEnabled: irohEnabled !== false,
      relayUrl: cleanRelay || null,
    };
  }

  function scheduleLan() {
    if (lanStopped) return;
    lanRequested = true;
    clearTimeout(lanTimer);
    if (getDoc()?.lan?.enabled) {
      lanTimer = setTimeout(() => syncLan().catch(() => {}), debounceMs);
    }
  }

  async function configureLan(
    enabled,
    name = getDoc()?.lan?.name,
    irohEnabled = getDoc()?.lan?.irohEnabled ?? true,
    relayUrl = getDoc()?.lan?.relayUrl ?? '',
  ) {
    if (!native) throw new Error('局域网同步仅在客户端应用中可用');
    if (lanBusy) throw new Error('正在同步，请稍后修改连接');
    name = name?.trim();
    if (!name || name === '我的待办') name = await lanDeviceName();
    const cleanRelay = String(relayUrl || '').trim();
    const invoke = getInvoke();
    if (enabled) {
      await persist();
      await invoke('lan_start', startArgs(name, !!irohEnabled, cleanRelay));
    } else {
      await invoke('lan_stop');
    }
    getDoc().lan = { enabled, name, irohEnabled: !!irohEnabled, relayUrl: cleanRelay };
    await persist();
    lanError = '';
    scheduleLan();
  }

  async function syncLan() {
    const doc = getDoc();
    if (!native || !doc?.lan?.enabled) return;
    if (lanBusy || isWebDavBusy() || !canSync()) {
      if (lanRequested) {
        clearTimeout(lanTimer);
        lanTimer = setTimeout(() => syncLan().catch(() => {}), 1000);
      }
      return;
    }
    lanRequested = false;
    lanBusy = true;
    try {
      if (getStorageError()) await persist();
      else await getQueue();
      const revisions = await getInvoke()('lan_pull');
      if (!getDoc()?.lan?.enabled || !canSync()) {
        lanRequested = true;
        return;
      }
      if (!Array.isArray(revisions) || revisions.length > 200) throw new Error('局域网版本批次无效');
      for (const r of revisions) {
        if (JSON.stringify(r).length > 128 * 1024 || r.modifiedAt > Date.now() + 300000) {
          throw new Error('版本过大或设备时钟偏差超过五分钟');
        }
      }
      if (revisions.length) {
        const next = structuredClone(getDoc());
        const known = new Set(next.revisions.map((r) => r.revisionId));
        const added = mergeRevisions(next, revisions);
        const pending = new Set(next.outbox);
        for (const r of revisions) if (!known.has(r.revisionId)) pending.add(r.revisionId);
        next.outbox = [...pending];
        setDoc(next);
        const saved = persist();
        if (added) refresh();
        await saved;
        scheduleWebDav();
        scheduleLan();
      }
      lanError = '';
    } catch (error) {
      lanError = String(error.message || error);
      throw error;
    } finally {
      lanBusy = false;
      onStatus();
      if (lanRequested) scheduleLan();
    }
  }

  function pollLan() {
    if (native && getDoc()?.lan?.enabled) {
      getInvoke()('lan_poll').catch(() => {}).finally(() => scheduleLan());
    }
  }

  async function handleVisibilityChange(hidden) {
    const doc = getDoc();
    if (hidden) {
      if (mobile && native && doc?.lan?.enabled) {
        const deadline = Date.now() + 4000;
        let flushTimer = null;
        await Promise.race([
          getQueue().catch(() => {}),
          new Promise((r) => { flushTimer = setTimeout(r, 2000); }),
        ]).finally(() => clearTimeout(flushTimer));
        while (lanBusy && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 100));
        }
        if (typeof document !== 'undefined' && !document.hidden) return;
        lanPausedForBackground = true;
        await getInvoke()('lan_stop').catch(() => {});
      }
      return;
    }
    if (native && doc?.lan?.enabled) {
      if (lanPausedForBackground) {
        lanPausedForBackground = false;
        const name = doc.lan.name?.trim() || (await lanDeviceName());
        const args = startArgs(name, doc.lan.irohEnabled, doc.lan.relayUrl);
        await getInvoke()('lan_start', args).catch((error) => {
          lanError = String(error);
          onStatus();
        });
      }
      pollLan();
    }
  }

  function start() {
    if (!native) return;
    lanStopped = false;
    const listen = typeof window !== 'undefined' ? window.__TAURI__?.event?.listen : null;
    if (listen) {
      listen('lan-changed', () => scheduleLan())
        .then((unlisten) => {
          if (lanStopped) unlisten();
          else lanUnlisten = unlisten;
        })
        .catch((error) => {
          lanError = String(error);
          onStatus();
        });
    }
    const tick = () => {
      if (lanStopped) return;
      lanInterval = setTimeout(() => { pollLan(); tick(); }, 60000 + Math.random() * 15000);
    };
    tick();
    if (getDoc()?.lan?.enabled) {
      configureLan(true).catch((error) => {
        lanError = String(error);
        onStatus();
      });
    }
  }

  function stop() {
    lanStopped = true;
    lanUnlisten?.();
    lanUnlisten = null;
    clearTimeout(lanInterval);
    clearTimeout(lanTimer);
    lanInterval = null;
    lanTimer = null;
  }

  return {
    get lanBusy() { return lanBusy; },
    set lanBusy(v) { lanBusy = v; },
    get lanError() { return lanError; },
    set lanError(v) { lanError = v; },
    get lanTimer() { return lanTimer; },
    set lanTimer(v) { lanTimer = v; },
    get lanPausedForBackground() { return lanPausedForBackground; },
    set lanPausedForBackground(v) { lanPausedForBackground = v; },
    lanDeviceName,
    configureLan,
    scheduleLan,
    syncLan,
    pollLan,
    handleVisibilityChange,
    start,
    stop,
  };
}
