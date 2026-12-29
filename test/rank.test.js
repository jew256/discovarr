import test from 'node:test';
import assert from 'node:assert/strict';
import { answer, question, undo, unplace, unranked } from '../lib/rank.js';

const person = (n) => ({
  reviews: Object.fromEntries(Array.from({ length: n }, (_, i) => [`movie:${i}`, { stars: 3, at: i }])),
  order: [], placing: null, placed: null,
});
// Someone whose real taste is: a lower secret number is better.
const run = (user, taste) => {
  let asked = 0;
  for (let q; (q = question(user)); asked++) answer(user, q.key, q.against, taste(q.key) < taste(q.against));
  return asked;
};
const taste = (key) => (Number(key.split(':')[1]) * 37) % 101;

test('ranking ends with every title in its true place, no ties, in few questions', () => {
  const u = person(60);
  const asked = run(u, taste);
  assert.equal(new Set(u.order).size, 60);
  assert.deepEqual(u.order, [...u.order].sort((a, b) => taste(a) - taste(b)));
  assert.ok(asked <= 60 * 6, `asked ${asked}`);
});
test('a stale or repeated answer changes nothing', () => {
  const u = person(5);
  const q = question(u);
  answer(u, q.key, q.against, true);
  const before = JSON.stringify(u);
  answer(u, q.key, q.against, true);
  question(u);
  assert.equal(JSON.stringify(u.order), JSON.stringify(JSON.parse(before).order));
});
test('undo takes back an answer, also one that finished a title', () => {
  const u = person(3);
  const q1 = question(u);
  answer(u, q1.key, q1.against, true);
  assert.equal(u.order.length, 2);
  const q2 = question(u);
  assert.equal(q2.canUndo, true);
  undo(u);
  assert.deepEqual([question(u).key, question(u).against], [q1.key, q1.against]);
  assert.equal(u.order.length, 1);
  undo(u);
  assert.equal(question(u).key, q1.key);
});
test('removing or re-ranking a title keeps the others in order', () => {
  const u = person(20);
  run(u, taste);
  const kept = u.order.filter((k) => k !== 'movie:7');
  unplace(u, 'movie:7');
  assert.deepEqual(u.order, kept);
  assert.deepEqual(unranked(u), ['movie:7']);
  run(u, taste);
  assert.deepEqual(u.order, [...u.order].sort((a, b) => taste(a) - taste(b)));
});
test('stopping halfway and coming back asks the same question', () => {
  const u = person(9);
  for (let i = 0; i < 6; i++) { const q = question(u); answer(u, q.key, q.against, false); }
  const saved = JSON.parse(JSON.stringify(u));
  assert.deepEqual(question(saved), question(u));
});
