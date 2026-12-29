import test from 'node:test';
import assert from 'node:assert/strict';
import { Progress, seconds, stateOf, summarize } from '../lib/progress.js';

test('time left is read with and without days', () => {
  assert.equal(seconds('00:10:05'), 605);
  assert.equal(seconds('1.02:00:00'), 93600);
  assert.equal(seconds(undefined), null);
});
test('a season pack counts once, not once per episode', () => {
  const ep = (n) => ({ id: n, downloadId: 'A', size: 1000, sizeleft: 250, status: 'downloading', timeleft: '00:01:00', episode: { seasonNumber: 2, episodeNumber: n } });
  const s = summarize([ep(1), ep(2), ep(3)]);
  assert.equal(s.size, 1000);
  assert.equal(s.percent, 75);
  assert.deepEqual(s.parts.map((p) => p.label), ['Season 2, 3 episodes']);
});
test('several downloads add up, and a problem is shown first', () => {
  const s = summarize([
    { id: 1, downloadId: 'A', size: 100, sizeleft: 0, status: 'completed', trackedDownloadState: 'importPending', episode: { seasonNumber: 1, episodeNumber: 1 } },
    { id: 2, downloadId: 'B', size: 100, sizeleft: 100, status: 'warning', errorMessage: 'The download is stalled with no connections', episode: { seasonNumber: 1, episodeNumber: 2 } },
  ]);
  assert.equal(s.percent, 50);
  assert.equal(s.state, 'problem');
  assert.match(s.message, /stalled/);
});
test('states', () => {
  assert.equal(stateOf({ status: 'paused' }), 'paused');
  assert.equal(stateOf({ status: 'queued' }), 'waiting');
  assert.equal(stateOf({ status: 'completed', trackedDownloadState: 'importing' }), 'importing');
  assert.equal(stateOf({ status: 'completed', trackedDownloadStatus: 'warning', trackedDownloadState: 'importPending' }), 'problem');
  assert.equal(stateOf({ status: 'downloading', trackedDownloadStatus: 'ok' }), 'downloading');
});
test('no size yet is zero, not a crash', () => assert.equal(summarize([{ id: 1, size: 0, sizeleft: 0, status: 'queued' }]).percent, 0));
test("when Radarr can't be reached, Seerr's copy is used", async () => {
  const lib = new Map([['movie:5', { mediaType: 'movie', serviceId: 0, externalServiceId: 9, downloadStatus: [{ size: 10, sizeLeft: 5, status: 'downloading', timeLeft: '00:02:00' }] }]]);
  const arr = { servers: async () => [{ id: 0, base: 'x' }], api: async () => { throw new Error('refused'); } };
  const r = await new Progress({ library: async () => lib }, { movie: arr }).get();
  assert.equal(r.items['movie:5'].percent, 50);
  assert.equal(r.items['movie:5'].seconds, 120);
  assert.deepEqual(r.errors, ['refused']);
});
