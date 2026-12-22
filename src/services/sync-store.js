/* Thin SyncStore facade coordinating localRepo, webdavClient, lanController, and backupService. */
import {
  sanitizeLocalSettings,
  localFromView,
  projectView,
  commitView,
  newDocument,
} from '../domain/sync-model.js';
import { createLocalRepo, stripLegacySurfaceSettings } from './local-repo.js';
import { createWebDavClient } from './webdav-client.js';
import { createLanController } from './lan-controller.js';
import {
  createBackupPayload,
  prepareBackupImport,
  previewBackupImport,
  applyBackupImport,
} from './backup-service.js';

const DEFAULT_FOCUS_SYNC_COOLDOWN_MS = 30000;

export class SyncStore {
  /**
   * @param {{
   *   invoke?: any,
   *   native?: boolean,
   *   mobile?: boolean,
   *   onChange?: (view?: any) => void,
   *   onStatus?: () => void,
   *   focusSyncCooldownMs?: number,
   *   lanDebounceMs?: number,
   * }} opts
   */
  constructor({
    invoke,
    native = false,
    mobile = false,
    onChange = () => {},
    onStatus = () => {},
    focusSyncCooldownMs = DEFAULT_FOCUS_SYNC_COOLDOWN_MS,
    lanDebounceMs = 250,
  }) {
    this.invoke = invoke;
    this.native = native;
    this.mobile = mobile;
    this.onChange = onChange;
    this.onStatus = onStatus;
    /** @type {((text: string) => void) | null} */
    this.notice = null;
    /** @type {(() => boolean) | null} */
    this.canSync = null;
    this.focusSyncCooldownMs = focusSyncCooldownMs;
    this.lanDebounceMs = lanDebounceMs;
    this.lastFocusSyncAt = 0;
    this.interval = null;

    this.localRepo = createLocalRepo({
      getInvoke: () => this.invoke,
      native,
      getDoc: () => this.doc,
      setDoc: (next) => { this.doc = next; },
      onMergedRefresh: (notify) => this.refresh(notify),
      onError: (err) => {
        this.webdav.error = `本地保存失败：${err}`;
        this.onStatus();
      },
    });

    this.webdav = createWebDavClient({
      getInvoke: () => this.invoke,
      native,
      getDoc: () => this.doc,
      persist: () => this.persist(),
      refresh: () => this.refresh(),
      isLanBusy: () => this.lan.lanBusy,
      canSync: () => !this.canSync || this.canSync(),
      onStatus: () => this.onStatus(),
      onNotice: (text) => this.notice?.(text),
      onSyncRequest: () => this.sync(),
    });

    this.lan = createLanController({
      getInvoke: () => this.invoke,
      native,
      mobile,
      getDoc: () => this.doc,
      setDoc: (next) => { this.doc = next; },
      getQueue: () => this.localRepo.queue,
      getStorageError: () => this.localRepo.storageError,
      persist: () => this.persist(),
      refresh: () => this.refresh(),
      isWebDavBusy: () => this.webdav.busy,
      scheduleWebDav: () => this.schedule(),
      canSync: () => !this.canSync || this.canSync(),
      onStatus: () => this.onStatus(),
      debounceMs: lanDebounceMs,
    });
  }

  get queue() { return this.localRepo.queue; }
  set queue(v) { this.localRepo.queue = v; }
  get persistedGeneration() { return this.localRepo.persistedGeneration; }
  set persistedGeneration(v) { this.localRepo.persistedGeneration = v; }
  get storageError() { return this.localRepo.storageError; }
  set storageError(v) { this.localRepo.storageError = v; }
  get error() { return this.webdav.error; }
  set error(v) { this.webdav.error = v; }
  get busy() { return this.webdav.busy; }
  set busy(v) { this.webdav.busy = v; }
  get timer() { return this.webdav.timer; }
  set timer(v) { this.webdav.timer = v; }
  get retryAt() { return this.webdav.retryAt; }
  set retryAt(v) { this.webdav.retryAt = v; }
  get failures() { return this.webdav.failures; }
  set failures(v) { this.webdav.failures = v; }
  get lanBusy() { return this.lan.lanBusy; }
  set lanBusy(v) { this.lan.lanBusy = v; }
  get lanError() { return this.lan.lanError; }
  set lanError(v) { this.lan.lanError = v; }
  get lanTimer() { return this.lan.lanTimer; }
  set lanTimer(v) { this.lan.lanTimer = v; }
  get lanPausedForBackground() { return this.lan.lanPausedForBackground; }
  set lanPausedForBackground(v) { this.lan.lanPausedForBackground = v; }

