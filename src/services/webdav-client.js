/* WebDAV protocol client & immutable change-batch synchronizer. */
import { PROTOCOL_VERSION, digest, mergeRevisions, conflicts } from '../domain/sync-model.js';

export function createWebDavClient({
  getInvoke,
  native = false,
  getDoc,
  persist,
  refresh,
  isLanBusy,
  canSync,
  onStatus,
  onNotice,
  onSyncRequest,
}) {
  let busy = false;
  let error = '';
  let timer = null;
  let retryAt = 0;
  let failures = 0;

  function schedule() {
    clearTimeout(timer);
    if (getDoc()?.sync?.enabled) {
      timer = setTimeout(() => onSyncRequest().catch(() => {}), 2500);
    }
  }

  function status() {
    const doc = getDoc();
    return {
      busy,
      error,
      pending: doc.outbox.length,
      conflicts: conflicts(doc).length,
      lastSuccess: doc.sync.lastSuccess,
      enabled: doc.sync.enabled,
    };
  }

  async function configure(config, password) {
    if (busy) throw new Error('同步进行中，请完成后再修改连接');
    if (!native) throw new Error('WebDAV 连接仅在客户端应用中可用');
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(config.spaceId)) {
      throw new Error('同步空间名称仅允许字母、数字、下划线和短横线');
    }
    const doc = getDoc();
    const changed =
      doc.sync.url !== config.url ||
      doc.sync.username !== config.username ||
      doc.sync.spaceId !== config.spaceId;
    if (password) await getInvoke()('sync_set_password', { config, password });
    if (changed) {
      doc.knownObjects = {};
      doc.outbox = doc.revisions.map((r) => r.revisionId);
      delete doc.pendingBatch;
    }
    Object.assign(doc.sync, config);
    await persist();
    onStatus();
    schedule();
  }

  async function request(path, method, body = null) {
    const doc = getDoc();
    return getInvoke()('dav_request', {
      config: { url: doc.sync.url, username: doc.sync.username },
      path,
      method,
      body,
      etag: null,
    });
  }

  async function mkdir(path) {
    const r = await request(path, 'MKCOL');
    if (![200, 201, 204, 405].includes(r.status)) throw new Error(`创建同步目录失败（${r.status}）`);
  }

  async function immutable(path, body) {
    const put = await request(path, 'PUT', body);
    if (![200, 201, 204, 412].includes(put.status)) throw new Error(`上传失败（${put.status}）`);
    const read = await request(path, 'GET');
    if (read.status !== 200 || read.body !== body) throw new Error('远端文件校验失败，上传队列已保留');
  }

  async function ensureSpace() {
    const doc = getDoc();
    const root = `floating-todo/${doc.sync.spaceId}/`;
    await mkdir('floating-todo/');
    await mkdir(root);
    let response = await request(root + 'manifest.json', 'GET');
    if (response.status === 404) {
      const manifest = {
        protocolVersion: PROTOCOL_VERSION,
        spaceId: doc.sync.spaceId,
        timeZone: doc.sync.timeZone,
      };
      await immutable(root + 'manifest.json', JSON.stringify(manifest));
      response = await request(root + 'manifest.json', 'GET');
    }
    if (response.status !== 200) throw new Error(`无法读取同步空间（${response.status}）`);
    const manifest = JSON.parse(response.body);
    if (manifest.protocolVersion !== PROTOCOL_VERSION || manifest.spaceId !== doc.sync.spaceId) {
      throw new Error('同步空间协议不兼容');
    }
    if (manifest.timeZone !== doc.sync.timeZone) {
      throw new Error('同步空间时区不同，已停止同步以避免日期错位');
    }
    await mkdir(root + 'changes/');
    await mkdir(root + `changes/${doc.deviceId}/`);
    return root;
  }

  async function pull(root) {
    const doc = getDoc();
    const dirs = await request(root + 'changes/', 'PROPFIND');
    if (dirs.status !== 207) throw new Error(`读取同步目录失败（${dirs.status}）`);
    let changed = false;
    for (const dir of dirs.entries) {
      if (
        !dir.collection ||
        !dir.path.startsWith(root + 'changes/') ||
        !/^[a-zA-Z0-9_-]+\/$/.test(dir.path.slice((root + 'changes/').length))
      ) {
        continue;
      }
      const files = await request(dir.path, 'PROPFIND');
      if (files.status !== 207) throw new Error(`读取设备目录失败（${files.status}）`);
      for (const file of files.entries) {
        if (
          file.collection ||
          !file.path.startsWith(dir.path) ||
          !/^[a-zA-Z0-9_-]+\.json$/.test(file.path.slice(dir.path.length)) ||
          doc.knownObjects[file.path]
        ) {
          continue;
        }
        const response = await request(file.path, 'GET');
        if (response.status !== 200) throw new Error(`下载变更失败（${response.status}）`);
        const batch = JSON.parse(response.body);
        if (
          batch.protocolVersion !== PROTOCOL_VERSION ||
          batch.spaceId !== doc.sync.spaceId ||
          batch.batchId + '.json' !== file.path.slice(dir.path.length) ||
          batch.deviceId !== dir.path.split('/').at(-2) ||
          !Array.isArray(batch.revisions)
        ) {
          throw new Error('变更批次信息不匹配');
        }
        if ((await digest(batch.revisions)) !== batch.checksum) throw new Error('变更批次校验失败');
        if (!canSync()) throw new Error('正在编辑，稍后重试同步');
        const added = mergeRevisions(doc, batch.revisions);
        changed = added > 0 || changed;
        doc.knownObjects[file.path] = batch.checksum;
        const saved = persist();
        if (added) refresh();
        await saved;
      }
    }
    return changed;
  }

  async function push(root) {
    const doc = getDoc();
    while (doc.outbox.length) {
      if (!doc.pendingBatch) {
        const byId = new Map(doc.revisions.map((r) => [r.revisionId, r]));
        const slice = doc.outbox.slice(0, 100);
        const missing = new Set(slice.filter((id) => !byId.has(id)));
        if (missing.size) {
          doc.outbox = doc.outbox.filter((id) => !missing.has(id));
          await persist();
          continue;
        }
        const ids = new Set(slice);
        const revisions = doc.revisions.filter((r) => ids.has(r.revisionId));
        const batch = {
          protocolVersion: PROTOCOL_VERSION,
          spaceId: doc.sync.spaceId,
          deviceId: doc.deviceId,
          batchId: crypto.randomUUID(),
          revisions,
          checksum: await digest(revisions),
        };
        doc.pendingBatch = batch;
        await persist();
      }
      const batch = doc.pendingBatch;
      const path = `${root}changes/${batch.deviceId}/${batch.batchId}.json`;
      await immutable(path, JSON.stringify(batch));
      const sent = new Set(batch.revisions.map((r) => r.revisionId));
      doc.outbox = doc.outbox.filter((id) => !sent.has(id));
      doc.knownObjects[path] = batch.checksum;
      delete doc.pendingBatch;
      await persist();
    }
  }

  async function sync(force = false) {
    const doc = getDoc();
    if (busy || isLanBusy() || (!force && !doc.sync.enabled) || !canSync()) return;
    if (!native) throw new Error('请在客户端应用中使用 WebDAV 同步');
    busy = true;
    error = '';
    onStatus();
    const before = new Set(conflicts(doc).map((c) => c.key));
    try {
      await persist();
      const root = await ensureSpace();
      await pull(root);
      await push(root);
      await pull(root);
      doc.sync.lastSuccess = new Date().toISOString();
      failures = 0;
      retryAt = 0;
      await persist();
      const restored = conflicts(doc).filter((c) => !before.has(c.key) && !c.winner.deleted && c.heads.some((r) => r.deleted));
      if (restored.length) {
        onNotice(`${restored.length} 项较新的编辑已恢复被删除的内容，可在同步冲突中查看`);
      }
    } catch (err) {
      error = String(err.message || err);
      failures++;
      retryAt = Date.now() + Math.min(900000, 30000 * 2 ** Math.min(failures, 5));
      throw err;
    } finally {
      busy = false;
      onStatus();
    }
  }

  function clearTimer() {
    clearTimeout(timer);
    timer = null;
  }

  return {
    get busy() { return busy; },
    set busy(v) { busy = v; },
    get error() { return error; },
    set error(v) { error = v; },
    get timer() { return timer; },
    set timer(v) { timer = v; },
    get retryAt() { return retryAt; },
    set retryAt(v) { retryAt = v; },
    get failures() { return failures; },
    set failures(v) { failures = v; },
    schedule,
    clearTimer,
    status,
    configure,
    request,
    mkdir,
    immutable,
    ensureSpace,
    pull,
    push,
    sync,
  };
}
