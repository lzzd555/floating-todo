import { conflicts, resolveConflict, writeRevision } from '../domain/sync-model.js';
import { esc } from '../shared.js';
import { openModal, renderSwitch, setSwitchState, isSwitchOn } from './modal.js';

const typeName = { task: '待办', projects: '项目', tags: '标签', memo: '备忘录', completion: '打卡', order: '排序' };

function syncPanel(title, { onBack = null, backLabel = '返回设置', exclusive = true, onClose = null } = {}) {
  return openModal({
    title,
    overlayClass: 'overlay sync-overlay',
    panelClass: 'settings sync-settings',
    headerClass: 'sheet-header',
    back: onBack,
    backLabel,
    closeAttr: 'data-sync-close',
    backAttr: 'data-sync-back',
    bodyWrapperAttr: 'data-sync-body',
    exclusive,
    onClose,
  });
}

function message(overlay, text, error = false) {
  const element = overlay.querySelector('[data-sync-message]');
  if (!element) return;
  element.textContent = text;
  element.classList.toggle('sync-error', error);
}

export function openSyncSettings(store, onBack = null) {
  const s = store.doc.sync;
  let update = () => {};
  const listener = () => update();
  const { overlay, close } = syncPanel('WebDAV 同步', {
    onBack,
    onClose: () => window.removeEventListener('todo-sync-status', listener),
  });

  overlay.querySelector('[data-sync-body]').innerHTML = `
    <p class="sync-help">填写相同的地址与空间名称即可多端合并。远端文件未加密，密码存本地凭据存储。</p>
    <label class="sync-field">WebDAV 地址<input type="url" data-sync-url placeholder="https://服务器/dav/" value="${esc(s.url)}" autocomplete="off"></label>
    <label class="sync-field">用户名<input data-sync-user value="${esc(s.username)}" autocomplete="username"></label>
    <label class="sync-field">密码<input data-sync-password type="password" placeholder="留空保留已保存密码" autocomplete="new-password"></label>
    <label class="sync-field">同步空间<input data-sync-space value="${esc(s.spaceId)}" maxlength="80"></label>
    <div class="set-row"><span>自动同步</span>${renderSwitch({ attr: 'data-sync-enabled', label: '自动同步', on: s.enabled })}</div>
    <div class="sync-actions"><button type="button" class="data-btn" data-sync-save>保存设置</button><button type="button" class="data-btn" data-sync-test>测试连接</button><button type="button" class="data-btn" data-sync-now>立即同步</button></div>
    <p class="sync-status" data-sync-status role="status"></p><p class="sync-error" data-sync-message role="alert"></p>
    <button type="button" class="data-btn" data-sync-conflicts>查看同步冲突</button>`;

  update = () => {
    if (!overlay.isConnected) return;
    const status = store.status();
    const statusEl = overlay.querySelector('[data-sync-status]');
    if (!statusEl) return;
    const errLine = status.error ? `\n${status.error}` : '';
    const lastLine = status.lastSuccess
      ? `\n上次同步：${new Date(status.lastSuccess).toLocaleString('zh-CN', { hour12: false })}`
      : '';
    if (!status.configured || !status.enabled) {
      const headline = status.busy
        ? '正在同步…'
        : status.lastSuccess
          ? '未开启自动同步'
          : '未开启同步';
      statusEl.textContent = `${headline}${lastLine}${errLine}`;
      return;
    }
    const parts = [status.busy ? '正在同步…' : '自动同步已开启'];
    parts.push(status.pending ? `待上传 ${status.pending}` : '已同步');
    if (status.conflicts) parts.push(`冲突 ${status.conflicts}`);
    statusEl.textContent = `${parts.join(' · ')}${lastLine}${errLine}`;
  };
  window.addEventListener('todo-sync-status', listener);
  update();

  const save = async () => {
    const urlEl = /** @type {HTMLInputElement} */ (overlay.querySelector('[data-sync-url]'));
    const userEl = /** @type {HTMLInputElement} */ (overlay.querySelector('[data-sync-user]'));
    const spaceEl = /** @type {HTMLInputElement} */ (overlay.querySelector('[data-sync-space]'));
    const passEl = /** @type {HTMLInputElement} */ (overlay.querySelector('[data-sync-password]'));
    await store.configure(
      {
        url: urlEl.value.trim(),
        username: userEl.value.trim(),
        spaceId: spaceEl.value.trim(),
        enabled: isSwitchOn(overlay.querySelector('[data-sync-enabled]')),
      },
      passEl.value,
    );
    passEl.value = '';
  };

  overlay.addEventListener('click', async (e) => {
    const target = e.target instanceof Element ? e.target : null;
    const sw = target?.closest('[data-sync-enabled]');
    if (sw) {
      setSwitchState(sw, !isSwitchOn(sw));
      return;
    }
    const button = /** @type {HTMLButtonElement | null} */ (target?.closest('[data-sync-save], [data-sync-test], [data-sync-now], [data-sync-conflicts]'));
    if (!button) return;
    if (button.hasAttribute('data-sync-conflicts')) {
      close({ restoreFocus: false });
      openConflicts(store, () => openSyncSettings(store, onBack));
      return;
    }
    button.disabled = true;
    message(overlay, '');
    try {
      await save();
      if (button.hasAttribute('data-sync-test')) {
        const response = await store.request('', 'PROPFIND');
        if (response.status !== 207) throw new Error(`连接测试失败（${response.status}）`);
        message(overlay, '连接成功');
      } else if (button.hasAttribute('data-sync-now')) {
        await store.sync(true);
        message(overlay, '同步完成');
      } else {
        message(overlay, '设置已保存');
      }
    } catch (error) {
      message(overlay, String(error.message || error), true);
    } finally {
      button.disabled = false;
      update();
    }
  });
}

