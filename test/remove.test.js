import test from 'node:test';
import assert from 'node:assert/strict';
import { Remover } from '../lib/remove.js';

function setup({ media, radarr = [], item, jellyfinError, radarrDown } = {}) {
  const calls = [];
  const arr = (name) => ({
    name,
    servers: async () => [{ id: 0 }],
    api: async (_, route, o) => {
      if (radarrDown) throw new Error('Radarr is down');
      if (o?.method) return void calls.push(`${name} ${o.method} ${route}`);
      return radarr;
    },
  });
  const data = { errors: {}, days: { 'movie:1': 5 }, guard: {}, keep: { 'movie:1': true } };
  const r = new Remover({
    store: { data, save() {} },
    seerr: { library: async () => new Map(media ? [['movie:1', { id: 9, ...media }]] : []), forgetLibrary() {}, call: async (m, route, o) => void calls.push(`Seerr ${m} ${route}${o ? ` 4k=${o.query.is4k}` : ''}`) },
    radarr: arr('Radarr'), sonarr: arr('Sonarr'),
    jellyfin: { views: new Map(), view: async () => new Map(item ? [['movie:1', { itemId: 'x' }]] : []), call: async (m, route) => { if (jellyfinError) throw Object.assign(new Error('no'), { status: jellyfinError }); calls.push(`Jellyfin ${m} ${route}`); } },
  });
  return { calls, data, go: () => r.remove({ id: 'u' }, 'movie', 1) };
}
const unlinked = { status: 5, status4k: 1, externalServiceId: null };

test('a linked title goes through Seerr', async () => {
  const s = setup({ media: { status: 5, status4k: 5, externalServiceId: 1, externalServiceId4k: 2 } });
  await s.go();
  assert.deepEqual(s.calls, ['Seerr DELETE /media/9/file 4k=false', 'Seerr DELETE /media/9/file 4k=true']);
  assert.deepEqual([s.data.days, s.data.keep], [{}, {}]);
});
test('an unlinked title is found in Radarr, and only that title is touched', async () => {
  const s = setup({ media: unlinked, item: true, radarr: [{ id: 4, tmdbId: 2, hasFile: true }, { id: 5, tmdbId: 1, hasFile: true }] });
  await s.go();
  assert.deepEqual(s.calls, ['Radarr DELETE /movie/5?deleteFiles=true', 'Seerr DELETE /media/9']);
});
test('a title without files in Radarr is deleted by Jellyfin, then dropped from Radarr', async () => {
  const s = setup({ media: unlinked, item: true, radarr: [{ id: 5, tmdbId: 1, hasFile: false }] });
  await s.go();
  assert.deepEqual(s.calls, ['Jellyfin DELETE /Items/x', 'Radarr DELETE /movie/5?deleteFiles=true', 'Seerr DELETE /media/9']);
});
test('nothing is changed when the files cannot be deleted', async () => {
  for (const [o, message] of [[{ item: true, jellyfinError: 401 }, /does not let your account/], [{}, /Neither Radarr nor Jellyfin/], [{ radarrDown: true }, /Radarr is down/]]) {
    const s = setup({ media: unlinked, radarr: [{ id: 5, tmdbId: 1, hasFile: false }], ...o });
    await assert.rejects(s.go(), message);
    assert.deepEqual(s.calls, []);
    assert.equal(s.data.keep['movie:1'], true);
  }
});
