/* Lightweight keyed DOM reconciler for the main panel.
 * Reuses existing task row nodes by data-row ID, preserves live input focus/selection/DOM
 * across state updates, and avoids destructive #app.innerHTML rewrites in steady panel mode. */

function syncAttributes(target, source) {
  for (const attr of [...target.attributes]) {
    if (!source.hasAttribute(attr.name)) target.removeAttribute(attr.name);
  }
  for (const attr of [...source.attributes]) {
    if (target.getAttribute(attr.name) !== attr.value) {
      target.setAttribute(attr.name, attr.value);
    }
  }
}

export function reconcileKeyedRows(container, nextRows, { anchorBefore = null } = {}) {
  const existing = new Map();
  const currentRows = [...container.querySelectorAll(':scope > .row[data-row]')];
  for (const row of currentRows) {
    existing.set(row.dataset.row, row);
  }

  let cursor = currentRows[0] || anchorBefore || null;
  for (const nextRow of nextRows) {
    const id = nextRow.dataset.row;
    const reused = existing.get(id);
    if (reused) {
      existing.delete(id);
      syncAttributes(reused, nextRow);
      if (reused.innerHTML !== nextRow.innerHTML) {
        reused.innerHTML = nextRow.innerHTML;
      }
      if (reused !== cursor) {
        container.insertBefore(reused, cursor || anchorBefore || null);
      } else {
        cursor = reused.nextElementSibling;
        if (cursor && !cursor.matches('.row[data-row]')) cursor = anchorBefore || null;
      }
    } else {
      container.insertBefore(nextRow, cursor || anchorBefore || null);
    }
  }

  for (const stale of existing.values()) {
    stale.remove();
  }
}

function patchHeader(curHeader, nextHeader) {
  if (!curHeader || !nextHeader) return;
  const curTitles = curHeader.querySelector('.titles');
  const curSub = curHeader.querySelector('.titles p');
  const nextSub = nextHeader.querySelector('.titles p');
  if (curSub && nextSub) {
    if (curSub.textContent !== nextSub.textContent) curSub.textContent = nextSub.textContent;
  } else if (!curSub && nextSub && curTitles) {
    curTitles.appendChild(nextSub);
  } else if (curSub && !nextSub) {
    curSub.remove();
  }
  const curPill = curHeader.querySelector('.count-pill');
  const nextPill = nextHeader.querySelector('.count-pill');
  if (curPill && nextPill) {
    syncAttributes(curPill, nextPill);
    if (curPill.textContent !== nextPill.textContent) curPill.textContent = nextPill.textContent;
  } else if (!curPill && nextPill) {
    const settingsBtn = curHeader.querySelector('[data-act="settings"]');
    curHeader.insertBefore(nextPill, settingsBtn);
  } else if (curPill && !nextPill) {
    curPill.remove();
  }
}

function patchDayPicker(curPicker, nextPicker) {
  if (!curPicker || !nextPicker) return;
  const curSegs = [...curPicker.querySelectorAll('.day-seg')];
  const nextSegs = [...nextPicker.querySelectorAll('.day-seg')];
  if (curSegs.length !== nextSegs.length) {
    curPicker.replaceWith(nextPicker);
    return;
  }
  for (let i = 0; i < curSegs.length; i++) {
    syncAttributes(curSegs[i], nextSegs[i]);
    const curDate = curSegs[i].querySelector('.d');
    const nextDate = nextSegs[i].querySelector('.d');
    if (curDate && nextDate && curDate.textContent !== nextDate.textContent) {
      curDate.textContent = nextDate.textContent;
    }
  }
}

function patchFilterBar(parent, curFilter, nextFilter, afterNode) {
  if (curFilter && nextFilter) {
    if (curFilter.innerHTML !== nextFilter.innerHTML) curFilter.innerHTML = nextFilter.innerHTML;
  } else if (!curFilter && nextFilter) {
    if (afterNode) afterNode.after(nextFilter);
    else parent.prepend(nextFilter);
  } else if (curFilter && !nextFilter) {
    curFilter.remove();
  }
}