function describe(r, store) {
  const p = r.payload;
  if (r.entityType === 'task') {
    return `${p.title}\n${p.detail || ''}\n${p.kind === 'daily' ? '每天' : p.scheduledDate} ${p.time || ''}\n${p.completed ? '已完成' : '未完成'}\n项目：${store.view.projects.find((x) => x.id === p.projectId)?.name || (p.projectId ? '已删除项目' : '无')}\n标签：${p.tagIds.map((id) => store.view.tags.find((x) => x.id === id)?.name || '已删除标签').join('、') || '无'}`;
  }
  if (r.entityType === 'memo') return p.text;
  if (r.entityType === 'completion') return `${p.date} ${p.completed ? '已打卡' : '未打卡'}`;
  if (r.entityType === 'order') return `排序位置：${p.position}`;
  return `${p.name} · ${p.color}`;
}

export function openConflicts(store, onBack = null) {
  const { overlay, close } = syncPanel('同步冲突', { onBack, backLabel: '返回同步设置' });
  const body = overlay.querySelector('[data-sync-body]');
  const list = conflicts(store.doc);
  body.innerHTML = '<p class="sync-help">已采用最新修改，其他并发版本保留在下方。</p><p data-sync-message class="sync-error" role="alert"></p>';
  if (!list.length) body.insertAdjacentHTML('beforeend', '<p>暂无待处理冲突</p>');
  for (const conflict of list) {
    const group = document.createElement('section');
    group.className = 'sync-conflict';
    group.innerHTML = `<h3>${esc(typeName[conflict.winner.entityType])} · ${esc(conflict.winner.payload.title || conflict.winner.payload.name || conflict.winner.payload.date || '')}</h3>`;
    for (const r of [...conflict.heads].reverse()) {
      const card = document.createElement('article');
      card.className = 'sync-version';
      card.innerHTML = `<strong>${r.revisionId === conflict.winner.revisionId ? '当前生效' : '其他版本'}${r.deleted ? ' · 已删除' : ''}</strong><p class="sync-help">${r.modifiedAt ? esc(new Date(r.modifiedAt).toLocaleString('zh-CN', { hour12: false })) : '旧版迁移，修改时间未知'} · ${esc(r.deviceId.slice(0, 8))}</p><pre>${esc(describe(r, store))}</pre><div class="sync-actions"><button type="button" class="link-btn" data-resolve>${r.revisionId === conflict.winner.revisionId ? '保留此版本' : '替换为此版本'}</button><button type="button" class="link-btn" data-edit>编辑后保存</button>${r.entityType === 'task' ? '<button type="button" class="link-btn" data-copy>另存为新任务</button>' : ''}</div>`;
      card.addEventListener('click', async (e) => {
        const target = e.target instanceof Element ? e.target : null;
        const action = target?.closest('[data-resolve], [data-edit], [data-copy]');
        if (!action) return;
        try {
          if (action.hasAttribute('data-edit')) {
            editVersion(store, conflict, r, () => {
              close({ restoreFocus: false });
              openConflicts(store, onBack);
            });
            return;
          }
          if (action.hasAttribute('data-copy')) {
            const payload = { ...structuredClone(r.payload), id: crypto.randomUUID(), createdAt: Date.now() };
            writeRevision(store.doc, 'task', payload.id, payload);
          } else {
            const latest = conflicts(store.doc).find((c) => c.key === conflict.key);
            if (!latest || latest.heads.map((h) => h.revisionId).sort().join() !== conflict.heads.map((h) => h.revisionId).sort().join()) {
              throw new Error('冲突状态已变化，请重新打开');
            }
            resolveConflict(store.doc, conflict.key, r);
          }
          await store.changed();
          close({ restoreFocus: false });
          openConflicts(store, onBack);
        } catch (error) {
          message(overlay, String(error.message || error), true);
        }
      });
      group.append(card);
    }
    body.append(group);
  }
}

