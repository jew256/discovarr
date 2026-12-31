// When the files of each show arrived, from Sonarr. Seerr's own date for a show moves
// whenever its scan notices a season, even if the files are old.
import { isStored, planFor } from './cleanup.js';

const MINUTE = 60000;
const DAY = 86400000;
const time = (v) => Date.parse(v || '') || 0;

// When an episode first arrived, or 0 if its history doesn't say. A better version of it, or a
// file that was out of reach for a while, isn't a new episode.
export function firstImport(records) {
  let at = 0;
  let missing = false;
  for (const r of [...records].sort((a, b) => time(a.date) - time(b.date))) {
    if (r.eventType === 'downloadFolderImported') {
      if (!at || missing) at = time(r.date);
      missing = false;
    } else if (r.eventType === 'episodeFileDeleted') {
      const reason = (r.data?.reason || r.data?.Reason || '').toLowerCase();
      if (reason === 'missingfromdisk') missing = true;
      else if (reason !== 'upgrade' && reason !== 'manualoverride') at = 0;
    }
  }
  return at;
}

// The newest arrival among the files a show has now.
export function newestFile({ series, files, episodes, history, mediaAddedAt }) {
  const dates = files.map((f) => {
    const added = time(f.dateAdded);
    const first = episodes.filter((e) => e.episodeFileId === f.id)
      .map((e) => firstImport(history.filter((h) => h.episodeId === e.id)))
      .filter(Boolean);
    if (first.length) return Math.min(added || Infinity, Math.max(...first));
    // Files that were there before Sonarr knew the show all carry the day it was added to Sonarr.
    const before = Math.abs(added - time(series.added)) < DAY;
    return before && mediaAddedAt ? Math.min(added, mediaAddedAt) : added;
  });
  return Math.max(0, ...dates);
}

export class FileDates {
  constructor(store, seerr, sonarr) {
    Object.assign(this, { store, seerr, sonarr });
  }

  // Throws if Sonarr can't be asked. The dates from last time stay then.
  refresh({ fresh = false } = {}) {
    if (this.running) return this.running;
    if (!fresh && this.at > Date.now() - 2 * MINUTE) return Promise.resolve();
    this.at = Date.now();
    this.running = this.#refresh().finally(() => (this.running = null));
    return this.running;
  }

  async #refresh() {
    const { store, seerr, sonarr } = this;
    const { data } = store;
    const shows = [...(await seerr.library())].filter(([k, m]) => k.startsWith('tv:') && isStored(m));
    if (!shows.length) return;
    const servers = [];
    for (const server of await sonarr.servers()) servers.push({ server, list: await sonarr.api(server, '/series') });

    const jobs = [];
    for (const [key, m] of shows) {
      const id = Number(key.split(':')[1]);
      const own = servers.flatMap(({ server, list }) => list
        .filter((s) => (m.tvdbId && s.tvdbId === m.tvdbId) || s.tmdbId === id
          || (m.serviceId === server.id && m.externalServiceId === s.id) || (m.serviceId4k === server.id && m.externalServiceId4k === s.id))
        .filter((s) => s.statistics?.episodeFileCount > 0)
        .map((series) => ({ server, series })));
      if (!own.length) delete data.added[key];
      else {
        // Only shows whose files changed have to be looked at again.
        const sig = own.map(({ server, series: s }) => [server.id, s.id, s.statistics.episodeFileCount, s.statistics.sizeOnDisk].join('/')).join();
        if (data.added[key]?.sig !== sig) jobs.push({ key, m, own, sig });
      }
    }

    let problem = null;
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let job; !problem && (job = jobs.shift()); ) {
        const { key, m, own, sig } = job;
        try {
          let at = 0;
          for (const { server, series } of own) {
            const [files, episodes, history] = await Promise.all(['/episodefile', '/episode', '/history/series'].map((r) => sonarr.api(server, `${r}?seriesId=${series.id}`)));
            at = Math.max(at, newestFile({ series, files, episodes, history, mediaAddedAt: time(m.mediaAddedAt) }));
          }
          if (at) this.#set(key, m, { at, sig });
        } catch (e) {
          problem = e;
        }
      }
    }));
    store.save();
    if (problem) throw problem;
  }

  // A date that moves back brings the deletion forward, so the notice period comes first.
  #set(key, m, next) {
    const { data } = this.store;
    const shown = data.added[key]?.at ?? Math.max(time(m.mediaAddedAt), time(m.lastSeasonChange));
    data.added[key] = next;
    if (next.at < shown && planFor(key, m, data).deleteAt < Date.now() + data.settings.cleanup.graceDays * DAY) data.guard[key] = Date.now();
  }
}
