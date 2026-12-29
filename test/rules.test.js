import test from 'node:test';
import assert from 'node:assert/strict';
import { Cleaner, planFor } from '../lib/cleanup.js';
import { SeasonWatcher, airedSeasons, followState, lowestResolution } from '../lib/seasons.js';
import { parseNetflix } from '../lib/top10.js';
import { DEFAULTS } from '../lib/store.js';

const DAY = 86400000;
const now = Date.parse('2026-12-29T12:00:00Z');
const ago = (d) => new Date(now - d * DAY).toISOString();
const media = (days, extra = {}) => ({ id: 1, status: 5, status4k: 1, externalServiceId: 9, mediaAddedAt: ago(days), lastSeasonChange: ago(days), ...extra });
const make = (cleanup = {}, extra = {}) => {
  const d = structuredClone(DEFAULTS);
  Object.assign(d.settings.cleanup, { enabled: true, armedAt: now - 100 * DAY }, cleanup);
  return Object.assign(d, extra);
};
const state = (key, m, d) => planFor(key, m, d, now).state;

test('nothing is due while auto-delete is off', () => {
  assert.equal(state('movie:1', media(999), make({ enabled: false })), 'off');
  assert.equal(DEFAULTS.settings.cleanup.enabled, false);
});
test('a movie is due only past its limit', () => {
  assert.equal(state('movie:1', media(89), make()), 'scheduled');
  assert.equal(state('movie:1', media(91), make()), 'due');
});
test('turning rules on, or exposing one title, gives notice first', () => {
  const p = planFor('movie:1', media(999), make({ armedAt: now }), now);
  assert.equal(p.state, 'scheduled');
  assert.equal(p.deleteAt, now + 7 * DAY);
  assert.equal(state('movie:1', media(999), make({}, { guard: { 'movie:1': now - DAY } })), 'scheduled');
});
test('kept, liked, unlinked, undated and downloading titles stay', () => {
  assert.equal(state('movie:1', media(999), make({}, { keep: { 'movie:1': true } })), 'kept');
  assert.equal(state('movie:1', media(999), make({}, { users: { a: { reviews: { 'movie:1': { stars: 4 } } } } })), 'liked');
  assert.equal(state('movie:1', media(999), make({ keepLiked: false }, { users: { a: { reviews: { 'movie:1': { stars: 4 } } } } })), 'due');
  assert.equal(state('movie:1', media(999, { externalServiceId: null }), make()), 'unmanaged');
  assert.equal(state('movie:1', media(0, { mediaAddedAt: null }), make()), 'undated');
  assert.equal(state('movie:1', media(999, { downloadStatus: [{}] }), make()), 'busy');
});
test('a title can have its own limit, and a new season restarts a show', () => {
  assert.equal(state('movie:1', media(91), make({}, { days: { 'movie:1': 365 } })), 'scheduled');
  assert.equal(state('tv:1', media(400), make()), 'due');
  assert.equal(state('tv:1', media(400, { lastSeasonChange: ago(5) }), make()), 'scheduled');
});

const fakeSeerr = (lib, calls, fail) => ({
  library: async () => new Map(lib),
  title: async () => ({ title: 'T', year: '2000' }),
  forgetLibrary() {},
  meta: {},
  async call(method, route) {
    calls.push(`${method} ${route}`);
    if (fail?.(route)) throw new Error('nope');
  },
});
test('the deleter respects the daily limit, oldest first, and survives a failure', async () => {
  const lib = [1, 2, 3, 4].map((n) => [`movie:${n}`, media(100 + n, { id: n })]);
  const calls = [];
  const data = make({ maxPerDay: 2 });
  const store = { data, save() {} };
  const done = await new Cleaner(store, fakeSeerr(lib, calls, (r) => r.includes('/4/'))).run(now);
  assert.deepEqual(done, ['movie:3', 'movie:2']);
  assert.equal(data.errors['movie:4'].message, 'nope');
  assert.deepEqual(await new Cleaner(store, fakeSeerr(lib, calls)).run(now + 1000), []);
});
test('the deleter does nothing when Seerr cannot be read', async () => {
  const seerr = { ...fakeSeerr([], []), library: async () => { throw new Error('down'); } };
  await assert.rejects(new Cleaner({ data: make(), save() {} }, seerr).run(now), /down/);
});

