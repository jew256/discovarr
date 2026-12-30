import test from 'node:test';
import assert from 'node:assert/strict';
import { choices, tracks } from '../lib/copies.js';

const file = (Width, Height, Size, more = {}) => ({ Size, RunTimeTicks: 7200e7, MediaStreams: [{ Type: 'Video', Index: 0, Width, Height, RealFrameRate: 23.976, ...more }, { Type: 'Audio', Index: 1 }] });
const offer = (source) => choices(source).map((c) => `${c.name} ${(c.size / 1e9).toFixed(1)}`);

test('sizes follow the length, and stay below the original in quality and size', () => {
  assert.deepEqual(offer(file(3840, 1600, 30e9)), ['4K 13.1', '1080p 2.9', '720p 1.5']);
  assert.deepEqual(offer(file(1920, 800, 9e9)), ['1080p 2.9', '720p 1.5']);
  assert.deepEqual(offer(file(1440, 1080, 9e9)), ['1080p 2.9', '720p 1.5']);
  assert.deepEqual(offer(file(1920, 1080, 3e9)), ['720p 1.5']);
  assert.deepEqual(offer(file(720, 576, 3e9)), []);
  assert.deepEqual(offer(file(1920, 1080, 30e9, { RealFrameRate: 59.94 })), ['1080p 3.5', '720p 1.5']);
});
// Jellyfin picks a smaller picture when it finds the bitrate too low. These are its own numbers
// (ResolutionNormalizer and ScaleBitrate in Jellyfin 10.10 and 10.11).
test('the bitrates are high enough for Jellyfin to keep the resolution', () => {
  const least = { '4K': 28000000, '1080p': 6000000, '720p': 3000000 };
  for (const fps of [23.976, 25, 29.97, 59.94]) {
    for (const c of choices(file(3840, 2160, 90e9, { RealFrameRate: fps }))) {
      const factor = c.bitrate <= 2e6 ? 2.5 : c.bitrate <= 3e6 ? 2 : 1 / 0.6;
      const reference = c.bitrate * factor * (fps <= 25 ? 30 / Math.ceil(fps) : 1);
      assert.ok(reference > least[c.name], `${c.name} at ${fps}`);
    }
  }
});
test('tracks get readable names, and picture subtitles are marked', () => {
  const t = tracks({ DefaultAudioStreamIndex: 2, MediaStreams: [
    { Type: 'Audio', Index: 1, Language: 'eng', Channels: 6 }, { Type: 'Audio', Index: 2, Language: 'fre', Title: 'Commentary', Channels: 2 },
    { Type: 'Subtitle', Index: 3, Language: 'spa', Codec: 'subrip', IsForced: true }, { Type: 'Subtitle', Index: 4, Codec: 'PGSSUB' }] });
  assert.deepEqual(t.audio.map((a) => a.name), ['English, 5.1', 'French, Commentary, stereo']);
  assert.equal(t.defaultAudio, 2);
  assert.deepEqual(t.subtitles, [{ index: 3, burn: false, name: 'Spanish, forced' }, { index: 4, burn: true, name: 'Track 4, always shown' }]);
});
