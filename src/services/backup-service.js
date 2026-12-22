/* Portable v3 backup export, import validation, diff preview, and merge application. */
import {
  PROTOCOL_VERSION,
  canonical,
  currentEntities,
  exportDocument,
  importRevisionsAsEdits,
  mergeRevisions,
  newDocument,
} from '../domain/sync-model.js';

export function createBackupPayload(doc, view) {
  return exportDocument(doc, view);
}

export async function prepareBackupImport(parsed) {
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    parsed.schemaVersion !== 3 ||
    parsed.syncData?.protocolVersion !== PROTOCOL_VERSION ||
    !Array.isArray(parsed.syncData.revisions)
  ) {
    throw new Error('仅支持导入 v3 格式备份文件');
  }
  const source = newDocument();
  mergeRevisions(source, parsed.syncData.revisions);
  return source.revisions;
}

export function previewBackupImport(doc, revisions) {
  const source = newDocument();
  mergeRevisions(source, revisions);
  const current = currentEntities(doc);
  const counts = { added: 0, updated: 0, deleted: 0 };
  for (const [key, r] of currentEntities(source)) {
    const old = current.get(key);
    if (old && old.deleted === r.deleted && canonical(old.payload) === canonical(r.payload)) continue;
    if (r.deleted) counts.deleted++;
    else if (!old || old.deleted) counts.added++;
    else counts.updated++;
  }
  return counts;
}

export function applyBackupImport(doc, revisions) {
  importRevisionsAsEdits(doc, revisions);
}
