import test from 'node:test';
import assert from 'node:assert/strict';
import { specialtyOf, type ComponentRow } from '../src/trove/specialty.js';

const row = (kind: string | null, o: Partial<ComponentRow> = {}): ComponentRow => ({ kind, group: kind ? 'element' : null, type: 'ui', dependencies: [], isPro: false, ...o });
const overall = new Map([['button', 0.3], ['chart', 0.05], ['badge', 0.1]]);

test('specialty: a kind stands out only when it is common here, rare overall, and there are at least 5', () => {
  const rows = [...Array(6)].map(() => row('chart', { group: 'chart', dependencies: ['recharts@2'] })).concat([...Array(6)].map(() => row('button')), [row('badge')]);
  const s = specialtyOf(rows, overall);
  assert.deepEqual(s.standout, ['chart']);
  assert.deepEqual(s.stack, ['Charts']);
});

test('specialty: one stray dependency is not a stack', () => {
  const rows = [...Array(40)].map(() => row('button')).concat([row('badge', { dependencies: ['three'] })]);
  assert.deepEqual(specialtyOf(rows, overall).stack, []);
});

test('specialty: block and paid shares', () => {
  const s = specialtyOf([row('hero', { type: 'block', isPro: true }), row('button')], overall);
  assert.equal(s.blocksShare, 0.5);
  assert.equal(s.proShare, 0.5);
});