function patchComposerPreservingInput(curComposer, nextComposer, doc) {
  syncAttributes(curComposer, nextComposer);
  const curIcon = curComposer.querySelector(':scope > .ic');
  const nextIcon = nextComposer.querySelector(':scope > .ic');
  if (curIcon && nextIcon && curIcon.innerHTML !== nextIcon.innerHTML) {
    curIcon.innerHTML = nextIcon.innerHTML;
  }
  const curInput = curComposer.querySelector('input');
  const nextInput = nextComposer.querySelector('input');
  if (curInput && nextInput) {
    const expectedVal = nextInput.getAttribute('value') ?? '';
    if (curInput.placeholder !== nextInput.placeholder) curInput.placeholder = nextInput.placeholder;
    if (curInput.value !== expectedVal) {
      // Preserve live typing if focused and non-empty draft matches; update on programmatic clear/edit.
      const isFocused = doc.activeElement === curInput;
      if (!isFocused || expectedVal !== curInput.value) {
        curInput.value = expectedVal;
      }
    }
  }
  const curCancel = curComposer.querySelector('[data-act="canceledit"]');
  const nextCancel = nextComposer.querySelector('[data-act="canceledit"]');
  const curSend = curComposer.querySelector('.send');
  const nextSend = nextComposer.querySelector('.send');
  if (!curCancel && nextCancel) {
    curComposer.insertBefore(nextCancel, curSend);
  } else if (curCancel && !nextCancel) {
    curCancel.remove();
  }
  if (curSend && nextSend) {
    syncAttributes(curSend, nextSend);
  }
}

function patchRecurring(curRecur, nextRecur, afterNode, doc) {
  if (!curRecur && !nextRecur) return;
  if (!curRecur && nextRecur) {
    afterNode?.after(nextRecur);
    return;
  }
  if (curRecur && !nextRecur) {
    if (curRecur.nextElementSibling?.classList.contains('classification-preview')) {
      curRecur.nextElementSibling.remove();
    }
    curRecur.remove();
    return;
  }
  syncAttributes(curRecur, nextRecur);
  const curHead = curRecur.querySelector(':scope > .head');
  const nextHead = nextRecur.querySelector(':scope > .head');
  if (curHead && nextHead && curHead.innerHTML !== nextHead.innerHTML) {
    curHead.innerHTML = nextHead.innerHTML;
  }

  const curComp = curRecur.querySelector(':scope > .composer');
  const nextComp = nextRecur.querySelector(':scope > .composer');
  if (curComp && nextComp) {
    patchComposerPreservingInput(curComp, nextComp, doc);
  } else if (!curComp && nextComp) {
    curRecur.appendChild(nextComp);
  } else if (curComp && !nextComp) {
    if (curComp.nextElementSibling?.classList.contains('classification-preview')) {
      curComp.nextElementSibling.remove();
    }
    curComp.remove();
  }

  const anchorBefore = curRecur.querySelector(':scope > .composer');
  const nextRows = [...nextRecur.querySelectorAll(':scope > .row[data-row]')];
  reconcileKeyedRows(curRecur, nextRows, { anchorBefore });
}

function patchMemo(curMemo, nextMemo, afterNode, doc) {
  if (!curMemo && !nextMemo) return;
  if (!curMemo && nextMemo) {
    afterNode?.after(nextMemo);
    return;
  }
  if (curMemo && !nextMemo) {
    curMemo.remove();
    return;
  }
  syncAttributes(curMemo, nextMemo);
  const curHead = curMemo.querySelector(':scope > .head');
  const nextHead = nextMemo.querySelector(':scope > .head');
  if (curHead && nextHead) syncAttributes(curHead, nextHead);

  const curTa = curMemo.querySelector('#memo-input');
  const nextTa = nextMemo.querySelector('#memo-input');
  if (curTa && nextTa) {
    if (doc.activeElement !== curTa && curTa.value !== nextTa.value) {
      curTa.value = nextTa.value;
    }
  } else if (!curTa && nextTa) {
    curMemo.appendChild(nextTa);
  } else if (curTa && !nextTa) {
    curTa.remove();
  }
}