test('a profile counts by the worst quality it accepts', () => {
  const q = (resolution, allowed = true) => ({ allowed, quality: { resolution } });
  assert.equal(lowestResolution({ items: [q(480), q(1080)] }), 480);
  assert.equal(lowestResolution({ items: [q(480, false), { allowed: true, items: [q(1080), q(1080)] }] }), 1080);
  assert.equal(lowestResolution({ items: [q(0), q(1080)] }), 0);
  assert.equal(lowestResolution({ items: [] }), 0);
});
test('only seasons that have premiered count', () => {
  const s = (seasonNumber, airDate, episodeCount = 8) => ({ seasonNumber, airDate, episodeCount });
  assert.deepEqual(airedSeasons({ seasons: [s(0, '2020-01-01'), s(1, '2020-01-01'), s(2, '2026-12-29'), s(3, '2027-01-05'), s(4, null)] }, now), [1, 2]);
});
test('follow choices', () => {
  const d = make();
  assert.equal(followState('tv:1', { status: 5 }, d), 'library');
  assert.equal(followState('tv:1', { status: 7 }, d), 'watched');
  assert.equal(followState('tv:1', null, d), 'none');
  d.watchedShows['tv:1'] = true;
  assert.equal(followState('tv:1', null, d), 'watched');
  d.users = { a: { reviews: { 'tv:1': { stars: 1 } } } };
  assert.equal(followState('tv:1', { status: 5 }, d), 'disliked');
  d.users.b = { reviews: { 'tv:1': { stars: 5 } } };
  assert.equal(followState('tv:1', { status: 5 }, d), 'library');
  d.seasonChoice['tv:1'] = 'off';
  assert.equal(followState('tv:1', { status: 5 }, d), 'off');
});

const watcherWith = ({ profiles, series, seasons }) => {
  const calls = [];
  const data = make();
  const seerr = {
    ...fakeSeerr([['tv:1', media(10, { serviceId: 0, seasons: [{ seasonNumber: 1, status: 5 }] })]], calls),
    async call(method, route, o) {
      calls.push([method, route, o?.body]);
      return { name: 'Show', externalIds: { tvdbId: 5 }, seasons: seasons() };
    },
  };
  const sonarr = {
    server: async () => ({ id: 0, active: 1 }),
    profiles: async () => profiles,
    find: async () => series,
    change: async (s, id, f) => calls.push(['SONARR', id, f]),
  };
  return { calls, data, w: new SeasonWatcher({ data, save() {} }, seerr, sonarr) };
};
const season = (n, d) => ({ seasonNumber: n, episodeCount: 8, airDate: ago(d).slice(0, 10) });
test('old seasons are left alone, a new one is requested once in 1080p', async () => {
  let list = [season(1, 900), season(2, 500)];
  const { calls, data, w } = watcherWith({
    profiles: [{ id: 2, lowest: 1080 }],
    series: { id: 77, qualityProfileId: 1, seasons: [1, 2, 3].map((n) => ({ seasonNumber: n })) },
    seasons: () => list,
  });
  await w.run(now);
  assert.equal(data.shows['tv:1'], 2);
  assert.ok(!calls.some((c) => c[0] === 'POST'));
  list = [...list, season(3, 0)];
  await w.run(now);
  await w.run(now);
  const posts = calls.filter((c) => c[0] === 'POST');
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0][2].seasons, [3]);
  assert.equal(posts[0][2].profileId, 2);
  assert.deepEqual(calls.find((c) => c[0] === 'SONARR'), ['SONARR', 77, { qualityProfileId: 2 }]);
});
test('without a good enough profile nothing is requested, and it retries later', async () => {
  const { calls, data, w } = watcherWith({ profiles: [], series: {}, seasons: () => [season(1, 900), season(2, 0)] });
  data.shows['tv:1'] = 1;
  await w.run(now);
  assert.ok(!calls.some((c) => c[0] === 'POST'));
  assert.equal(data.shows['tv:1'], 1);
  assert.match(data.seasonErrors['tv:1'].message, /1080p or better/);
});

test('the Netflix file gives the newest week for one country, each show once', async () => {
  const rows = ['h', 'X\tAR\tw2\tTV\t1\tA\t', 'X\tUS\tw2\tFilms\t1\tF\t', 'X\tUS\tw2\tTV\t1\tB\t', 'X\tUS\tw2\tTV\t2\tB\t', 'X\tUS\tw1\tTV\t1\tOld\t'];
  assert.deepEqual(await parseNetflix(rows, 'US'), { week: 'w2', movie: [{ rank: 1, title: 'F' }], tv: [{ rank: 1, title: 'B' }] });
});
