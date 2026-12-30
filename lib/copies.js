// Smaller copies of a movie or episode, to save on a phone or laptop. Jellyfin converts the file
// with the graphics chip it is set up to use, the result is kept here, and the browser fetches it.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const run = promisify(execFile);
const DAY = 86400000;
const KEEP = 3 * DAY;
const AUDIO = 160000;
const IMAGE_SUBS = /^(pgssub|hdmv_pgs_subtitle|pgs|dvdsub|dvd_subtitle|dvbsub|dvb_subtitle|vobsub|xsub)$/i;

// Jellyfin lowers the resolution when it finds the bitrate too low for it, so these are just above
// its limits for HEVC. At 25 frames per second or less it accepts a lower bitrate.
const QUALITIES = [
  { id: '4k', name: '4K', width: 3840, height: 2160, from: 3000, slow: 14200000, fast: 17000000 },
  { id: '1080p', name: '1080p', width: 1920, height: 1080, from: 1800, slow: 3000000, fast: 3700000 },
  { id: '720p', name: '720p', width: 1280, height: 720, from: 1200, slow: 1500000, fast: 1500000 },
];

const videoOf = (source) => (source.MediaStreams || []).find((s) => s.Type === 'Video');
const fpsOf = (v) => v?.RealFrameRate || v?.AverageFrameRate || 30;
const isSlow = (v) => fpsOf(v) <= 25;

// The sizes on offer, largest first. Only ones that save something, and never above the original quality.
export function choices(source) {
  const v = videoOf(source);
  const seconds = (source.RunTimeTicks || 0) / 1e7;
  if (!v || !seconds) return [];
  // Width alone misses older films in 4:3, height alone misses wide ones.
  const width = Math.max(v.Width || 0, Math.round(((v.Height || 0) * 16) / 9));
  const audio = source.MediaStreams.some((s) => s.Type === 'Audio') ? AUDIO : 0;
  return QUALITIES.filter((q) => width >= q.from)
    .map((q) => {
      const bitrate = isSlow(v) ? q.slow : q.fast;
      return { id: q.id, name: q.name, bitrate, size: Math.round(((bitrate + audio) * seconds) / 8 * 1.01) };
    })
    .filter((q) => !source.Size || q.size < source.Size * 0.85);
}

const languages = new Intl.DisplayNames(['en'], { type: 'language' });
function language(code) {
  if (!code || code === 'und') return '';
  try {
    return languages.of(code);
  } catch {
    return code;
  }
}
const layout = (n) => ({ 1: 'mono', 2: 'stereo', 6: '5.1', 8: '7.1' })[n] || '';
export function tracks(source) {
  const of = (type) => source.MediaStreams.filter((s) => s.Type === type);
  const name = (s, ...more) => [language(s.Language) || s.Title || `Track ${s.Index}`, language(s.Language) && s.Title, ...more].filter(Boolean).join(', ');
  const audio = of('Audio').map((s) => ({ index: s.Index, name: name(s, layout(s.Channels)) }));
  const first = audio.find((a) => a.index === source.DefaultAudioStreamIndex) || audio[0];
  return {
    audio,
    defaultAudio: first?.index ?? null,
    // Subtitles that are pictures can only be drawn into the video.
    subtitles: of('Subtitle').map((s) => ({ index: s.Index, burn: IMAGE_SUBS.test(s.Codec || ''), name: name(s, s.IsForced && 'forced', s.IsHearingImpaired && 'SDH', IMAGE_SUBS.test(s.Codec || '') && 'always shown') })),
  };
}

const tidy = (s) => s.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 150);

