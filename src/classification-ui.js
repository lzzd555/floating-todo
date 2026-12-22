import { PALETTE, activeToken, suggestions, categoryToken, parseClassification, nameKey, updateCategory, categoryCount, removeCategory, matchesFilters } from './classification.js';
import { esc, hexToRgb } from './shared.js';
import { openModal } from './modal.js';

const dot = (color) => `<span class="tag-dot" style="--category-color:${color}" aria-hidden="true"></span>`;
const label = (kind) => kind === 'projects' ? '项目' : '标签';
const isComposer = (el) => el?.matches?.('#main-input, #quick-input, #recur-input');

export function createClassificationUI({ getState, save, render, openSettings }) {
  const filters = { project: '', tags: [] };
  let popup = null;
  let input = null;
  let active = null;
  let choices = [];
  let selected = 0;
  let userNavigated = false;
  let composing = false;
  let noticeTimer = null;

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

  function clearNotice() {
    clearTimeout(noticeTimer);
    noticeTimer = null;
    document.querySelector('.classification-notice')?.remove();
  }

  function showNotice(message, options = false) {
    clearNotice();
    const opts = typeof options === 'boolean'
      ? { hidden: options }
      : (options && typeof options === 'object' ? options : {});
    const {
      hidden = false,
      actionLabel = hidden ? '清除筛选查看' : '',
      onAction = null,
      duration = hidden ? 6000 : 5000,
      variant = 'default',
    } = opts;
    const notice = document.createElement('div');
    notice.className = 'classification-notice';
    if (variant && variant !== 'default') notice.dataset.variant = variant;
    notice.setAttribute('role', 'status');
    notice.setAttribute('aria-live', 'polite');
    const actionHtml = actionLabel
      ? `<button type="button" class="toast-action" ${hidden && !onAction ? 'data-class-ui="clear"' : 'data-toast-action'}>${esc(actionLabel)}</button>`
      : '';
    notice.innerHTML = `<span>${esc(message)}</span>${actionHtml}<button type="button" class="toast-close" aria-label="关闭提示">×</button>`;
    if (onAction) {
      let triggered = false;
      notice.querySelector('[data-toast-action]')?.addEventListener('click', () => {
        if (triggered) return;
        triggered = true;
        clearNotice();
        onAction();
      });
    }
    notice.querySelector('.toast-close')?.addEventListener('click', () => clearNotice());
    document.body.appendChild(notice);
    noticeTimer = setTimeout(() => {
      notice.remove();
      noticeTimer = null;
    }, duration);
  }

  function closeAutocomplete() {
    popup?.remove();
    popup = null;
    if (input) {
      input.setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
      input.removeAttribute('aria-controls');
    }
    input = null;
    active = null;
    userNavigated = false;
  }

  function positionPopup() {
    if (!popup || !input) return;
    const composer = input.closest('.composer');
    if (!composer) return;
    const r = composer.getBoundingClientRect();
    const preview = composer.nextElementSibling;
    const inQuick = Boolean(composer.closest('.quick-capture'));
    const hasVisiblePreview = Boolean(preview?.classList.contains('classification-preview') && !preview.hidden);
    const anchorBottom = inQuick && hasVisiblePreview ? preview.getBoundingClientRect().bottom : r.bottom;
    const vv = window.visualViewport;
    const viewTop = Math.round(vv?.offsetTop || 0);
    const viewHeight = Math.round(vv?.height || innerHeight);
    const above = r.top - viewTop - 12;
    const below = viewTop + viewHeight - anchorBottom - 12;
    const up = inQuick ? below < 60 && above > below : above >= Math.min(220, below);
    popup.style.width = `${Math.min(Math.max(220, r.width), innerWidth - 24)}px`;
    popup.style.left = `${Math.max(12, Math.min(r.left, innerWidth - popup.offsetWidth - 12))}px`;
    popup.style.maxHeight = `${Math.max(60, Math.min(250, up ? above : below))}px`;
    popup.style.top = up
      ? `${Math.max(viewTop + 8, r.top - popup.offsetHeight - 6)}px`
      : `${anchorBottom + 6}px`;
  }

  function selectOption(index) {
    if (!input || !active || !choices[index]) return;
    const field = input;
    const choice = choices[index];
    field.setRangeText(categoryToken(active.kind, choice.name) + ' ', active.start, active.end, 'end');
    closeAutocomplete();
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.focus();
  }

  function highlight() {
    popup?.querySelectorAll('[role="option"]').forEach((el, i) => {
      el.setAttribute('aria-selected', String(i === selected));
      if (i === selected) el.scrollIntoView({ block: 'nearest' });
    });
    input?.setAttribute('aria-activedescendant', `category-option-${selected}`);
  }

  function updatePreview(field) {
    const wrapper = field.closest('.composer');
    if (!wrapper) return;
    let preview = wrapper.nextElementSibling;
    if (!preview?.classList.contains('classification-preview')) {
      preview = document.createElement('div');
      preview.className = 'classification-preview';
      wrapper.after(preview);
    }
    const tokens = parseClassification(field.value).tokens;
    const project = tokens.filter((t) => t.kind === 'projects').at(-1);
    const tags = [...new Map(tokens.filter((t) => t.kind === 'tags').map((t) => [nameKey(t.name), t])).values()];
    preview.textContent = [project ? '+' + project.name : '', ...tags.map((t) => '#' + t.name)].filter(Boolean).join('  ');
    preview.hidden = !preview.textContent;
  }

  function updateAutocomplete(field) {
    updatePreview(field);
    closeAutocomplete();
    if (composing || field.selectionStart !== field.selectionEnd) return;
    const token = activeToken(field.value, field.selectionStart);
    if (!token) return;
    input = field;
    active = token;
    choices = suggestions(getState(), active);
    selected = 0;
    userNavigated = false;
    popup = document.createElement('div');
    popup.className = 'category-suggestions';
    popup.id = 'category-suggestions';
    popup.setAttribute('role', 'listbox');
    popup.setAttribute('aria-label', label(active.kind) + '候选');
    popup.innerHTML = choices.map((choice, index) => `<button type="button" role="option" aria-selected="${index === 0}" id="category-option-${index}" data-index="${index}">${dot(choice.color)}<span>${choice.create ? `新建「${esc(choice.name)}」` : esc(choice.name)}</span>${choice.create ? '<small>随任务保存</small>' : ''}</button>`).join('') || `<div class="suggestion-empty">输入名称即可新建${label(active.kind)}</div>`;
    field.setAttribute('role', 'combobox');
    field.setAttribute('aria-autocomplete', 'list');
    field.setAttribute('aria-expanded', 'true');
    field.setAttribute('aria-controls', popup.id);
    if (choices.length) field.setAttribute('aria-activedescendant', 'category-option-0');
    popup.addEventListener('mousedown', (e) => e.preventDefault());
    popup.addEventListener('click', (e) => {
      const option = e.target.closest('[data-index]');
      if (option) selectOption(Number(option.dataset.index));
    });
    document.body.appendChild(popup);
    positionPopup();
  }

  function modal(title, body, back = null) {
    closeAutocomplete();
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
      const project = e.target.closest('[data-filter-project]');
      if (project) {
        filters.project = project.dataset.filterProject;
        close();
        render();
        return;
      }
      if (e.target.closest('[data-filter-all]')) {
        filters.tags = [];
        close();
        render();
      }
    });
    overlay.addEventListener('change', () => {
      filters.tags = [...overlay.querySelectorAll('input:checked')].map((el) => el.value);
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
    overlay.querySelector('[data-save-metadata]').onclick = () => {
      Object.assign(task, readMetadata(overlay));
      save();
      close();
      render();
      if (!filtered(task)) showNotice('任务已保存，当前筛选未包含它', true);
    };
  }

  function openManager(kind = 'projects', returnToSettings = openSettings) {
    const state = getState();
    const body = `<div class="seg-control" aria-label="分类类型"><button type="button" data-kind="projects" class="${kind === 'projects' ? 'on' : ''}">项目</button><button type="button" data-kind="tags" class="${kind === 'tags' ? 'on' : ''}">标签</button></div>
      <p class="category-hint">${kind === 'projects' ? '项目颜色用于任务底色' : '标签颜色用于任务圆球'} · 修改后自动保存</p>
      <div class="category-list">${state[kind].map((entry) => `<div class="category-entry" data-entry="${esc(entry.id)}"><div class="category-entry-main"><label class="category-color" title="修改颜色"><span class="sr-only">${esc(entry.name)}的颜色</span><input type="color" value="${entry.color}" data-entry-color></label><input class="category-name" aria-label="${label(kind)}名称" value="${esc(entry.name)}" data-entry-name><button type="button" class="icon-btn" data-entry-delete title="删除${label(kind)}" aria-label="删除${esc(entry.name)}">×</button></div><div class="category-entry-bottom"><span>${categoryCount(state, kind, entry.id)} 个任务</span><div class="category-palette">${PALETTE.map((color) => `<button type="button" style="--category-color:${color}" class="palette-swatch" data-palette="${color}" aria-label="使用颜色 ${color}" title="${color}"></button>`).join('')}</div></div></div>`).join('') || `<div class="category-empty">还没有${label(kind)}<p>添加任务时输入 ${kind === 'projects' ? '+' : '#'}名称 即可创建</p></div>`}</div>`;
    const { overlay } = modal('项目与标签', body, returnToSettings);
    const error = overlay.querySelector('.category-error');
    const change = (id, values) => {
      try {
        updateCategory(getState(), kind, id, values);
        save();
        render();
        error.textContent = '';
        return true;
      } catch (e) {
        error.textContent = e.message;
        return false;
      }
    };
    overlay.addEventListener('change', (e) => {
      const row = e.target.closest('[data-entry]');
      if (!row) return;
      if (e.target.matches('[data-entry-name]')) {
        const ok = change(row.dataset.entry, { name: e.target.value });
        if (ok) {
          const updated = getState()[kind].find((t) => t.id === row.dataset.entry);
          if (updated) e.target.value = updated.name;
          e.target.removeAttribute('aria-invalid');
        } else {
          e.target.setAttribute('aria-invalid', 'true');
        }
      }
      if (e.target.matches('[data-entry-color]')) change(row.dataset.entry, { color: e.target.value });
    });
    overlay.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.matches('[data-entry-name]') && !e.isComposing) {
        e.preventDefault();
        e.target.blur();
      }
    });
    overlay.addEventListener('click', (e) => {
      const tab = e.target.closest('[data-kind]');
      if (tab) {
        openManager(tab.dataset.kind, returnToSettings);
        return;
      }
      const row = e.target.closest('[data-entry]');
      if (!row) return;
      const swatch = e.target.closest('[data-palette]');
      if (swatch && change(row.dataset.entry, { color: swatch.dataset.palette })) {
        const colorInput = row.querySelector('[data-entry-color]');
        if (colorInput) colorInput.value = swatch.dataset.palette;
      }
      if (e.target.closest('[data-entry-delete]')) {
        const id = row.dataset.entry;
        const entry = getState()[kind].find((p) => p.id === id);
        if (!entry) {
          openManager(kind, returnToSettings);
          return;
        }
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
            const button = ev.target.closest('[data-delete]');
            if (!button) return;
            if (button.dataset.delete === 'cancel') openManager(kind, returnToSettings);
            else finish(button.dataset.delete === 'tasks');
          });
        }
      }
    });
  }

  const onDocClick = (e) => {
    const button = e.target.closest('[data-class-ui]');
    if (button) {
      const action = button.dataset.classUi;
      if (action === 'clear') {
        clearFilters();
        document.querySelector('.classification-notice')?.remove();
      }
      if (action === 'filter-projects') openFilters('projects');
      if (action === 'filter-tags') openFilters('tags');
      if (action === 'task') {
        const state = getState();
        const task = [...Object.values(state.itemsByDay).flat(), ...state.recurringItems].find((t) => t.id === button.dataset.task);
        if (task) openTaskCategories(task);
      }
    }
    if (isComposer(e.target)) updateAutocomplete(e.target);
    else if (!e.target.closest('.category-suggestions')) closeAutocomplete();
  };
  const onDocInput = (e) => { if (isComposer(e.target)) updateAutocomplete(e.target); };
  const onCompositionStart = (e) => { if (isComposer(e.target)) { composing = true; closeAutocomplete(); } };
  const onCompositionEnd = (e) => { if (isComposer(e.target)) { composing = false; updateAutocomplete(e.target); } };
  const onDocKeyup = (e) => { if (isComposer(e.target) && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) updateAutocomplete(e.target); };
  const onDocKeydownCapture = (e) => {
    if (!isComposer(e.target)) return;
    if (e.isComposing || composing || e.keyCode === 229) {
      if (e.key === 'Enter') e.stopImmediatePropagation();
      return;
    }
    if (!popup || input !== e.target) return;
    if (['ArrowDown', 'ArrowUp'].includes(e.key) && choices.length) {
      e.preventDefault();
      e.stopImmediatePropagation();
      userNavigated = true;
      selected = (selected + (e.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length;
      highlight();
    } else if (e.key === 'Tab' && !e.shiftKey && choices.length) {
      e.preventDefault();
      e.stopImmediatePropagation();
      selectOption(selected);
    } else if (e.key === 'Enter' && !e.shiftKey) {
      const choice = choices[selected];
      const hasDifferingCandidate = Boolean(
        choice &&
        !choice.create &&
        active?.query?.trim() &&
        nameKey(choice.name) !== nameKey(active.query),
      );
      if (choices.length && (userNavigated || hasDifferingCandidate)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        selectOption(selected);
      } else {
        closeAutocomplete();
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      closeAutocomplete();
    }
  };
  const onDocFocusIn = (e) => { if (!isComposer(e.target) && !e.target.closest('.category-suggestions')) closeAutocomplete(); };

  document.addEventListener('click', onDocClick);
  document.addEventListener('input', onDocInput);
  document.addEventListener('compositionstart', onCompositionStart);
  document.addEventListener('compositionend', onCompositionEnd);
  document.addEventListener('keyup', onDocKeyup);
  document.addEventListener('keydown', onDocKeydownCapture, true);
  window.addEventListener('resize', closeAutocomplete);
  document.addEventListener('focusin', onDocFocusIn);

  function afterRender() {
    closeAutocomplete();
    document.querySelectorAll('#main-input, #quick-input, #recur-input').forEach((field) => {
      field.setAttribute('aria-label', field.id === 'recur-input' ? '每天待办输入，#标签，+项目' : '待办输入，#标签，+项目');
      updatePreview(field);
    });
  }

  function destroy() {
    clearTimeout(noticeTimer);
    closeAutocomplete();
    document.removeEventListener('click', onDocClick);
    document.removeEventListener('input', onDocInput);
    document.removeEventListener('compositionstart', onCompositionStart);
    document.removeEventListener('compositionend', onCompositionEnd);
    document.removeEventListener('keyup', onDocKeyup);
    document.removeEventListener('keydown', onDocKeydownCapture, true);
    window.removeEventListener('resize', closeAutocomplete);
    document.removeEventListener('focusin', onDocFocusIn);
  }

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
    showNotice,
    clearNotice,
    afterRender,
    closeAutocomplete,
    hasAutocomplete: () => Boolean(popup),
    isComposing: () => composing,
    destroy,
  };
}
