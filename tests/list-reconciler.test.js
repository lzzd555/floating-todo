import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcileKeyedRows } from '../src/ui/list-reconciler.js';

function createFakeRow(id, html, cls = 'row') {
  const attrs = new Map([['class', cls], ['data-row', id]]);
  const node = {
    dataset: { row: id },
    innerHTML: html,
    parent: null,
    get attributes() {
      return [...attrs.entries()].map(([name, value]) => ({ name, value }));
    },
    hasAttribute(name) { return attrs.has(name); },
    getAttribute(name) { return attrs.get(name) ?? null; },
    setAttribute(name, value) {
      attrs.set(name, String(value));
      if (name === 'data-row') node.dataset.row = String(value);
    },
    removeAttribute(name) { attrs.delete(name); },
    matches(sel) { return sel.includes('.row') && (attrs.get('class') || '').includes('row'); },
    get nextElementSibling() {
      if (!node.parent) return null;
      const idx = node.parent.children.indexOf(node);
      return node.parent.children[idx + 1] || null;
    },
    remove() {
      if (!node.parent) return;
      const idx = node.parent.children.indexOf(node);
      if (idx >= 0) node.parent.children.splice(idx, 1);
      node.parent = null;
    },
  };
  return node;
}

function createFakeContainer(initialRows = []) {
  const container = {
    children: [],
    querySelectorAll() { return [...container.children]; },
    insertBefore(child, ref) {
      if (child.parent === container) {
        const oldIdx = container.children.indexOf(child);
        if (oldIdx >= 0) container.children.splice(oldIdx, 1);
      }
      child.parent = container;
      if (!ref) {
        container.children.push(child);
        return child;
      }
      const idx = container.children.indexOf(ref);
      if (idx < 0) container.children.push(child);
      else container.children.splice(idx, 0, child);
      return child;
    },
  };
  for (const r of initialRows) container.insertBefore(r, null);
  return container;
}

test('reconcileKeyedRows reuses untouched nodes, patches changed rows, reorders, inserts, and deletes', () => {
  const rowA = createFakeRow('a', '<span>A</span>');
  const rowB = createFakeRow('b', '<span>B</span>');
  const rowC = createFakeRow('c', '<span>C</span>');
  const container = createFakeContainer([rowA, rowB, rowC]);

  // Move C to top, update B to done, drop A, insert D at bottom.
  const nextC = createFakeRow('c', '<span>C</span>');
  const nextB = createFakeRow('b', '<span>B edited</span>', 'row done');
  const nextD = createFakeRow('d', '<span>D</span>');

  reconcileKeyedRows(container, [nextC, nextB, nextD]);

  assert.deepEqual(container.children.map((r) => r.dataset.row), ['c', 'b', 'd']);
  // Exact DOM node identity preserved for reused rows 'c' and 'b'
  assert.equal(container.children[0], rowC);
  assert.equal(container.children[1], rowB);
  assert.equal(container.children[1].getAttribute('class'), 'row done');
  assert.equal(container.children[1].innerHTML, '<span>B edited</span>');
  assert.equal(container.children[2], nextD);
  assert.equal(rowA.parent, null);
});