export class Copies {
  constructor(store, jellyfin, dir) {
    Object.assign(this, { store, jellyfin, dir });
    this.list = store.data.copies;
    this.live = new Map(); // id -> { got, abort, began }
    // Without ffmpeg the result would not play on Apple devices, so the button stays away.
    this.usable = ['ffmpeg', 'ffprobe'].every((x) => spawnSync(x, ['-version'], { stdio: 'ignore' }).status === 0);
    if (!this.usable) console.log('ffmpeg is not installed, so "Download to this device" is off.');
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
    } catch (e) {
      console.error(`Can't keep copies in ${dir}: ${e.message}`);
      this.usable = false;
      return;
    }
    // Half-made files are of no use after a restart, those copies start over.
    const known = new Set(this.list.filter((c) => c.state === 'ready').map((c) => `${c.id}.mp4`));
    for (const f of fs.readdirSync(dir)) if (/^[0-9a-f]{24}\.(part|srt|tmp\.mp4|mp4)$/.test(f) && !known.has(f)) fs.rmSync(path.join(dir, f), { force: true });
    for (const c of this.list) {
      if (c.state === 'converting' || c.state === 'finishing') c.state = 'waiting';
      if (c.state === 'ready' && !fs.existsSync(this.file(c))) Object.assign(c, { state: 'failed', error: 'The file is gone. Make the copy again.' });
    }
    setInterval(() => this.tidy(), 3600000).unref();
    this.tidy();
    this.next();
  }
  file(c, end = 'mp4') {
    return path.join(this.dir, `${c.id}.${end}`);
  }

  // One item as this account may see it. Fails when it isn't theirs to see.
  item(user, itemId) {
    if (!/^[0-9a-f-]{32,36}$/i.test(itemId)) throw new Error('Unknown file');
    return this.jellyfin.call('GET', `/Items/${itemId}?userId=${user.id}&fields=MediaSources,MediaStreams`, { token: user.token });
  }
  async episodes(user, showId) {
    const r = await this.jellyfin.call('GET', `/Shows/${showId}/Episodes?userId=${user.id}&isMissing=false&enableImages=false`, { token: user.token });
    return r.Items.filter((i) => i.LocationType !== 'Virtual').map((i) => ({ itemId: i.Id, season: i.ParentIndexNumber ?? null, episode: i.IndexNumber ?? null, title: i.Name }));
  }

  mine(user) {
    return this.list.filter((c) => c.userId === user.id).map((c) => {
      const live = this.live.get(c.id);
      const done = live ? Math.min(0.99, live.got / c.estimate) : 0;
      const spent = live ? (Date.now() - live.began) / 1000 : 0;
      return {
        id: c.id, key: c.key, title: c.title, name: c.name, quality: c.quality, state: c.state, error: c.error || null, size: c.size || null, estimate: c.estimate,
        percent: c.state === 'converting' ? Math.floor(done * 100) : c.state === 'finishing' || c.state === 'ready' ? 100 : 0,
        seconds: done > 0.02 ? Math.round((spent * (1 - done)) / done) : null,
        until: c.state === 'ready' ? c.at + KEEP : null,
      };
    });
  }

  async add(user, item, { key, title, quality, audio, subtitle }) {
    const source = item.MediaSources?.[0];
    const choice = source && choices(source).find((q) => q.id === quality);
    if (!choice) throw new Error('That size is not available for this file');
    const t = tracks(source);
    const sound = t.audio.find((a) => a.index === audio)?.index ?? t.defaultAudio;
    const sub = t.subtitles.find((s) => s.index === subtitle) || null;
    const same = this.list.find((c) => c.userId === user.id && c.itemId === item.Id && c.quality === choice.name && c.audio === sound && (c.subtitle?.index ?? null) === (sub?.index ?? null) && c.state !== 'failed');
    if (same) return same;
    if (this.list.filter((c) => c.userId === user.id && ['waiting', 'converting', 'finishing'].includes(c.state)).length >= 10) throw new Error('Ten copies are already waiting. Let some finish first.');
    const v = videoOf(source);
    const c = {
      id: crypto.randomBytes(12).toString('hex'), userId: user.id, key, title, name: tidy(`${title} ${choice.name}`), itemId: item.Id, sourceId: source.Id,
      quality: choice.name, bitrate: choice.bitrate, estimate: choice.size, seconds: source.RunTimeTicks / 1e7, fps: isSlow(v) ? Math.ceil(fpsOf(v)) : null,
      audio: sound, subtitle: sub && { index: sub.index, burn: sub.burn, language: source.MediaStreams.find((s) => s.Index === sub.index).Language || 'und' },
      state: 'waiting', at: Date.now(),
    };
    await this.#room(c);
    this.list = this.store.data.copies = [...this.list.filter((x) => !(x.state === 'failed' && x.userId === user.id && x.itemId === item.Id)), c];
    this.store.save();
    this.next();
    return c;
  }
  // The finished file is written next to the first version, so there has to be room for both.
  async #room(c) {
    const { bavail, bsize } = await fs.promises.statfs(this.dir);
    const others = this.list.filter((x) => x.state === 'waiting').reduce((n, x) => n + x.estimate, 0);
    if (bavail * bsize < others + c.estimate * 2.1 + 2e9) throw new Error('The server has too little free space for this copy');
  }

  remove(user, id) {
    const c = this.list.find((x) => x.id === id && x.userId === user.id);
    if (!c) return;
    this.#drop(c);
    this.store.save();
  }
  #drop(c) {
    this.list = this.store.data.copies = this.list.filter((x) => x !== c);
    this.live.get(c.id)?.abort.abort();
    this.#clean(c, true);
  }
  #clean(c, all = false) {
    for (const end of ['part', 'srt', 'tmp.mp4', ...(all ? ['mp4'] : [])]) fs.rmSync(this.file(c, end), { force: true });
  }
  tidy() {
    const old = this.list.filter((c) => ['ready', 'failed'].includes(c.state) && c.at < Date.now() - KEEP);
    old.forEach((c) => this.#drop(c));
    if (old.length) this.store.save();
  }

  // One at a time, so watching something in Jellyfin stays smooth.
  async next() {
    if (this.busy || !this.usable) return;
    const c = this.list.find((x) => x.state === 'waiting');
    if (!c) return;
    this.busy = true;
    const live = { got: 0, abort: new AbortController(), began: Date.now() };
    this.live.set(c.id, live);
    c.state = 'converting';
    this.store.save();
    try {
      await this.#convert(c, live);
      Object.assign(c, { state: 'ready', at: Date.now() });
      console.log(`Copy ready: ${c.name}`);
    } catch (e) {
      if (!live.abort.signal.aborted) {
        console.error(`Copy of ${c.name} failed: ${e.stderr || e.message}`);
        Object.assign(c, { state: 'failed', at: Date.now(), error: e.told ? e.message : 'Converting failed. The server log has the details.' });
      }
    }
    this.live.delete(c.id);
    this.#clean(c, live.abort.signal.aborted);
    this.busy = false;
    this.store.save();
    this.next();
  }

  async #convert(c, live) {
    const { signal } = live.abort;
    const fail = (m) => Object.assign(new Error(m), { told: true });
    const user = this.store.data.users[c.userId];
    if (!user?.token) throw fail('Sign in again, then make the copy again.');
    const q = QUALITIES.find((x) => x.name === c.quality);
    const query = new URLSearchParams({
      static: 'false', container: 'mp4', mediaSourceId: c.sourceId, playSessionId: c.id, deviceId: 'discover-web', context: 'Streaming',
      videoCodec: 'hevc', videoBitRate: c.bitrate, maxWidth: q.width, maxHeight: q.height,
      audioCodec: 'aac', audioBitRate: AUDIO, maxAudioChannels: 2, transcodingMaxAudioChannels: 2,
      enableAutoStreamCopy: 'false', allowVideoStreamCopy: 'false', allowAudioStreamCopy: 'false',
      ...(c.fps ? { maxFramerate: c.fps } : {}),
      ...(c.audio !== null ? { audioStreamIndex: c.audio } : {}),
      ...(c.subtitle?.burn ? { subtitleStreamIndex: c.subtitle.index, subtitleMethod: 'Encode' } : {}),
    });
    const res = await this.jellyfin.stream(`/Videos/${c.itemId}/stream.mp4?${query}`, { token: user.token, signal });
    const count = new Transform({ transform(chunk, _, done) { live.got += chunk.length; done(null, chunk); } });
    await pipeline(Readable.fromWeb(res.body), count, fs.createWriteStream(this.file(c, 'part')), { signal });

    c.state = 'finishing';
    let text = false;
    if (c.subtitle && !c.subtitle.burn) {
      const r = await this.jellyfin.stream(`/Videos/${c.itemId}/${c.sourceId}/Subtitles/${c.subtitle.index}/Stream.srt`, { token: user.token, signal }).catch((e) => {
        if (signal.aborted) throw e;
        throw fail("Jellyfin couldn't read those subtitles. Try without them.");
      });
      await fs.promises.writeFile(this.file(c, 'srt'), Buffer.from(await r.arrayBuffer()));
      text = true;
    }
    // Jellyfin's stream has no index and a label that Apple devices don't accept. This copies it into a regular file.
    const probe = async (file, what) => (await run('ffprobe', ['-v', 'error', ...what, '-of', 'csv=p=0', file], { signal })).stdout.trim();
    const codec = await probe(this.file(c, 'part'), ['-select_streams', 'v:0', '-show_entries', 'stream=codec_name']);
    const tmp = this.file(c, 'tmp.mp4');
    await run('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-i', this.file(c, 'part'), ...(text ? ['-i', this.file(c, 'srt')] : []),
      '-map', '0:v:0', '-map', '0:a?', ...(text ? ['-map', '1:0', '-c:s', 'mov_text', '-metadata:s:s:0', `language=${c.subtitle.language}`, '-disposition:s:0', 'default'] : []),
      '-c:v', 'copy', '-c:a', 'copy', ...(codec.startsWith('hevc') ? ['-tag:v', 'hvc1'] : []), '-metadata', `title=${c.title}`, '-movflags', '+faststart', tmp], { signal, maxBuffer: 1e7 });
    // A conversion that breaks off halfway looks like one that is done.
    const seconds = Number(await probe(tmp, ['-show_entries', 'format=duration']));
    if (!(seconds > c.seconds * 0.98 - 5)) throw fail('Jellyfin stopped converting before the end. Its log has the reason.');
    c.size = (await fs.promises.stat(tmp)).size;
    await fs.promises.rename(tmp, this.file(c));
  }
}
