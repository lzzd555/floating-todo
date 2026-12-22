/* Classification filter bar, row metadata pills, and project/tag management sheets. */
import { PALETTE, createCategory, updateCategory, categoryCount, removeCategory, matchesFilters } from '../domain/classification.js';
import { esc, hexToRgb } from '../shared.js';
import { openModal } from './modal.js';
import { showToast, clearToast } from './toast.js';
import { createCategoryAutocomplete } from './category-autocomplete.js';

const dot = (color) => `<span class="tag-dot" style="--category-color:${color}" aria-hidden="true"></span>`;
const label = (kind) => (kind === 'projects' ? '项目' : '标签');

export function createClassificationUI({ getState, save, render, openSettings }) {
  const filters = { project: '', tags: [] };
  const autocomplete = createCategoryAutocomplete({ getState });

  function cleanFilters() {
    const state = getState();
    if (filters.project && filters.project !== 'none' && !state.projects.some((p) => p.id === filters.project)) {
      filters.project = '';
    }
    filters.tags = filters.tags.filter((id) => state.tags.some((t) => t.id === id));
  }
  function filtered(task) { cleanFilters(); return matchesFilters(task, filters); }
  function hasFilters() { cleanFilters(); return !!(filters.project || filters.tags.length); }
  function clearFilters() { filters.project = ''; filters.tags = []; render(); }

  function filterBar() {
    cleanFilters();
    const state = getState();
    if (!state.projects.length && !state.tags.length && !hasFilters()) return '';
    const project = state.projects.find((p) => p.id === filters.project);
    const projectTitle = project?.name || (filters.project === 'none' ? '无项目' : '全部项目');
    const caret = '<span class="filter-caret" aria-hidden="true"><svg viewBox="0 0 10 6" width="9" height="6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="1.5 1.5 5 4.8 8.5 1.5"/></svg></span>';
    return `<div class="filter-bar" aria-label="分类筛选">
      <button type="button" data-class-ui="filter-projects" class="filter-chip ${filters.project ? 'selected' : ''}" title="${esc(projectTitle)}">${project ? dot(project.color) : '<span>+</span>'}<span>${esc(projectTitle)}</span>${caret}</button>
      <button type="button" data-class-ui="filter-tags" class="filter-chip ${filters.tags.length ? 'selected' : ''}"><span>#</span><span>${filters.tags.length ? `标签 · ${filters.tags.length}` : '全部标签'}</span>${caret}</button>
      ${hasFilters() ? '<button type="button" data-class-ui="clear" class="filter-clear" aria-label="清除分类筛选" title="清除筛选">×</button>' : ''}
    </div>`;
  }

  function rowStyle(task) {
    const project = getState().projects.find((p) => p.id === task.projectId);
    if (!project) return '';
    const rgb = hexToRgb(project.color, ',');
    return rgb ? ` style="--project-rgb:${rgb}" data-project-color` : '';
  }

  function rowMetadata(task, compact = false) {
    const state = getState();
    const tags = task.tagIds.map((id) => state.tags.find((t) => t.id === id)).filter(Boolean);
    const project = state.projects.find((p) => p.id === task.projectId);
    if (!tags.length && !project) return '';
    const limit = compact ? 3 : 4;
    const ariaText = [project?.name, ...tags.map((t) => t.name)].filter(Boolean).join('、');
    const titleText = [project ? '项目：' + project.name : '', ...tags.map((t) => '#' + t.name)].filter(Boolean).join(' · ');
    if (compact) {
      return `<button type="button" class="task-categories" data-class-ui="task" data-task="${esc(task.id)}" aria-label="编辑项目与标签：${esc(ariaText)}" title="${esc(titleText)}">
        ${tags.slice(0, limit).map((t) => `<span title="${esc(t.name)}">${dot(t.color)}</span>`).join('')}
        ${tags.length > limit ? `<span class="tag-overflow">+${tags.length - limit}</span>` : ''}
        ${!tags.length && project ? `<span title="${esc(project.name)}">${dot(project.color)}</span>` : ''}
      </button>`;
    }
    const projectHtml = project
      ? `<span class="project-badge" style="--category-color:${project.color}"><span class="project-dot" aria-hidden="true"></span><span class="project-caption">${esc(project.name)}</span></span>`
      : '';
    const tagsHtml = tags.slice(0, limit)
      .map((t) => `<span class="tag-pill" title="#${esc(t.name)}">${dot(t.color)}<span class="tag-name">${esc(t.name)}</span></span>`)
      .join('');
    const overflowHtml = tags.length > limit ? `<span class="tag-overflow">+${tags.length - limit}</span>` : '';
    return `<button type="button" class="task-categories" data-class-ui="task" data-task="${esc(task.id)}" aria-label="编辑项目与标签：${esc(ariaText)}" title="${esc(titleText)}">${projectHtml}${tagsHtml}${overflowHtml}</button>`;
  }

  function modal(title, body, back = null) {
    autocomplete.close();
    return openModal({
      title,
      bodyHtml: body,
      overlayClass: 'overlay classification-overlay',
      panelClass: 'settings category-panel',
      headerClass: 'category-header',
      back,
      closeAttr: 'data-panel="close"',
      backAttr: 'data-panel="back"',
      closeBtnClass: 'icon-btn',
      footerHtml: '<div class="category-error" role="alert"></div>',
    });
  }

  function openFilters(kind) {
    const state = getState();
    const body = kind === 'projects'
      ? `<div class="category-options">${[{ id: '', name: '全部项目' }, { id: 'none', name: '无项目' }, ...state.projects].map((p) => `<button type="button" data-filter-project="${esc(p.id)}" class="category-option ${p.id === filters.project ? 'selected' : ''}">${p.color ? dot(p.color) : ''}<span>${esc(p.name)}</span>${p.id === filters.project ? '<span>✓</span>' : ''}</button>`).join('')}</div>`
      : `<p class="category-hint">显示匹配任一所选标签的任务</p><button type="button" class="link-btn" data-filter-all>全部标签</button><div class="category-options">${state.tags.map((t) => `<label class="category-option"><input type="checkbox" value="${esc(t.id)}" ${filters.tags.includes(t.id) ? 'checked' : ''}>${dot(t.color)}<span>${esc(t.name)}</span></label>`).join('') || '<p class="category-hint">在任务中输入 #标签名 即可创建</p>'}</div><button type="button" class="data-btn" data-panel="close">完成</button>`;
    const { overlay, close } = modal('筛选' + label(kind), body);
    overlay.addEventListener('click', (e) => {
      const target = e.target instanceof Element ? e.target : null;
      const project = /** @type {HTMLElement | null} */ (target?.closest('[data-filter-project]'));
      if (project) { filters.project = project.dataset.filterProject; close(); render(); return; }
      if (target?.closest('[data-filter-all]')) { filters.tags = []; close(); render(); }
    });
    overlay.addEventListener('change', () => {
      filters.tags = [...overlay.querySelectorAll('input:checked')].map((el) => /** @type {HTMLInputElement} */ (el).value);
      render();
    });
  }

  function metadataFields(task) {
    const state = getState();
    return `<div class="metadata-fields"><label class="category-field">项目<select data-metadata-project aria-label="任务项目"><option value="">无项目</option>${state.projects.map((p) => `<option value="${esc(p.id)}" ${task.projectId === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label><div class="category-field">标签<div class="metadata-tags">${state.tags.map((t) => `<label><input data-metadata-tag type="checkbox" value="${esc(t.id)}" ${task.tagIds.includes(t.id) ? 'checked' : ''}>${dot(t.color)}<span>${esc(t.name)}</span></label>`).join('') || '<span class="category-hint">输入 #标签名 可创建标签</span>'}</div></div></div>`;
  }

  function readMetadata(container) {
    return {
      projectId: container.querySelector('[data-metadata-project]').value || null,
      tagIds: [...container.querySelectorAll('[data-metadata-tag]:checked')].map((el) => el.value),
    };
  }

  function openTaskCategories(task) {
    const { overlay, close } = modal('任务分类', `<p class="category-hint">${esc(task.title)}</p>${metadataFields(task)}<button type="button" class="data-btn" data-save-metadata>保存</button>`);
    /** @type {HTMLButtonElement} */ (overlay.querySelector('[data-save-metadata]')).onclick = () => {
      Object.assign(task, readMetadata(overlay));
      save();
      close();
      render();
      if (!filtered(task)) showToast('任务已保存，当前筛选未包含它', true);
    };
  }

  function openManager(kind = 'projects', returnToSettings = openSettings) {
    const state = getState();
    const nextColor = PALETTE[(state.colorCounters?.[kind] || 0) % PALETTE.length];
    const body = `<div class="seg-control" aria-label="分类类型"><button type="button" data-kind="projects" class="${kind === 'projects' ? 'on' : ''}">项目</button><button type="button" data-kind="tags" class="${kind === 'tags' ? 'on' : ''}">标签</button></div>
      <div class="category-create">
        <label class="category-color" title="选择颜色"><span class="sr-only">新${label(kind)}颜色</span><input type="color" value="${nextColor}" data-entry-create-color></label>
        <input class="category-create-input" placeholder="新建${label(kind)}名称" aria-label="新建${label(kind)}名称" data-entry-create-name>
        <button type="button" class="data-btn category-create-btn" data-entry-create-btn>+ 新建</button>
      </div>
      <div class="category-list">${state[kind].map((entry) => `<div class="category-entry" data-entry="${esc(entry.id)}"><div class="category-entry-main"><label class="category-color" title="修改颜色"><span class="sr-only">${esc(entry.name)}的颜色</span><input type="color" value="${entry.color}" data-entry-color></label><input class="category-name" aria-label="${label(kind)}名称" value="${esc(entry.name)}" data-entry-name><button type="button" class="icon-btn" data-entry-delete title="删除${label(kind)}" aria-label="删除${esc(entry.name)}">×</button></div><div class="category-entry-bottom"><span>${categoryCount(state, kind, entry.id)} 个任务</span><div class="category-palette">${PALETTE.map((color) => `<button type="button" style="--category-color:${color}" class="palette-swatch" data-palette="${color}" aria-label="使用颜色 ${color}" title="${color}"></button>`).join('')}</div></div></div>`).join('') || `<div class="category-empty">暂无${label(kind)}</div>`}</div>`;
    const { overlay } = modal('项目与标签', body, returnToSettings);
    const error = overlay.querySelector('.category-error');
    const createEntry = () => {
      const nameInput = /** @type {HTMLInputElement | null} */ (overlay.querySelector('[data-entry-create-name]'));
      const colorInput = /** @type {HTMLInputElement | null} */ (overlay.querySelector('[data-entry-create-color]'));
      try {
        createCategory(getState(), kind, nameInput?.value || '', colorInput?.value || null);
        save();
        render();
        openManager(kind, returnToSettings);
      } catch (e) {
        error.textContent = e.message;
        nameInput?.focus();
      }
    };
    const change = (id, values) => {
      try { updateCategory(getState(), kind, id, values); save(); render(); error.textContent = ''; return true; }
      catch (e) { error.textContent = e.message; return false; }
    };
    overlay.addEventListener('change', (e) => {
      const target = e.target;
      if (!(target instanceof HTMLInputElement)) return;
      const row = /** @type {HTMLElement | null} */ (target.closest('[data-entry]'));
      if (!row) return;
      if (target.matches('[data-entry-name]')) {
        const ok = change(row.dataset.entry, { name: target.value });
        if (ok) {
          const updated = getState()[kind].find((t) => t.id === row.dataset.entry);
          if (updated) target.value = updated.name;
          target.removeAttribute('aria-invalid');
        } else target.setAttribute('aria-invalid', 'true');
      }
      if (target.matches('[data-entry-color]')) change(row.dataset.entry, { color: target.value });
    });
    overlay.addEventListener('keydown', (e) => {
      const target = e.target;
      if (!(target instanceof HTMLInputElement)) return;
      if (e.key === 'Enter' && target.matches('[data-entry-create-name]') && !e.isComposing) { e.preventDefault(); createEntry(); return; }
      if (e.key === 'Enter' && target.matches('[data-entry-name]') && !e.isComposing) { e.preventDefault(); target.blur(); }
    });
    overlay.addEventListener('click', (e) => {
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest('[data-entry-create-btn]')) { createEntry(); return; }
      const tab = /** @type {HTMLElement | null} */ (target?.closest('[data-kind]'));
      if (tab) { openManager(tab.dataset.kind, returnToSettings); return; }
      const row = /** @type {HTMLElement | null} */ (target?.closest('[data-entry]'));
      if (!row) return;
      const swatch = /** @type {HTMLElement | null} */ (target?.closest('[data-palette]'));
      if (swatch && change(row.dataset.entry, { color: swatch.dataset.palette })) {
        const colorInput = /** @type {HTMLInputElement | null} */ (row.querySelector('[data-entry-color]'));
        if (colorInput) colorInput.value = swatch.dataset.palette;
      }
      if (target?.closest('[data-entry-delete]')) {
        const id = row.dataset.entry;
        const entry = getState()[kind].find((p) => p.id === id);
        if (!entry) { openManager(kind, returnToSettings); return; }
        const count = categoryCount(getState(), kind, id);
        const finish = (deleteTasks) => {
          removeCategory(getState(), kind, id, deleteTasks);
          cleanFilters();
          save();
          render();
          openManager(kind, returnToSettings);
        };
        if (kind === 'tags' || count === 0) finish(false);
        else {
          const { overlay: confirmOverlay } = modal('删除项目', `<p class="category-hint">「${esc(entry.name)}」关联 ${count} 个任务，包含所有日期和每天常驻任务。</p><button type="button" class="data-btn" data-delete="keep">保留任务，仅删除项目</button><button type="button" class="data-btn danger" data-delete="tasks">同时删除 ${count} 个任务</button><button type="button" class="data-btn" data-delete="cancel">取消</button>`);
          confirmOverlay.addEventListener('click', (ev) => {
            const evTarget = ev.target instanceof Element ? ev.target : null;
            const button = /** @type {HTMLElement | null} */ (evTarget?.closest('[data-delete]'));
            if (!button) return;
            if (button.dataset.delete === 'cancel') openManager(kind, returnToSettings);
            else finish(button.dataset.delete === 'tasks');
          });
        }
      }
    });
  }

  const onDocClick = (e) => {
    const target = e.target instanceof Element ? e.target : null;
    const button = /** @type {HTMLElement | null} */ (target?.closest('[data-class-ui]'));
    if (button) {
      const action = button.dataset.classUi;
      if (action === 'clear') { clearFilters(); clearToast(); }
      if (action === 'filter-projects') openFilters('projects');
      if (action === 'filter-tags') openFilters('tags');
      if (action === 'task') {
        const state = getState();
        const task = [...Object.values(state.itemsByDay).flat(), ...state.recurringItems].find((t) => t.id === button.dataset.task);
        if (task) openTaskCategories(task);
      }
    }
    autocomplete.handleClick(e.target);
  };
  document.addEventListener('click', onDocClick);

  return {
    filters,
    filtered,
    hasFilters,
    clearFilters,
    filterBar,
    rowStyle,
    rowMetadata,
    metadataFields,
    readMetadata,
    openTaskCategories,
    openManager,
    showNotice: showToast,
    clearNotice: clearToast,
    afterRender: (opts) => autocomplete.afterRender(opts),
    closeAutocomplete: () => autocomplete.close(),
    hasAutocomplete: () => autocomplete.hasPopup(),
    isComposing: () => autocomplete.isComposing(),
    destroy: () => {
      clearToast();
      autocomplete.destroy();
      document.removeEventListener('click', onDocClick);
    },
  };
}
