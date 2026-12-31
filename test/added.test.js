import test from 'node:test';
import assert from 'node:assert/strict';
import { FileDates, firstImport, newestFile } from '../lib/added.js';
import { DEFAULTS } from '../lib/store.js';
import { planFor } from '../lib/cleanup.js';

const DAY = 86400000;
const now = Date.now();
const iso = (days) => new Date(now - days * DAY).toISOString();
const days = (ms) => (ms ? Math.round((now - ms) / DAY) : null);
const imported = (d) => ({ episodeId: 1, eventType: 'downloadFolderImported', date: iso(d) });
const deleted = (d, reason) => ({ episodeId: 1, eventType: 'episodeFileDeleted', date: iso(d), data: { reason } });

test('an upgrade or a file that was out of reach keeps the first date, a new download does not', () => {
  assert.equal(days(firstImport([imported(1), deleted(1.01, 'Upgrade'), imported(100)])), 100);
  assert.equal(days(firstImport([imported(100), deleted(2, 'MissingFromDisk')])), 100);
  assert.equal(days(firstImport([imported(100), deleted(9, 'MissingFromDisk'), imported(3)])), 3);
  assert.equal(days(firstImport([imported(100), deleted(9, 'Manual'), imported(3)])), 3);
  assert.equal(firstImport([imported(100), deleted(9, 'Manual')]), 0);
});
test('files from before Sonarr knew the show use the older date, later ones their own', () => {
  const show = { series: { added: iso(2) }, episodes: [{ id: 1, episodeFileId: 7 }, { id: 2, episodeFileId: 8 }], history: [], mediaAddedAt: now - 300 * DAY };
  assert.equal(days(newestFile({ ...show, files: [{ id: 7, dateAdded: iso(2) }] })), 300);
  assert.equal(days(newestFile({ ...show, files: [{ id: 7, dateAdded: iso(2) }, { id: 8, dateAdded: iso(0) }] })), 0);
});
test('an old show that looked new gets its real date and the notice period, and is read again only when files change', async () => {
  const data = structuredClone(DEFAULTS);
  Object.assign(data.settings.cleanup, { enabled: true, armedAt: now - 100 * DAY });
  const media = { status: 5, status4k: 1, tvdbId: 5, externalServiceId: 3, serviceId: 0, mediaAddedAt: iso(400), lastSeasonChange: iso(0) };
  const series = { id: 3, tvdbId: 5, added: iso(400), statistics: { episodeFileCount: 1, sizeOnDisk: 10 } };
  let calls = 0;
  let down = false;
  const answers = { '/episodefile': [{ id: 7, dateAdded: iso(350) }], '/episode': [{ id: 1, episodeFileId: 7 }], '/history/series': [imported(350)] };
  const sonarr = { servers: async () => [{ id: 0 }], api: async (_, route) => {
    if (down) throw new Error('down');
    if (route === '/series') return [series];
    calls++;
    return answers[route.split('?')[0]];
  } };
  const dates = new FileDates({ data, save() {} }, { library: async () => new Map([['tv:1', media]]) }, sonarr);
  await dates.refresh();
  const plan = planFor('tv:1', media, data);
  assert.deepEqual([days(plan.addedAt), plan.state, Math.round((plan.deleteAt - now) / DAY)], [350, 'scheduled', 7]);
  await dates.refresh({ fresh: true });
  assert.equal(calls, 3);
  series.statistics = { episodeFileCount: 2, sizeOnDisk: 20 };
  answers['/episodefile'].push({ id: 8, dateAdded: iso(1) });
  await dates.refresh({ fresh: true });
  assert.equal(days(data.added['tv:1'].at), 1);
  down = true;
  await assert.rejects(dates.refresh({ fresh: true }), /down/);
  assert.equal(days(data.added['tv:1'].at), 1);
});
