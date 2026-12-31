import test from 'node:test';
import assert from 'node:assert/strict';
import { Cleaner, planFor } from '../lib/cleanup.js';
import { EpisodeWatcher, Sonarr, followState, lowestResolution } from '../lib/seasons.js';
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
test('a title can have its own limit, and new episodes restart a show', () => {
  const added = (d) => ({ added: { 'tv:1': { at: now - d * DAY } } });
  assert.equal(state('movie:1', media(91), make({}, { days: { 'movie:1': 365 } })), 'scheduled');
  assert.equal(state('tv:1', media(400, { lastSeasonChange: ago(0) }), make({}, added(400))), 'due');
  assert.equal(state('tv:1', media(400), make({}, added(5))), 'scheduled');
  assert.equal(state('tv:1', media(400), make()), 'undated');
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
  d.seasonChoice['tv:1'] = 'picked';
  assert.equal(followState('tv:1', { status: 5 }, d), 'off');
});

// A Sonarr that remembers what it is told.
const HD = { id: 2, name: 'HD', items: [{ allowed: true, quality: { resolution: 1080 } }] };
const ANY = { id: 1, name: 'Any', items: [{ allowed: true, quality: { resolution: 480 } }] };
const watcherWith = ({ profiles = [ANY, HD], series, episodes = [], lib = [['tv:1', media(10, { serviceId: 0, externalServiceId: 77 })]], details = {} }) => {
  const calls = [];
  const data = make();
  const seerr = { ...fakeSeerr(lib, []), details: async () => ({ name: 'Show', externalIds: { tvdbId: 5 }, ...details }) };
  const sonarr = new Sonarr(seerr, {});
  sonarr.server = async () => ({ id: 0, active: 1, setup: { activeDirectory: '/tv', activeProfileId: 1 } });
  sonarr.api = async (server, route, o) => {
    const body = o?.body && JSON.parse(o.body);
    if (o) calls.push([o.method, route, body]);
    if (route === '/qualityprofile') return profiles;
    if (route.startsWith('/series/lookup')) return [{ title: 'Show', seasons: [{ seasonNumber: 1 }, { seasonNumber: 2 }] }];
    if (route.startsWith('/episode?')) return episodes;
    if (route === '/episode/monitor') for (const e of episodes) if (body.episodeIds.includes(e.id)) e.monitored = body.monitored;
    if (route === '/series' && o) return (series = { id: 77, ...body });
    if (route === '/series') return series ? [series] : [];
    if (route.startsWith('/series/') && o) {
      // Like Sonarr, a changed season takes its episodes along.
      for (const s of body.seasons || []) {
        if (s.monitored !== series.seasons.find((x) => x.seasonNumber === s.seasonNumber).monitored) for (const e of episodes) if (e.seasonNumber === s.seasonNumber) e.monitored = s.monitored;
      }
      return (series = body);
    }
    return series;
  };
  return { calls, data, seerr, now: () => series, w: new EpisodeWatcher({ data, save() {} }, seerr, sonarr) };
};
const ep = (id, days, extra = {}) => ({ id, seasonNumber: 1, episodeNumber: id, airDateUtc: ago(days), hasFile: false, monitored: false, ...extra });
const searched = (calls) => calls.filter((c) => c[1] === '/command').flatMap((c) => c[2].episodeIds);

