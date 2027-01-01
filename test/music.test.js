import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Music, albumStatus, isMusicId } from '../lib/music.js';

const ARTIST = 'aaaaaaaa-0000-4000-8000-000000000001';
const ALBUM = 'bbbbbbbb-0000-4000-8000-000000000001';
const OTHER = 'bbbbbbbb-0000-4000-8000-000000000002';

function setup({ artist = null, albums = [], roots = [{ path: '/music', accessible: true, defaultQualityProfileId: 3, defaultMetadataProfileId: 4, defaultNewItemMonitorOption: 'none' }] } = {}) {
  const sent = [];
  let busy = 2;
  const lidarr = {
    on: true,
    call: async (route) => {
      if (route.startsWith('/artist?')) return artist ? [artist] : [];
      if (route.startsWith('/artist/lookup')) return [{ id: 0, foreignArtistId: ARTIST, artistName: 'Air' }];
      if (route.startsWith('/album/lookup')) return [albums.find((a) => a.foreignAlbumId === ALBUM) || { id: 0, title: 'Moon', foreignAlbumId: ALBUM, artist: artist || { id: 0, foreignArtistId: ARTIST, artistName: 'Air' } }];
      if (route.startsWith('/album?')) return albums;
      if (route === '/rootfolder') return roots;
      if (route === '/command') return [{ name: 'RefreshArtist', status: busy-- > 0 ? 'started' : 'completed' }];
      throw new Error(route);
    },
    send: async (method, route, body) => {
      sent.push([`${method} ${route}`, body, busy]);
      return { id: 7 };
    },
  };
  const music = new Music({ lidarr, jellyfin: {}, progress: { get: async () => ({ items: {} }) } });
  music.pause = 1;
  return { music, sent };
}
const settle = () => new Promise((r) => setTimeout(r, 60));

test('an album by a new artist is added alone, and searched for once Lidarr has read up on it', async () => {
  const { music, sent } = setup();
  await music.getAlbum(ALBUM);
  await settle();
  const [route, body] = sent[0];
  assert.equal(route, 'POST /album');
  assert.deepEqual([body.monitored, body.artist.monitored, body.artist.monitorNewItems, body.artist.rootFolderPath, body.artist.qualityProfileId, body.artist.metadataProfileId], [true, true, 'none', '/music', 3, 4]);
  assert.deepEqual(body.artist.addOptions, { monitor: 'unknown', albumsToMonitor: [ALBUM], searchForMissingAlbums: false });
  assert.deepEqual(sent.slice(1).map((s) => s[0]), ['PUT /album/monitor', 'POST /command']);
  assert.deepEqual(sent[2][1], { name: 'AlbumSearch', albumIds: [7] });
  assert.ok(sent[1][2] < 0, 'waited for the refresh');
});
test('an album Lidarr already lists is only turned on and searched for', async () => {
  const artist = { id: 1, foreignArtistId: ARTIST, monitored: false };
  const { music, sent } = setup({ artist, albums: [{ id: 5, foreignAlbumId: ALBUM, artist }] });
  await music.getAlbum(ALBUM);
  assert.deepEqual(sent.map((s) => [s[0], s[1]]), [
    ['PUT /artist/editor', { artistIds: [1], monitored: true }],
    ['PUT /album/monitor', { albumIds: [5], monitored: true }],
    ['POST /command', { name: 'AlbumSearch', albumIds: [5] }],
  ]);
});
test('everything by an artist skips what is there, and does not search for albums that are not out', async () => {
  const album = (id, have, releaseDate) => ({ id, releaseDate, statistics: { trackFileCount: have, totalTrackCount: 10 } });
  const { music, sent } = setup({ artist: { id: 1, foreignArtistId: ARTIST, monitored: true }, albums: [album(1, 10, '2001-01-01'), album(2, 3, '2002-01-01'), album(3, 0, '2099-01-01')] });
  await music.getArtist(ARTIST);
  assert.deepEqual(sent.map((s) => s[1]), [{ albumIds: [2, 3], monitored: true }, { name: 'AlbumSearch', albumIds: [2] }]);
  const fresh = setup();
  await fresh.music.getArtist(ARTIST);
  assert.deepEqual(fresh.sent[0][1].addOptions, { monitor: 'all', searchForMissingAlbums: true });
});
test('nothing is added when Lidarr has no usable folder', async () => {
  const { music, sent } = setup({ roots: [{ path: '/gone', accessible: false }] });
  await assert.rejects(music.getAlbum(ALBUM), /no root folder/);
  assert.deepEqual(sent, []);
});
test('album states, ids and pictures', () => {
  assert.equal(albumStatus({ id: 1, monitored: true, statistics: { trackFileCount: 9, totalTrackCount: 10 } }), 'partial');
  assert.equal(albumStatus({ id: 1, monitored: true, statistics: { trackFileCount: 10, totalTrackCount: 10 } }), 'available');
  assert.equal(albumStatus({ id: 1, monitored: true }), 'wanted');
  assert.equal(albumStatus({ id: 0, monitored: true }), null);
  assert.deepEqual([isMusicId(OTHER), isMusicId('../../x'), isMusicId(undefined)], [true, false, false]);
  const { music } = setup();
  assert.equal(music.cover('artist', ARTIST), null);
  assert.match(music.cover('album', ALBUM), /^https:\/\/coverartarchive\.org\/release-group\/bbbb/);
});