  async init(defaults) {
    this.base = structuredClone(defaults);
    const saved = await this.localRepo.loadOrNull();
    if (saved) {
      this.doc = saved;
      if (stripLegacySurfaceSettings(this.doc)) {
        await this.localRepo.persistMigration().catch(() => {});
      }
    } else {
      this.doc = newDocument();
      this.doc.local = {
        settings: sanitizeLocalSettings(defaults.settings),
        selectedDay: defaults.selectedDay,
        memoExpanded: defaults.memo.expanded,
        colorCounters: structuredClone(defaults.colorCounters),
      };
      await this.persist();
    }
    this.view = projectView(this.doc, this.base);
    return structuredClone(this.view);
  }

  persist() {
    return this.localRepo.persist();
  }

  commit(view) {
    commitView(this.doc, this.view, view);
    this.view = structuredClone(view);
    this.persist();
    this.schedule();
  }

  commitLocal(view) {
    this.doc.local = localFromView(view);
    if (this.view) {
      this.view.settings = sanitizeLocalSettings(view.settings);
      this.view.selectedDay = view.selectedDay;
      if (this.view.memo && view.memo) this.view.memo.expanded = !!view.memo.expanded;
      if (view.colorCounters) this.view.colorCounters = structuredClone(view.colorCounters);
    }
    this.persist();
  }

  refresh(notify = true) {
    this.view = projectView(this.doc, this.base);
    if (notify) this.onChange(structuredClone(this.view));
    return structuredClone(this.view);
  }

  async changed() {
    await this.persist();
    this.refresh();
    this.schedule();
  }

  schedule() { this.webdav.schedule(); }
  status() { return this.webdav.status(); }
  configure(config, password) { return this.webdav.configure(config, password); }
  request(path, method, body = null) { return this.webdav.request(path, method, body); }
  sync(force = false) { return this.webdav.sync(force); }

  lanDeviceName() { return this.lan.lanDeviceName(); }
  configureLan(enabled, name, irohEnabled, relayUrl) { return this.lan.configureLan(enabled, name, irohEnabled, relayUrl); }
  scheduleLan() { this.lan.scheduleLan(); }
  syncLan() { return this.lan.syncLan(); }
  pollLan() { this.lan.pollLan(); }

  async reloadFromDisk() {
    if (this.busy || this.lanBusy) return false;
    const reloaded = await this.localRepo.reloadIfAdvanced();
    if (!reloaded) return false;
    this.refresh();
    this.schedule();
    if (this.native && this.doc.lan?.enabled) this.pollLan();
    return true;
  }

  async handleVisibilityChange(hidden) {
    if (hidden) {
      await this.lan.handleVisibilityChange(true);
      return;
    }
    await this.reloadFromDisk().catch(() => {});
    await this.lan.handleVisibilityChange(false);
    if (this.doc?.sync?.enabled) this.sync().catch(() => {});
  }

  handleFocus() {
    this.reloadFromDisk().catch(() => {});
    if (this.doc.lan?.enabled) this.pollLan();
    const now = Date.now();
    if (this.doc.sync.enabled && now >= this.retryAt && now - this.lastFocusSyncAt >= this.focusSyncCooldownMs) {
      this.lastFocusSyncAt = now;
      this.sync().catch(() => {});
    }
  }

  start() {
    this.interval = setInterval(() => {
      if (Date.now() >= this.retryAt) this.sync().catch(() => {});
    }, 60000);
    this.online = () => {
      this.reloadFromDisk().catch(() => {});
      this.sync().catch(() => {});
      if (this.doc.lan?.enabled) this.pollLan();
    };
    this.onFocus = () => this.handleFocus();
    this.onStorageChanged = () => { this.reloadFromDisk().catch(() => {}); };
    this.onVisibility = () => { this.handleVisibilityChange(document.hidden).catch(() => {}); };
    window.addEventListener('online', this.online);
    window.addEventListener('focus', this.onFocus);
    window.addEventListener('floatingtodo-storage-changed', this.onStorageChanged);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onVisibility);
    this.schedule();
    this.lan.start();
  }

  stop() {
    this.lan.stop();
    clearInterval(this.interval);
    this.webdav.clearTimer();
    if (typeof window !== 'undefined') {
      if (this.online) window.removeEventListener('online', this.online);
      if (this.onFocus) window.removeEventListener('focus', this.onFocus);
      if (this.onStorageChanged) window.removeEventListener('floatingtodo-storage-changed', this.onStorageChanged);
    }
    if (typeof document !== 'undefined' && this.onVisibility) {
      document.removeEventListener('visibilitychange', this.onVisibility);
    }
  }

  backup(view) { return createBackupPayload(this.doc, view); }
  prepareImport(parsed) { return prepareBackupImport(parsed); }
  previewImport(revisions) { return previewBackupImport(this.doc, revisions); }
  async import(revisions) {
    applyBackupImport(this.doc, revisions);
    await this.changed();
  }
}
