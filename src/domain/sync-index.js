/* Pure incremental WeakMap DAG index cache for v3 Revision documents.
 * Supports O(delta) append indexing and automatic full rebuild on alias merges or mutations. */

const compareText = (a, b) => (a === b ? 0 : a < b ? -1 : 1);

export const entityKey = (r) => `${r.entityType}:${r.entityId}`;

export function compareRevision(a, b) {
  return (
    a.modifiedAt - b.modifiedAt ||
    a.logicalCounter - b.logicalCounter ||
    compareText(a.deviceId, b.deviceId) ||
    compareText(a.revisionId, b.revisionId)
  );
}

const indexCache = new WeakMap();

function findRoot(parent, key) {
  let cur = key;
  while (parent.has(cur)) cur = parent.get(cur);
  return cur;
}

function createEmptyIndex(revisions) {
  return {
    revisionsRef: revisions,
    processedCount: 0,
    lastRevisionId: null,
    parent: new Map(),
    names: new Map(),
    aliases: new Map(),
    byId: new Map(),
    valid: new Set(),
    pending: new Map(),
    waiters: new Map(),
    parentsUsed: new Set(),
    heads: new Map(),
    current: new Map(),
  };
}

function indexKeyOf(idx, r) {
  const raw = entityKey(r);
  return idx.aliases.get(raw) || raw;
}

function registerCategoryAlias(idx, r) {
  if (r.entityType !== 'projects' && r.entityType !== 'tags') return false;
  const key = entityKey(r);
  const norm = `${r.entityType}:${r.payload.name.trim().normalize('NFKC').toLowerCase()}`;
  let merged = false;
  if (idx.names.has(norm)) {
    const a = findRoot(idx.parent, key);
    const b = findRoot(idx.parent, idx.names.get(norm));
    if (a !== b) {
      const [winner, loser] = a < b ? [a, b] : [b, a];
      idx.parent.set(loser, winner);
      merged = true;
    }
  } else {
    idx.names.set(norm, key);
  }
  idx.aliases.set(key, findRoot(idx.parent, key));
  return merged;
}

function activateRevision(idx, initial) {
  const queue = [initial];
  for (let qi = 0; qi < queue.length; qi++) {
    const cur = queue[qi];
    if (idx.valid.has(cur.revisionId)) continue;
    idx.valid.add(cur.revisionId);
    const key = indexKeyOf(idx, cur);

    let list = idx.heads.get(key);
    if (!list) {
      list = [];
      idx.heads.set(key, list);
    }
    if (cur.parentRevisionIds.length) {
      const consumed = new Set(cur.parentRevisionIds);
      for (const p of consumed) idx.parentsUsed.add(p);
      let write = 0;
      for (let i = 0; i < list.length; i++) {
        if (!consumed.has(list[i].revisionId)) list[write++] = list[i];
      }
      list.length = write;
    }
    if (!idx.parentsUsed.has(cur.revisionId)) {
      list.push(cur);
      if (list.length > 1) list.sort(compareRevision);
    }
    if (list.length > 0) idx.current.set(key, list[list.length - 1]);

    const waiting = idx.waiters.get(cur.revisionId);
    if (waiting) {
      idx.waiters.delete(cur.revisionId);
      for (const childId of waiting) {
        const entry = idx.pending.get(childId);
        if (!entry) continue;
        if (indexKeyOf(idx, entry.rev) === key) {
          entry.unresolved.delete(cur.revisionId);
          if (entry.unresolved.size === 0) {
            idx.pending.delete(childId);
            queue.push(entry.rev);
          }
        }
      }
    }
  }
}