export function reconcilePanel(app, html, { compact = false, onHeaderMousedown = null, doc = document } = {}) {
  const canPatch =
    app.dataset.renderMode === 'panel' &&
    app.dataset.compact === String(Boolean(compact)) &&
    Boolean(compact ? app.querySelector(':scope > .compact-topbar') : app.querySelector(':scope > .header'));

  if (!canPatch) {
    app.innerHTML = html;
    app.dataset.renderMode = 'panel';
    app.dataset.compact = String(Boolean(compact));
    if (!compact && onHeaderMousedown) {
      app.querySelector('.header')?.addEventListener('mousedown', onHeaderMousedown);
    }
    return { fullRender: true };
  }

  const tpl = doc.createElement('template');
  tpl.innerHTML = html;
  const next = tpl.content;

  if (compact) {
    const curTop = app.querySelector(':scope > .compact-topbar');
    const nextTop = next.querySelector('.compact-topbar');
    if (curTop && nextTop) {
      patchFilterBar(curTop, curTop.querySelector('.filter-bar'), nextTop.querySelector('.filter-bar'), null);
    }
    patchRecurring(app.querySelector(':scope > .recurring'), next.querySelector('.recurring'), curTop, doc);
    const curSlot = app.querySelector(':scope > .list, :scope > .empty');
    const nextSlot = next.querySelector('.list, .empty');
    if (curSlot && nextSlot) {
      if (curSlot.classList.contains('list') && nextSlot.classList.contains('list')) {
        reconcileKeyedRows(curSlot, [...nextSlot.querySelectorAll(':scope > .row[data-row]')]);
      } else {
        curSlot.replaceWith(nextSlot);
      }
    }
    return { fullRender: false };
  }

  const curHeader = app.querySelector(':scope > .header');
  const nextHeader = next.querySelector('.header');
  patchHeader(curHeader, nextHeader);

  const curPicker = app.querySelector(':scope > .day-picker');
  const nextPicker = next.querySelector('.day-picker');
  patchDayPicker(curPicker, nextPicker);

  patchFilterBar(app, app.querySelector(':scope > .filter-bar'), next.querySelector('.filter-bar'), curPicker);
  const afterFilter = app.querySelector(':scope > .filter-bar') || curPicker;

  patchRecurring(app.querySelector(':scope > .recurring'), next.querySelector('.recurring'), afterFilter, doc);

  const curSlot = app.querySelector(':scope > .list, :scope > .empty');
  const nextSlot = next.querySelector('.list, .empty');
  if (curSlot && nextSlot) {
    if (curSlot.classList.contains('list') && nextSlot.classList.contains('list')) {
      reconcileKeyedRows(curSlot, [...nextSlot.querySelectorAll(':scope > .row[data-row]')]);
    } else {
      curSlot.replaceWith(nextSlot);
    }
  }

  const curComposer = app.querySelector(':scope > .main-composer');
  const nextComposer = next.querySelector('.main-composer');
  const curClear = app.querySelector(':scope > .clear-bar');
  const nextClear = next.querySelector('.clear-bar');
  if (curClear && nextClear) {
    if (curClear.innerHTML !== nextClear.innerHTML) curClear.innerHTML = nextClear.innerHTML;
  } else if (!curClear && nextClear && curComposer) {
    curComposer.before(nextClear);
  } else if (curClear && !nextClear) {
    curClear.remove();
  }

  if (curComposer && nextComposer) {
    patchComposerPreservingInput(curComposer, nextComposer, doc);
  }

  const afterComposer =
    curComposer?.nextElementSibling?.classList.contains('classification-preview')
      ? curComposer.nextElementSibling
      : curComposer;
  patchMemo(app.querySelector(':scope > .memo'), next.querySelector('.memo'), afterComposer, doc);

  return { fullRender: false };
}