test('new episodes are set up in 1080p, old ones are left alone', async () => {
  const episodes = [ep(1, 20), ep(2, 10, { hasFile: true }), ep(3, -3), ep(4, -12)];
  const t = watcherWith({ series: { id: 77, monitored: true, qualityProfileId: 1, seasons: [] }, episodes });
  await t.w.run(null, now);
  assert.deepEqual(episodes.map((e) => e.monitored), [false, false, true, false]);
  assert.equal(t.now().qualityProfileId, 2);
  assert.deepEqual(searched(t.calls), []);
  // Out for more than a day without a file: searched once. The next one is close enough now.
  const later = now + 5 * 86400000;
  await t.w.run(null, later);
  await t.w.run(null, later);
  assert.deepEqual(searched(t.calls), [3]);
  assert.equal(episodes[3].monitored, true);
  episodes[2].hasFile = true;
  await t.w.run(null, later);
  await t.w.run(null, later);
  assert.deepEqual(t.data.seasonLog.map((l) => l.episodes), [['S01E03']]);
});
test('without a good enough profile nothing is changed, and the reason is kept', async () => {
  const episodes = [ep(1, -2)];
  const t = watcherWith({ profiles: [ANY], series: { id: 77, monitored: true, qualityProfileId: 1, seasons: [] }, episodes });
  await t.w.run(null, now);
  assert.deepEqual(t.calls, []);
  assert.match(t.data.seasonErrors['tv:1'].message, /1080p or better/);
});
test('a show that is gone comes back with its next season, not halfway through one', async () => {
  const next = { seasonNumber: 1, episodeNumber: 7, airDate: ago(-2) };
  const gone = { lib: [['tv:1', { status: 7 }]], episodes: [ep(1, -2)] };
  const mid = watcherWith({ ...gone, details: { seasons: [{ seasonNumber: 1, airDate: ago(30) }], nextEpisodeToAir: next } });
  await mid.w.run(null, now);
  assert.deepEqual(mid.calls, []);
  const start = watcherWith({ ...gone, details: { seasons: [{ seasonNumber: 2, airDate: ago(-2) }] } });
  await start.w.run(null, now);
  const added = start.calls.find((c) => c[0] === 'POST' && c[1] === '/series')[2];
  assert.equal(added.qualityProfileId, 2);
  assert.ok(added.seasons.every((s) => !s.monitored));
  assert.deepEqual(gone.episodes.map((e) => e.monitored), [true]);
});
test('turning it off stops later episodes and leaves the ones already out', async () => {
  const episodes = [ep(1, 20, { monitored: true }), ep(2, 5), ep(3, -3, { monitored: true }), ep(4, 400, { seasonNumber: 0, monitored: true })];
  const t = watcherWith({ series: { id: 77, status: 'continuing', monitored: true, monitorNewItems: 'all', seasons: [{ seasonNumber: 0, monitored: true }, { seasonNumber: 1, monitored: true }] }, episodes });
  await t.w.stop(1, media(10, { serviceId: 0, externalServiceId: 77 }), now);
  assert.deepEqual(episodes.map((e) => e.monitored), [true, false, false, true]);
  assert.equal(t.now().monitorNewItems, 'none');
  assert.deepEqual(t.now().seasons.map((s) => s.monitored), [true, false]);
});

test('the Netflix file gives the newest week for one country, each show once', async () => {
  const rows = ['h', 'X\tAR\tw2\tTV\t1\tA\t', 'X\tUS\tw2\tFilms\t1\tF\t', 'X\tUS\tw2\tTV\t1\tB\t', 'X\tUS\tw2\tTV\t2\tB\t', 'X\tUS\tw1\tTV\t1\tOld\t'];
  assert.deepEqual(await parseNetflix(rows, 'US'), { week: 'w2', movie: [{ rank: 1, title: 'F' }], tv: [{ rank: 1, title: 'B' }] });
});
test('shows stay while their dates cannot be checked, movies still go', async () => {
  const calls = [];
  const data = make({}, { added: { 'tv:2': { at: now - 400 * DAY } } });
  const lib = [['movie:1', media(400, { id: 1 })], ['tv:2', media(400, { id: 2 })]];
  await new Cleaner({ data, save() {} }, fakeSeerr(lib, calls), { refresh: async () => { throw new Error('down'); } }).run(now);
  assert.deepEqual(calls, ['DELETE /media/1/file']);
  await new Cleaner({ data, save() {} }, fakeSeerr(lib.slice(1), calls), { refresh: async () => {} }).run(now);
  assert.deepEqual(calls, ['DELETE /media/1/file', 'DELETE /media/2/file']);
});
