import test from 'node:test';
import assert from 'node:assert/strict';
import { answer, question, rankAgain, stopRankingAgain, undo, unplace, unranked } from '../lib/rank.js';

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
test('ranking again keeps the old place until it is finished', () => {
  const u = person(20);
  run(u, taste);
  const before = [...u.order];
  rankAgain(u, 'movie:7');
  const first = question(u);
  assert.equal(first.key, 'movie:7');
  assert.equal(first.canUndo, false);
  answer(u, first.key, first.against, true);
  assert.deepEqual(u.order, before);
  stopRankingAgain(u);
  assert.deepEqual(u.order, before);
  assert.equal(question(u), null);

  // Finished with a new opinion: only this title moves, and undo brings the old list back.
  for (const best of [true, false]) {
    rankAgain(u, 'movie:7');
    for (let q; (q = question(u)); ) {
      assert.notEqual(q.against, 'movie:7');
      answer(u, q.key, q.against, best);
    }
    const rest = before.filter((k) => k !== 'movie:7');
    assert.deepEqual(u.order, best ? ['movie:7', ...rest] : [...rest, 'movie:7']);
    if (best) {
      undo(u);
      assert.deepEqual(u.order, before);
      assert.equal(question(u).key, 'movie:7');
      stopRankingAgain(u);
    }
  }
});
test('ranking again does not disturb titles that still wait', () => {
  const u = person(6);
  run(u, taste);
  u.reviews['movie:9'] = { stars: 3, at: 99 };
  rankAgain(u, 'movie:2');
  stopRankingAgain(u);
  assert.equal(question(u).key, 'movie:9');
  run(u, taste);
  assert.deepEqual(u.order, [...u.order].sort((a, b) => taste(a) - taste(b)));
  assert.equal(new Set(u.order).size, 7);
});
