/* Pointer and keyboard (Alt + Up/Down) drag-to-reorder controller
 * compatible with desktop WebView and touch long-press scrolling. */

export function createDragSortController({
  app,
  getItems,
  isFiltered,
  onCommit,
  onAfterRender,
  onDragActivate,
  win = window,
  doc = document,
}) {
  let todoDrag = null;
  let suppressDragClick = false;
  let suppressTimer = null;

  function updateDrag() {
    const drag = todoDrag;
    if (!drag?.active) return;
    drag.ghost.style.top = `${drag.y - drag.offsetY}px`;
    drag.ghost.style.left = `${drag.x - drag.offsetX}px`;
    const bounds = drag.container.getBoundingClientRect();
    if (
      drag.x < bounds.left ||
      drag.x > bounds.right ||
      drag.y < bounds.top - 24 ||
      drag.y > bounds.bottom + 24
    ) {
      return;
    }
    // A completed todo can only move among completed todos, and vice versa.
    const peers = [...drag.container.querySelectorAll(':scope > .row')].filter(
      (row) => row !== drag.row && row.classList.contains('done') === drag.row.classList.contains('done'),
    );
    const next = peers.find((row) => {
      const rect = row.getBoundingClientRect();
      return drag.y < rect.top + rect.height / 2;
    });
    if (next) drag.container.insertBefore(drag.row, next);
    else if (peers.length) peers.at(-1).after(drag.row);
  }

  function scrollDrag() {
    const drag = todoDrag;
    if (!drag?.active) return;
    const bounds = drag.container.getBoundingClientRect();
    if (drag.x >= bounds.left && drag.x <= bounds.right) {
      const edge = 28;
      const speed = drag.y < bounds.top + edge ? -8 : drag.y > bounds.bottom - edge ? 8 : 0;
      if (speed) {
        drag.container.scrollTop += speed;
        updateDrag();
      }
    }
    drag.frame = win.requestAnimationFrame(scrollDrag);
  }

  function activateDrag(drag) {
    if (drag.active) return;
    drag.active = true;
    clearTimeout(drag.holdTimer);
    drag.holdTimer = null;
    onDragActivate?.();
    try { app.setPointerCapture(drag.pointerId); } catch { /* ignore */ }
    const bounds = drag.row.getBoundingClientRect();
    drag.ghost = drag.row.cloneNode(true);
    drag.ghost.classList.add('drag-ghost');
    drag.ghost.inert = true;
    drag.ghost.setAttribute('aria-hidden', 'true');
    drag.ghost.style.width = `${bounds.width}px`;
    doc.body.appendChild(drag.ghost);
    drag.row.classList.add('drag-placeholder');
    doc.documentElement.classList.add('sorting');
    scrollDrag();
    updateDrag();
  }

  function finish(commit = false, redraw = true) {
    const drag = todoDrag;
    if (!drag) return;
    clearTimeout(drag.holdTimer);
    drag.holdTimer = null;
    if (drag.viewportWidth !== win.innerWidth || drag.viewportHeight !== win.innerHeight) {
      commit = false;
    }
    todoDrag = null;
    if (drag.frame) win.cancelAnimationFrame(drag.frame);
    drag.ghost?.remove();
    drag.row.classList.remove('drag-placeholder');
    doc.documentElement.classList.remove('sorting');
    try {
      if (app.hasPointerCapture?.(drag.pointerId)) {
        app.releasePointerCapture(drag.pointerId);
      }
    } catch {
      // WebKit can throw NotFoundError if pointer capture already ended on blur/cancel.
    }
    if (!drag.active) return;

    suppressDragClick = true;
    clearTimeout(suppressTimer);
    suppressTimer = setTimeout(() => { suppressDragClick = false; }, 0);

    if (commit) {
      const orderedIds = [...drag.container.querySelectorAll(':scope > .row')].map((row) => row.dataset.row);
      onCommit(drag.row, orderedIds);
    }
    if (redraw) {
      const scrollTop = drag.container.scrollTop;
      const id = drag.row.dataset.row;
      onAfterRender(id, scrollTop);
    }
  }

  const onPointerDown = (e) => {
    if (e.button !== 0 || todoDrag) return;
    const row = e.target.closest('.row');
    if (!row || e.target.closest('.check, .actions, a, input, textarea')) return;
    if (e.target.closest('button') && !e.target.closest('.drag-handle')) return;
    const bounds = row.getBoundingClientRect();
    const touchLongPress = e.pointerType === 'touch' && !e.target.closest('.drag-handle');
    todoDrag = {
      row,
      container: row.parentElement,
      pointerId: e.pointerId,
      viewportWidth: win.innerWidth,
      viewportHeight: win.innerHeight,
      startX: e.clientX,
      startY: e.clientY,
      x: e.clientX,
      y: e.clientY,
      offsetX: e.clientX - bounds.left,
      offsetY: e.clientY - bounds.top,
      touchLongPress,
      holdTimer: null,
      active: false,
    };
    if (touchLongPress) {
      const current = todoDrag;
      current.holdTimer = setTimeout(() => {
        if (todoDrag === current && !current.active) activateDrag(current);
      }, 280);
    }
  };

  const onPointerMove = (e) => {
    const drag = todoDrag;
    if (!drag || drag.pointerId !== e.pointerId) return;
    drag.x = e.clientX;
    drag.y = e.clientY;
    if (!drag.active) {
      const dist = Math.hypot(drag.x - drag.startX, drag.y - drag.startY);
      if (drag.touchLongPress) {
        if (dist > 8) finish(false, false);
        return;
      }
      if (dist < 5) return;
      activateDrag(drag);
    }
    e.preventDefault();
    updateDrag();
  };

  const onPointerUp = (e) => {
    if (todoDrag?.pointerId === e.pointerId) finish(true);
  };
  const onCancel = () => finish(false);
  const onDocKeydown = (e) => {
    if (e.key === 'Escape' && todoDrag) {
      e.preventDefault();
      finish(false);
    }
  };
  const onClickCapture = (e) => {
    if (!suppressDragClick) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  const onHandleKeydown = (e) => {
    if (!e.target.closest('.drag-handle') || !e.altKey || !['ArrowUp', 'ArrowDown'].includes(e.key)) return;
    e.preventDefault();
    const row = e.target.closest('.row');
    if (!row) return;
    const arr = getItems(row);
    const selected = arr.find((item) => item.id === row.dataset.row);
    if (!selected) return;
    const peers = arr.filter((item) => isFiltered(item) && !!item.completed === !!selected.completed);
    const index = peers.findIndex((item) => item.id === row.dataset.row);
    const target = peers[index + (e.key === 'ArrowUp' ? -1 : 1)];
    if (!target) return;
    const ids = arr.map((item) => item.id);
    const from = ids.indexOf(row.dataset.row);
    const to = ids.indexOf(target.id);
    [ids[from], ids[to]] = [ids[to], ids[from]];
    onCommit(row, ids);
    onAfterRender(row.dataset.row, null);
  };

  app.addEventListener('pointerdown', onPointerDown);
  app.addEventListener('pointermove', onPointerMove);
  app.addEventListener('lostpointercapture', onCancel);
  app.addEventListener('click', onClickCapture, true);
  app.addEventListener('keydown', onHandleKeydown);
  doc.addEventListener('pointerup', onPointerUp);
  doc.addEventListener('pointercancel', onCancel);
  doc.addEventListener('keydown', onDocKeydown);
  win.addEventListener('blur', onCancel);
  win.addEventListener('resize', onCancel);

  return {
    cancel() { finish(false, false); },
    isDragging() { return !!todoDrag?.active; },
    dispose() {
      finish(false, false);
      clearTimeout(suppressTimer);
      app.removeEventListener('pointerdown', onPointerDown);
      app.removeEventListener('pointermove', onPointerMove);
      app.removeEventListener('lostpointercapture', onCancel);
      app.removeEventListener('click', onClickCapture, true);
      app.removeEventListener('keydown', onHandleKeydown);
      doc.removeEventListener('pointerup', onPointerUp);
      doc.removeEventListener('pointercancel', onCancel);
      doc.removeEventListener('keydown', onDocKeydown);
      win.removeEventListener('blur', onCancel);
      win.removeEventListener('resize', onCancel);
    },
  };
}
