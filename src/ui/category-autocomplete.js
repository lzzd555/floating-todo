/* Inline #tag / +project autocomplete popover & token preview controller for task composers. */
import { activeToken, suggestions, categoryToken, parseClassification, nameKey } from '../domain/classification.js';
import { esc } from '../shared.js';

const dot = (color) => `<span class="tag-dot" style="--category-color:${color}" aria-hidden="true"></span>`;
const label = (kind) => (kind === 'projects' ? '项目' : '标签');
const isComposer = (el) => el?.matches?.('#main-input, #quick-input, #recur-input');

export function createCategoryAutocomplete({ getState }) {
  let popup = null;
  let input = null;
  let active = null;
  let choices = [];
  let selected = 0;
  let userNavigated = false;
  let composing = false;

  function close() {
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
    const quickCard = composer.closest('.quick-capture');
    const inQuick = Boolean(quickCard);
    const hasVisiblePreview = Boolean(preview?.classList.contains('classification-preview') && !preview.hidden);
    const anchorBottom = inQuick && hasVisiblePreview ? preview.getBoundingClientRect().bottom : r.bottom;
    const vv = window.visualViewport;
    const viewTop = Math.round(vv?.offsetTop || 0);
    const viewHeight = Math.round(vv?.height || innerHeight);
    const above = r.top - viewTop - 12;
    const below = viewTop + viewHeight - anchorBottom - 12;

    popup.style.width = `${Math.min(Math.max(220, r.width), innerWidth - 24)}px`;
    popup.style.left = `${Math.max(12, Math.min(r.left, innerWidth - popup.offsetWidth - 12))}px`;

    if (inQuick && quickCard) {
      const cardBottom = quickCard.getBoundingClientRect().bottom;
      const belowCard = viewTop + viewHeight - cardBottom - 10;
      if (belowCard >= 72) {
        popup.style.maxHeight = `${Math.min(220, belowCard)}px`;
        popup.style.top = `${cardBottom + 6}px`;
        return;
      }
      const footer = quickCard.querySelector('.quick-footer');
      const spaceAboveFooter = footer ? footer.getBoundingClientRect().top - anchorBottom - 8 : below;
      if (spaceAboveFooter >= 52) {
        popup.style.maxHeight = `${Math.min(200, spaceAboveFooter)}px`;
        popup.style.top = `${anchorBottom + 4}px`;
        return;
      }
      // Flip above quick-input so the autocomplete list never covers .quick-footer / submit button.
      popup.style.maxHeight = `${Math.max(44, Math.min(180, above))}px`;
      popup.style.top = `${Math.max(viewTop + 8, r.top - popup.offsetHeight - 6)}px`;
      return;
    }

    const up = above >= Math.min(220, below);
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
    close();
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

  function update(field) {
    updatePreview(field);
    close();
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
    popup.innerHTML =
      choices
        .map(
          (choice, index) =>
            `<button type="button" role="option" aria-selected="${index === 0}" id="category-option-${index}" data-index="${index}">${dot(choice.color)}<span>${choice.create ? `新建「${esc(choice.name)}」` : esc(choice.name)}</span>${choice.create ? '<small>随任务保存</small>' : ''}</button>`,
        )
        .join('') || `<div class="suggestion-empty">输入名称即可新建${label(active.kind)}</div>`;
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

  const onDocInput = (e) => { if (isComposer(e.target)) update(e.target); };
  const onCompositionStart = (e) => { if (isComposer(e.target)) { composing = true; close(); } };
  const onCompositionEnd = (e) => { if (isComposer(e.target)) { composing = false; update(e.target); } };
  const onDocKeyup = (e) => { if (isComposer(e.target) && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) update(e.target); };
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
        close();
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      close();
    }
  };
  const onDocFocusIn = (e) => { if (!isComposer(e.target) && !e.target.closest('.category-suggestions')) close(); };
  const onWinResize = () => { if (popup && input?.isConnected) positionPopup(); else close(); };

  document.addEventListener('input', onDocInput);
  document.addEventListener('compositionstart', onCompositionStart);
  document.addEventListener('compositionend', onCompositionEnd);
  document.addEventListener('keyup', onDocKeyup);
  document.addEventListener('keydown', onDocKeydownCapture, true);
  window.addEventListener('resize', onWinResize);
  document.addEventListener('focusin', onDocFocusIn);

  function afterRender({ preserveAutocomplete = false } = {}) {
    const keepPopup = Boolean(preserveAutocomplete && popup && input && input.isConnected && document.activeElement === input && input.value);
    if (!keepPopup) close();
    else positionPopup();
    document.querySelectorAll('#main-input, #quick-input, #recur-input').forEach((field) => {
      field.setAttribute('aria-label', field.id === 'recur-input' ? '每天待办输入，#标签，+项目' : '待办输入，#标签，+项目');
      updatePreview(field);
    });
  }

  function destroy() {
    close();
    document.removeEventListener('input', onDocInput);
    document.removeEventListener('compositionstart', onCompositionStart);
    document.removeEventListener('compositionend', onCompositionEnd);
    document.removeEventListener('keyup', onDocKeyup);
    document.removeEventListener('keydown', onDocKeydownCapture, true);
    window.removeEventListener('resize', onWinResize);
    document.removeEventListener('focusin', onDocFocusIn);
  }

  return {
    handleClick: (target) => {
      if (isComposer(target)) update(target);
      else if (!target.closest('.category-suggestions')) close();
    },
    close,
    afterRender,
    hasPopup: () => Boolean(popup),
    isComposing: () => composing,
    destroy,
  };
}
