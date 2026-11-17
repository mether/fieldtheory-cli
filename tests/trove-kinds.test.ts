import test from 'node:test';
import assert from 'node:assert/strict';
import { kindOf } from '../src/trove/component-kinds.js';

const kind = (name: string, title?: string) => kindOf({ name, title })?.kind;

test('kinds: real registry names land on the right kind', () => {
  assert.equal(kind('c-badge-4', 'Success badge'), 'badge');
  assert.equal(kind('pill-pill-icon-1'), 'badge');
  assert.equal(kind('hero267'), 'hero');
  assert.equal(kind('datatable-02'), 'data-table');
  assert.equal(kind('chart-card15'), 'chart');
  assert.equal(kind('c-sheet-2'), 'dialog');
  assert.equal(kind('p-calendar-13'), 'date-picker');
  assert.equal(kind('not-found-06'), 'error-page');
});

test('kinds: a title that mentions a badge does not make a receipt a badge', () => {
  assert.equal(kind('receipt-1', 'Printable order receipt with paid badge'), undefined);
  assert.equal(kind('kanban-board-5', 'Workflow status kanban board'), undefined);
});

test('kinds: the title decides only when the name says nothing', () => {
  assert.equal(kind('p-4', 'Outline badge'), 'badge');
});

test('kinds: a category-first name (category repeated) takes its first word', () => {
  assert.equal(kind('stepper-stepper-badge-1'), 'timeline');
  assert.equal(kind('input-otp-input-otp-standard-4'), 'input');
  assert.equal(kind('bento-tile-bento38-tile5'), 'features');
});

test('kinds: otherwise the last word is the head noun', () => {
  assert.equal(kind('tag-input'), 'input');
  assert.equal(kind('count-badge'), 'badge');
  assert.equal(kind('PillNav-TS-TW'), 'navbar');
  assert.equal(kind('navigation-menu'), 'navbar');
  assert.equal(kind('date-range-picker'), 'date-picker');
});

test('kinds: a section or chart word wins wherever it sits', () => {
  assert.equal(kind('pricing-table'), 'pricing');
  assert.equal(kind('bar-chart-card'), 'chart');
  assert.equal(kind('login-form'), 'auth');
});
