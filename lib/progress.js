// Live downloads, read from the Radarr, Sonarr and Lidarr queues. They track whichever
// download client you use, such as qBittorrent.
const STATES = {
  downloading: 'Downloading',
  waiting: 'Waiting to start',
  paused: 'Paused',
  importing: 'Moving into your library',
  problem: 'Problem',
};
// When a title has several downloads, the first match here describes the title.
const ORDER = ['problem', 'downloading', 'importing', 'paused', 'waiting'];

// "1.02:03:04" and "02:03:04" both occur.
export function seconds(text) {
  const m = /^(?:(\d+)\.)?(\d+):(\d+):(\d+)/.exec(text || '');
  return m ? (Number(m[1]) || 0) * 86400 + m[2] * 3600 + m[3] * 60 + Number(m[4]) : null;
}

export function stateOf(r) {
  const tracked = r.trackedDownloadState || '';
  if (r.trackedDownloadStatus === 'error' || ['failed', 'warning', 'downloadClientUnavailable'].includes(r.status) || /^(importBlocked|failed)/i.test(tracked)) return 'problem';
  // Finished, but Radarr or Sonarr can't place the files without help.
  if (r.trackedDownloadStatus === 'warning' && /^import/i.test(tracked)) return 'problem';
  if (r.status === 'completed' || /^import/i.test(tracked)) return 'importing';
  if (r.status === 'paused') return 'paused';
  if (r.status === 'queued' || r.status === 'delay') return 'waiting';
  return 'downloading';
}

const message = (r) =>
  r.errorMessage || (r.statusMessages || []).flatMap((m) => (m.messages?.length ? m.messages : [m.title])).filter(Boolean)[0] || '';

const two = (n) => String(n).padStart(2, '0');

// Turns the queue records of one title into one summary.
export function summarize(records) {
  // A season pack appears once per episode, each time with the size of the whole pack.
  const downloads = new Map();
  for (const r of records) {
    const id = r.downloadId || `record-${r.id}`;
    const d = downloads.get(id) || { r, episodes: [] };
    if (r.episode) d.episodes.push([r.episode.seasonNumber, r.episode.episodeNumber]);
    downloads.set(id, d);
  }
  const parts = [...downloads.values()].map(({ r, episodes }) => {
    const [first] = episodes;
    const state = stateOf(r);
    const label = !first ? '' : episodes.length === 1 ? `S${two(first[0])}E${two(first[1])}` : `Season ${first[0]}, ${episodes.length} episodes`;
    return {
      label,
      state,
      stateText: STATES[state],
      message: state === 'problem' ? message(r) : '',
      size: r.size || 0,
      left: r.sizeleft || 0,
      percent: r.size ? Math.min(100, Math.floor((1 - r.sizeleft / r.size) * 100)) : 0,
      seconds: state === 'downloading' ? seconds(r.timeleft) : null,
    };
  });
  const size = parts.reduce((n, p) => n + p.size, 0);
  const left = parts.reduce((n, p) => n + p.left, 0);
  const state = ORDER.find((s) => parts.some((p) => p.state === s));
  const times = parts.map((p) => p.seconds).filter((s) => s !== null);
  return {
    percent: size ? Math.min(100, Math.floor((1 - left / size) * 100)) : 0,
    state,
    stateText: STATES[state],
    message: parts.find((p) => p.message)?.message || '',
    seconds: times.length ? Math.max(...times) : null,
    size,
    left,
    parts: parts.sort((a, b) => a.label.localeCompare(b.label)),
  };
}

export class Progress {
  constructor(seerr, arrs) {
    this.seerr = seerr;
    this.arrs = arrs; // { movie: Arr, tv: Arr, album: Lidarr }
    this.refreshed = new Map();
  }

  // Every open page asks for this, so answers are shared for a few seconds.
  get() {
    if (!this.answer || this.until < Date.now()) {
      this.until = Date.now() + 4000;
      this.answer = this.#load();
      this.answer.catch(() => (this.answer = null));
    }
    return this.answer;
  }

  async #load() {
    const lib = await this.seerr.library();
    const byService = new Map();
    for (const [key, m] of lib) {
      if (m.externalServiceId != null) byService.set(`${m.mediaType}:${m.serviceId}:${m.externalServiceId}`, key);
      if (m.externalServiceId4k != null) byService.set(`${m.mediaType}:${m.serviceId4k}:${m.externalServiceId4k}`, key);
    }
    const found = new Map();
    const albums = {};
    const errors = [];
    const add = (key, r) => found.set(key, [...(found.get(key) || []), r]);
    for (const [type, arr] of Object.entries(this.arrs)) {
      let servers = [];
      try {
        servers = await arr.servers();
      } catch (e) {
        errors.push(e.message);
      }
      await Promise.all(servers.map(async (s) => {
        try {
          this.#refresh(arr, s);
          const extra = { movie: 'includeMovie=true', tv: 'includeSeries=true&includeEpisode=true', album: 'includeAlbum=true&includeArtist=true' }[type];
          const { records } = await arr.api(s, `/queue?page=1&pageSize=1000&${extra}`);
          for (const r of records) {
            if (type === 'album') {
              if (r.album?.foreignAlbumId) {
                add(`album:${r.album.foreignAlbumId}`, r);
                albums[`album:${r.album.foreignAlbumId}`] = { title: r.album.title, artist: r.album.artist?.artistName || r.artist?.artistName || '' };
              }
              continue;
            }
            const service = type === 'movie' ? r.movieId : r.seriesId;
            const tmdbId = type === 'movie' ? r.movie?.tmdbId : r.series?.tmdbId;
            const key = byService.get(`${type}:${s.id}:${service}`) || (tmdbId && `${type}:${tmdbId}`);
            if (key) add(key, r);
          }
        } catch (e) {
          errors.push(e.message);
          this.#fromSeerr(lib, type, s.id, add);
        }
      }));
    }
    return { items: Object.fromEntries([...found].map(([k, r]) => [k, { ...summarize(r), ...albums[k] }])), errors };
  }

  // Asks for fresh numbers from the download client. Left alone, they can be over a minute old.
  #refresh(arr, server) {
    if (this.refreshed.get(server.base) > Date.now() - 15000) return;
    this.refreshed.set(server.base, Date.now());
    arr.api(server, '/command', { method: 'POST', body: JSON.stringify({ name: 'RefreshMonitoredDownloads' }) }).catch(() => {});
  }

  // Seerr keeps its own, slower copy of the queue. Better than nothing.
  #fromSeerr(lib, type, serverId, add) {
    for (const [key, m] of lib) {
      if (m.mediaType !== type) continue;
      const mine = [...(m.serviceId === serverId ? m.downloadStatus || [] : []), ...(m.serviceId4k === serverId ? m.downloadStatus4k || [] : [])];
      for (const d of mine) add(key, { ...d, sizeleft: d.sizeLeft, timeleft: d.timeLeft });
    }
  }
}
