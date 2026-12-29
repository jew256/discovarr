import { inLibrary } from './seerr.js';
import { lovedByAnyone } from './store.js';

export const DAY = 86400000;
const time = (v) => (v ? Date.parse(v) || 0 : 0);

// Decides what happens to one library title. No side effects, so the page and the
// deleter always agree.
export function planFor(key, media, data, now = Date.now()) {
  const c = data.settings.cleanup;
  const type = key.split(':')[0];
  const added = time(media.mediaAddedAt);
  // A new season restarts the clock for a show.
  const addedAt = added && type === 'tv' ? Math.max(added, time(media.lastSeasonChange)) : added;
  const ownDays = data.days[key];
  const days = ownDays ?? (type === 'movie' ? c.movieDays : c.tvDays);
  const out = { addedAt: addedAt || null, days, ownDays: ownDays ?? null, deleteAt: null };

  if (data.keep[key]) return { ...out, state: 'kept' };
  if (c.keepLiked && lovedByAnyone(data, key)) return { ...out, state: 'liked' };
  // Without a Radarr/Sonarr link Seerr answers "deleted" but leaves the file on disk.
  if (!versions(media).length) return { ...out, state: 'unmanaged' };
  if (!addedAt) return { ...out, state: 'undated' };
  if (!c.enabled) return { ...out, state: 'off' };
  // Turning a rule on or tightening it never deletes at once: the notice period comes first.
  const guard = Math.max(c.armedAt || 0, data.guard[key] || 0) + c.graceDays * DAY;
  const deleteAt = Math.max(addedAt + days * DAY, guard);
  if (media.downloadStatus?.length || media.downloadStatus4k?.length) {
    return { ...out, deleteAt, state: 'busy' };
  }
  return { ...out, deleteAt, state: deleteAt <= now ? 'due' : 'scheduled' };
}

export function versions(media) {
  const v = [];
  if (inLibrary(media.status) && media.externalServiceId != null) v.push(false);
  if (inLibrary(media.status4k) && media.externalServiceId4k != null) v.push(true);
  return v;
}

export const isStored = (m) => inLibrary(m.status) || inLibrary(m.status4k);

export class Cleaner {
  constructor(store, seerr) {
    this.store = store;
    this.seerr = seerr;
  }
  async run(now = Date.now()) {
    if (this.running || !this.store.data.settings.cleanup.enabled) return [];
    this.running = true;
    try {
      return await this.#run(now);
    } finally {
      this.running = false;
    }
  }
  async #run(now) {
    const data = this.store.data;
    const lib = await this.seerr.library({ fresh: true });
    const due = [...lib]
      .filter(([, m]) => isStored(m))
      .map(([key, m]) => ({ key, m, plan: planFor(key, m, data, now) }))
      .filter((x) => x.plan.state === 'due' && !(data.errors[x.key]?.at > now - DAY))
      .sort((a, b) => a.plan.deleteAt - b.plan.deleteAt);
    const done = [];
    for (const { key, m } of due) {
      const today = data.log.filter((l) => l.at > now - DAY).length;
      if (today >= data.settings.cleanup.maxPerDay) break;
      // The person may have pressed "Keep" while earlier deletions were running.
      if (planFor(key, m, data, now).state !== 'due') continue;
      const [type, id] = key.split(':');
      const meta = await this.seerr.title(type, Number(id)).catch(() => null);
      if (planFor(key, m, data, now).state !== 'due') continue;
      try {
        for (const is4k of versions(m)) {
          await this.seerr.call('DELETE', `/media/${m.id}/file`, { query: { is4k } });
        }
        delete data.errors[key];
        delete data.days[key];
        delete data.guard[key];
        data.log.unshift({ key, title: meta?.title || key, year: meta?.year || '', at: now });
        data.log.length = Math.min(data.log.length, 500);
        done.push(key);
        console.log(`Auto-delete: removed ${meta?.title || key}`);
      } catch (e) {
        data.errors[key] = { message: e.message, at: now };
        console.error(`Auto-delete: ${meta?.title || key} failed. ${e.message}`);
      }
      this.store.save();
    }
    this.seerr.forgetLibrary();
    return done;
  }
}