test('an artist page survives a busy, a refusing and a silent MusicBrainz', async (t) => {
  const group = (id) => ({ id, title: id === ALBUM ? 'Moon' : 'Sun', 'primary-type': 'Album', 'secondary-types': [], 'first-release-date': '1998' });
  const pages = async (answers, name = []) => {
    let asked = 0;
    const server = http.createServer((req, res) => {
      const a = answers[Math.min(asked++, answers.length - 1)];
      if (a === 'silent') return;
      res.writeHead(typeof a === 'number' ? a : 200).end(JSON.stringify(a));
    }).listen(0);
    t.after(() => { server.closeAllConnections(); server.close(); });
    await new Promise((r) => server.once('listening', r));
    const call = async (route) => {
      if (route.startsWith('/artist/lookup')) return [{ id: 0, foreignArtistId: ARTIST, artistName: 'Air' }];
      return route.startsWith('/album/lookup') ? name : [];
    };
    const music = new Music({ lidarr: { call }, jellyfin: { call: async () => ({ Items: [] }) }, progress: { get: async () => ({ items: {} }) }, catalogUrl: `http://127.0.0.1:${server.address().port}` });
    music.askPause = 1;
    music.patience = 300;
    const a = await music.artist({ id: 'u' }, ARTIST);
    return [a.albums.map((x) => x.title).sort(), a.problem, asked];
  };
  const all = { 'release-group-count': 2, 'release-groups': [group(ALBUM), group(OTHER)] };
  const byName = [{ id: 0, title: 'Moon', foreignAlbumId: ALBUM, artist: { foreignArtistId: ARTIST } }, { id: 0, title: 'Wrong', foreignAlbumId: OTHER, artist: { foreignArtistId: OTHER } }];
  assert.deepEqual(await pages([503, 503, all]), [['Moon', 'Sun'], null, 3]);
  assert.deepEqual(await pages([503], byName), [['Moon'], 'MusicBrainz is busy', 7]);
  assert.deepEqual(await pages([400], byName), [['Moon'], 'MusicBrainz refused the question (HTTP 400)', 1]);
  assert.deepEqual((await pages(['silent'], byName)).slice(0, 2), [['Moon'], 'MusicBrainz is slow to answer']);
  // What came before the failure is kept.
  assert.deepEqual(await pages([{ 'release-group-count': 150, 'release-groups': [group(OTHER)] }, 400], byName), [['Moon', 'Sun'], 'MusicBrainz refused the question (HTTP 400)', 2]);
});