function editVersion(store, conflict, revision, done) {
  const { overlay, close } = syncPanel('编辑冲突版本', { exclusive: false });
  const body = overlay.querySelector('[data-sync-body]');
  const p = revision.payload;
  const field = (name, label, value, type = 'text') =>
    `<label class="sync-field">${label}<input data-field="${name}" type="${type}" value="${esc(value)}"></label>`;
  let fields = '';
  if (revision.entityType === 'task') {
    fields = field('title', '标题', p.title) +
      `<label class="sync-field">详情<textarea data-field="detail">${esc(p.detail)}</textarea></label>` +
      (p.kind === 'one_off' ? field('scheduledDate', '日期', p.scheduledDate, 'date') : '') +
      field('time', '提醒时间', p.time, 'time');
    fields += `<label class="sync-field">项目<select data-field="projectId"><option value="">无项目</option>${store.view.projects.map((x) => `<option value="${esc(x.id)}" ${x.id === p.projectId ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label>`;
    fields += `<label class="sync-field">标签（可多选）<select multiple data-field="tagIds">${store.view.tags.map((x) => `<option value="${esc(x.id)}" ${p.tagIds.includes(x.id) ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label>`;
  } else if (revision.entityType === 'memo') {
    fields = `<label class="sync-field">正文<textarea data-field="text">${esc(p.text)}</textarea></label>`;
  } else if (['projects', 'tags'].includes(revision.entityType)) {
    fields = field('name', '名称', p.name) + field('color', '颜色', p.color, 'color');
  } else if (revision.entityType === 'order') {
    fields = field('position', '排序位置', p.position, 'number');
  }
  if (revision.entityType === 'completion' || (revision.entityType === 'task' && p.kind === 'one_off')) {
    fields += `<label class="sync-check"><input data-field="completed" type="checkbox" ${p.completed ? 'checked' : ''}>已完成</label>`;
  }
  body.innerHTML = fields + '<p class="sync-help">保存后将替换当前版本并解决冲突。</p><p data-sync-message class="sync-error"></p><button type="button" class="data-btn" data-save-version>保存并同步</button>';
  /** @type {HTMLButtonElement} */ (body.querySelector('[data-save-version]')).onclick = async () => {
    try {
      const latest = conflicts(store.doc).find((c) => c.key === conflict.key);
      if (!latest || latest.heads.map((h) => h.revisionId).sort().join() !== conflict.heads.map((h) => h.revisionId).sort().join()) {
        throw new Error('冲突状态已变化，请重新打开');
      }
      const payload = structuredClone(p);
      body.querySelectorAll('[data-field]').forEach((el) => {
        const input = /** @type {HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement} */ (el);
        const key = input.dataset.field;
        payload[key] = key === 'tagIds'
          ? [.../** @type {HTMLSelectElement} */ (input).selectedOptions].map((option) => option.value)
          : input instanceof HTMLInputElement && input.type === 'checkbox'
            ? input.checked
            : input instanceof HTMLInputElement && input.type === 'number'
              ? Number(input.value)
              : input.value;
      });
      if ('projectId' in payload && !payload.projectId) payload.projectId = null;
      if ('title' in payload && !payload.title.trim()) throw new Error('标题不能为空');
      if ('time' in payload && !payload.time) payload.time = null;
      writeRevision(store.doc, revision.entityType, revision.entityId, payload, { resolve: true });
      await store.changed();
      close({ restoreFocus: false });
      done();
    } catch (error) {
      message(overlay, String(error.message || error), true);
    }
  };
}

export function confirmImport(counts, apply) {
  const { overlay, close } = syncPanel('导入备份');
  overlay.querySelector('[data-sync-body]').innerHTML = `<p>将新增 ${counts.added} 项、更新 ${counts.updated} 项、删除 ${counts.deleted} 项。</p><p class="sync-help">本机独有待办与设置会保留。</p><p data-sync-message class="sync-error"></p><button type="button" class="data-btn" data-import-confirm>确认导入</button>`;
  /** @type {HTMLButtonElement} */ (overlay.querySelector('[data-import-confirm]')).onclick = async (e) => {
    const btn = /** @type {HTMLButtonElement} */ (e.currentTarget);
    btn.disabled = true;
    try {
      await apply();
      close();
    } catch (error) {
      message(overlay, String(error.message || error), true);
      btn.disabled = false;
    }
  };
}
