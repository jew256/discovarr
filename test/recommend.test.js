import test from 'node:test';
import assert from 'node:assert/strict';
import { recommend } from '../lib/recommend.js';

const movie = (id) => ({ key: `movie:${id}`, type: 'movie', id, title: `Film ${id}`, genres: [], votes: 0 });
// Every title N leads to exactly one suggestion, N + 1000.
const setup = (stars) => {
  const asked = [];
  const reviews = Object.fromEntries(stars.map((s, i) => [`movie:${i + 1}`, { stars: s, at: i, item: movie(i + 1) }]));
  const seerr = { list: async (route) => { const id = Number(route.split('/')[2]); asked.push(id); return { items: [movie(id + 1000)] }; }, title: async () => null };
  const go = async (order) => (await recommend(seerr, { reviews, order: order.map((n) => `movie:${n}`), watched: new Map(), library: new Map() })).map((x) => x.id - 1000);
  return { go, asked };
};

test('suggestions follow the ranking when the stars are equal', async () => {
  const { go } = setup([5, 5, 5, 5]);
  assert.deepEqual(await go([3, 1, 4, 2]), [3, 1, 4, 2]);
  assert.deepEqual(await go([2, 4, 1, 3]), [2, 4, 1, 3]);
  // An unranked title counts as before, below the ranked ones.
  assert.deepEqual(await go([3, 1, 4]), [3, 1, 4, 2]);
});
test('stars still decide what someone likes', async () => {
  const { go, asked } = setup([2, 5, 3]);
  assert.deepEqual(await go([1, 3, 2]), [2]);
  assert.ok(!asked.includes(3));
});
test('favorites count however long ago they were rated', async () => {
  const { go } = setup(Array(60).fill(5));
  const without = await go([]);
  assert.ok(!without.includes(1));
  const ranked = await go([1, 2, ...Array.from({ length: 58 }, (_, i) => i + 3)]);
  assert.deepEqual(ranked.slice(0, 2), [1, 2]);
  assert.equal(ranked.length, 24);
  assert.ok(ranked.includes(60), 'new ratings keep their share');
});
test('filters go before the cut, and look further when little is left', async () => {
  const review = { 'movie:1': { stars: 5, at: 1, item: movie(1) } };
  const pages = [];
  const seerr = { title: async () => null, list: async (route, { page }) => {
    pages.push(page);
    return { items: Array.from({ length: 80 }, (_, i) => ({ ...movie(page * 1000 + i), type: i === 79 ? 'tv' : 'movie', key: `x:${page}:${i}` })) };
  } };
  const go = (keep) => recommend(seerr, { reviews: review, watched: new Map(), library: new Map() }, { keep });
  assert.equal((await go(null)).length, 60);
  assert.deepEqual(pages, [1]);
  assert.deepEqual((await go((i) => i.type === 'tv')).map((i) => i.key), ['x:1:79', 'x:2:79']);
});