function appendRevisionsToIndex(idx, revisions, start) {
  for (let i = start; i < revisions.length; i++) {
    const r = revisions[i];
    if (registerCategoryAlias(idx, r)) return false;
    idx.byId.set(r.revisionId, r);
    const key = indexKeyOf(idx, r);
    const unresolved = [];
    for (const p of r.parentRevisionIds) {
      if (!idx.valid.has(p) || indexKeyOf(idx, idx.byId.get(p)) !== key) {
        unresolved.push(p);
      }
    }
    if (unresolved.length) {
      idx.pending.set(r.revisionId, { rev: r, unresolved: new Set(unresolved) });
      for (const p of unresolved) {
        let set = idx.waiters.get(p);
        if (!set) { set = new Set(); idx.waiters.set(p, set); }
        set.add(r.revisionId);
      }
    } else {
      activateRevision(idx, r);
    }
  }
  idx.processedCount = revisions.length;
  idx.lastRevisionId = revisions.length ? revisions[revisions.length - 1].revisionId : null;
  return true;
}

function buildFullIndex(doc) {
  const revisions = doc.revisions;
  const idx = createEmptyIndex(revisions);
  for (const r of revisions) registerCategoryAlias(idx, r);
  for (const r of revisions) {
    if (r.entityType === 'projects' || r.entityType === 'tags') {
      const k = entityKey(r);
      idx.aliases.set(k, findRoot(idx.parent, k));
    }
  }
  const dependencies = new Map();
  const children = new Map();
  const ready = [];
  for (const r of revisions) idx.byId.set(r.revisionId, r);
  for (const r of revisions) {
    const rk = indexKeyOf(idx, r);
    let missing = 0;
    for (const id of r.parentRevisionIds) {
      missing++;
      const parentRev = idx.byId.get(id);
      if (parentRev && indexKeyOf(idx, parentRev) === rk) {
        let list = children.get(id);
        if (!list) { list = []; children.set(id, list); }
        list.push(r.revisionId);
      }
    }
    dependencies.set(r.revisionId, missing);
    if (!missing) ready.push(r.revisionId);
  }
  for (let i = 0; i < ready.length; i++) {
    const id = ready[i];
    idx.valid.add(id);
    for (const child of children.get(id) || []) {
      const next = dependencies.get(child) - 1;
      dependencies.set(child, next);
      if (next === 0) ready.push(child);
    }
  }
  for (const r of revisions) {
    if (idx.valid.has(r.revisionId)) {
      for (const p of r.parentRevisionIds) idx.parentsUsed.add(p);
    } else {
      const rk = indexKeyOf(idx, r);
      const unresolved = new Set();
      for (const p of r.parentRevisionIds) {
        const parentRev = idx.byId.get(p);
        if (!idx.valid.has(p) || !parentRev || indexKeyOf(idx, parentRev) !== rk) {
          unresolved.add(p);
          let set = idx.waiters.get(p);
          if (!set) { set = new Set(); idx.waiters.set(p, set); }
          set.add(r.revisionId);
        }
      }
      if (unresolved.size) idx.pending.set(r.revisionId, { rev: r, unresolved });
    }
  }
  for (const r of revisions) {
    if (idx.valid.has(r.revisionId) && !idx.parentsUsed.has(r.revisionId)) {
      const key = indexKeyOf(idx, r);
      let list = idx.heads.get(key);
      if (!list) { list = []; idx.heads.set(key, list); }
      list.push(r);
    }
  }
  for (const [key, list] of idx.heads) {
    if (list.length > 1) list.sort(compareRevision);
    idx.current.set(key, list[list.length - 1]);
  }
  idx.processedCount = revisions.length;
  idx.lastRevisionId = revisions.length ? revisions[revisions.length - 1].revisionId : null;
  indexCache.set(doc, idx);
  return idx;
}

export function getDocIndex(doc) {
  const revisions = doc.revisions;
  const cached = indexCache.get(doc);
  if (
    cached &&
    cached.revisionsRef === revisions &&
    revisions.length >= cached.processedCount &&
    (cached.processedCount === 0 || revisions[cached.processedCount - 1]?.revisionId === cached.lastRevisionId)
  ) {
    if (revisions.length === cached.processedCount) return cached;
    if (appendRevisionsToIndex(cached, revisions, cached.processedCount)) return cached;
  }
  return buildFullIndex(doc);
}
