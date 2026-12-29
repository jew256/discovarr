// Requests new seasons as they premiere, for shows you have or have watched.
import { inLibrary } from './seerr.js';

const DAY = 86400000;
const DELETED = 7;
const plain = (s) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '');

async function getJson(url, headers, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: { Accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// ---------- Sonarr ----------
// Lowest resolution a quality profile would accept. Groups hold their qualities in `items`.
export function lowestResolution(profile) {
  const allowed = [];
  for (const entry of profile.items || []) {
    if (!entry.allowed) continue;
    const members = entry.items?.length ? entry.items : [entry];
    for (const m of members) allowed.push(m.quality?.resolution || 0);
  }
  return allowed.length ? Math.min(...allowed) : 0;
}

// Radarr and Sonarr share the same API basics.
export class Arr {
  constructor(seerr, name, { url, apiKey, seerrUrl } = {}) {
    Object.assign(this, { seerr, name, url, apiKey, seerrUrl });
  }
  // Seerr already knows how to reach each server, so reuse that unless overridden.
  async servers() {
    const all = await this.seerr.cached(`/settings/${this.name.toLowerCase()}`, null, 10 * 60000);
    const main = all.find((x) => x.isDefault && !x.is4k) || all.find((x) => !x.is4k) || all[0];
    return all.map((s) => {
      const own = { id: s.id, is4k: s.is4k, main: s === main, active: s.activeProfileId };
      if (this.url && s === main) return { ...own, base: this.url.replace(/\/+$/, ''), key: this.apiKey || s.apiKey };
      // "localhost" in Seerr's settings means the machine Seerr is on.
      const local = /^(localhost|127\.0\.0\.1|::1)$/.test(s.hostname);
      const host = local ? new URL(this.seerrUrl).hostname : s.hostname;
      return { ...own, base: `${s.useSsl ? 'https' : 'http'}://${host}:${s.port}${(s.baseUrl || '').replace(/\/+$/, '')}`, key: s.apiKey };
    });
  }
  async server(id) {
    const all = await this.servers();
    const s = all.find((x) => x.id === id) || all.find((x) => x.main);
    if (!s) throw new Error(`Seerr has no ${this.name} server set up`);
    return s;
  }
  async api(server, route, options) {
    try {
      return await getJson(`${server.base}/api/v3${route}`, { 'X-Api-Key': server.key, 'Content-Type': 'application/json' }, options);
    } catch (e) {
      throw new Error(`Can't use ${this.name} at ${server.base}: ${e.cause?.code || e.message}`);
    }
  }
}

export class Sonarr extends Arr {
  constructor(seerr, options) {
    super(seerr, 'Sonarr', options);
  }
  // Profiles that never accept anything below `min`, least demanding first.
  async profiles(server, min) {
    const all = await this.api(server, '/qualityprofile');
    return all
      .map((p) => ({ id: p.id, name: p.name, lowest: lowestResolution(p) }))
      .filter((p) => p.lowest >= min)
      .sort((a, b) => a.lowest - b.lowest);
  }
  async find(server, tvdbId) {
    return (await this.api(server, `/series/lookup?term=${encodeURIComponent(`tvdb:${tvdbId}`)}`))[0] || null;
  }
  // The lookup answer is not the full record, so read the series before changing it.
  async change(server, seriesId, fields) {
    const series = await this.api(server, `/series/${seriesId}`);
    if (Object.entries(fields).every(([k, v]) => series[k] === v)) return;
    await this.api(server, `/series/${seriesId}`, { method: 'PUT', body: JSON.stringify({ ...series, ...fields }) });
  }
}

// ---------- Plex watch history ----------
export class PlexHistory {
  constructor(seerr, { url, token }) {
    this.seerr = seerr;
    this.url = url?.replace(/\/+$/, '');
    this.token = token;
  }
  get ready() {
    return !!(this.url && this.token);
  }
  // Shows the server owner watched at least three episodes of.
  async shows() {
    const seen = new Map();
    const size = 500;
    for (let start = 0; ; start += size) {
      const page = await getJson(
        `${this.url}/status/sessions/history/all?sort=${encodeURIComponent('viewedAt:desc')}&accountID=1`,
        { 'X-Plex-Token': this.token, 'X-Plex-Container-Start': String(start), 'X-Plex-Container-Size': String(size) }
      );
      const rows = page.MediaContainer?.Metadata || [];
      for (const r of rows) {
        if (r.type !== 'episode' || !r.grandparentTitle) continue;
        const e = seen.get(r.grandparentTitle) || new Set();
        e.add(`${r.parentIndex}x${r.index}`);
        seen.set(r.grandparentTitle, e);
      }
      if (rows.length < size) break;
    }
    return [...seen].filter(([, eps]) => eps.size >= 3).map(([title]) => title);
  }
  // History holds only a title. Two shows with the same name means no guess.
  async match(title) {
    const { items } = await this.seerr.list('/search', { query: title, page: 1 });
    const exact = items.filter((i) => i.type === 'tv' && plain(i.title) === plain(title));
    return exact.length === 1 ? exact[0].id : null;
  }
}

// ---------- the rule ----------
const day = (ms) => new Date(ms).toISOString().slice(0, 10);

export function airedSeasons(details, now = Date.now()) {
  return (details.seasons || [])
    .filter((s) => s.seasonNumber > 0 && s.episodeCount > 0 && s.airDate && s.airDate.slice(0, 10) <= day(now))
    .map((s) => s.seasonNumber)
    .sort((a, b) => a - b);
}

// Why a show is or isn't followed. Shared by the page and the background check.
export function followState(key, media, data, { watched = false, plex = false } = {}) {
  const choice = data.seasonChoice[key];
  if (choice === 'off') return 'off';
  if (choice === 'on') return 'on';
  if (!data.settings.seasons.enabled) return 'disabled';
  if (data.ratings[key]?.value === -1) return 'disliked';
  if (media && (inLibrary(media.status) || inLibrary(media.status4k))) return 'library';
  if (!data.settings.seasons.includeWatched) return 'none';
  if (watched) return 'watched';
  // Without Plex history, a show you used to have is the best sign that you watched it.
  if (!plex && media?.status === DELETED) return 'watched';
  return 'none';
}
export const isFollowed = (state) => ['on', 'library', 'watched'].includes(state);

export class SeasonWatcher {
  constructor(store, seerr, sonarr, plex) {
    Object.assign(this, { store, seerr, sonarr, plex });
  }

  async watched() {
    const data = this.store.data;
    if (!this.plex.ready || !data.settings.seasons.includeWatched) return new Set();
    try {
      for (const title of await this.plex.shows()) {
        if (data.plexMatches[title] !== undefined) continue;
        data.plexMatches[title] = await this.plex.match(title);
      }
      this.plexError = null;
    } catch (e) {
      this.plexError = `Can't read your Plex watch history: ${e.cause?.code || e.message}`;
      console.error(this.plexError);
    }
    return new Set(Object.values(data.plexMatches).filter(Boolean).map((id) => `tv:${id}`));
  }

  async run(now = Date.now()) {
    if (this.running) return;
    this.running = true;
    try {
      await this.#run(now);
    } finally {
      this.running = false;
    }
  }

  async #run(now) {
    const { store, seerr } = this;
    const data = store.data;
    const lib = await seerr.library({ fresh: true });
    const watched = await this.watched();
    const keys = new Set([...lib.keys(), ...watched, ...Object.keys(data.seasonChoice)].filter((k) => k.startsWith('tv:')));
    for (const key of keys) {
      const media = lib.get(key);
      const state = () => followState(key, media, data, { watched: watched.has(key), plex: this.plex.ready });
      if (!isFollowed(state())) continue;
      const id = Number(key.split(':')[1]);
      try {
        const details = await seerr.call('GET', `/tv/${id}`);
        const aired = airedSeasons(details, now);
        const top = aired.at(-1) || 0;
        // First sight: seasons already out don't count as new.
        if (data.shows[key] === undefined) {
          data.shows[key] = top;
          continue;
        }
        const handled = new Set((media?.seasons || []).filter((s) => [2, 3, 4, 5].includes(s.status)).map((s) => s.seasonNumber));
        const fresh = aired.filter((n) => n > data.shows[key] && !handled.has(n));
        if (fresh.length) {
          if (!isFollowed(state())) continue;
          await this.#fetch(id, details, fresh, media);
          data.seasonLog.unshift({ key, title: details.name, seasons: fresh, at: now });
          data.seasonLog.length = Math.min(data.seasonLog.length, 200);
          console.log(`New season: requested ${details.name} season ${fresh.join(', ')}`);
        }
        data.shows[key] = Math.max(data.shows[key], top);
        delete data.seasonErrors[key];
        if (fresh.length) store.save();
      } catch (e) {
        data.seasonErrors[key] = { message: e.message, title: seerr.meta[key]?.title || key, at: now };
        console.error(`New season check for ${seerr.meta[key]?.title || key}: ${e.message}`);
      }
    }
    for (const key of Object.keys(data.seasonErrors)) if (data.seasonErrors[key].at < now - 2 * DAY) delete data.seasonErrors[key];
    data.seasonCheckedAt = now;
    store.save();
    seerr.forgetLibrary();
  }

  async #fetch(id, details, seasons, media) {
    const { minResolution, profileId } = this.store.data.settings.seasons;
    const tvdbId = details.externalIds?.tvdbId || media?.tvdbId;
    if (!tvdbId) throw new Error('this show has no TVDB id, which Sonarr needs');
    const server = await this.sonarr.server(media?.serviceId);
    const good = await this.sonarr.profiles(server, minResolution);
    const profile = good.find((p) => p.id === profileId) || good.find((p) => p.id === server.active) || good[0];
    if (!profile) {
      throw new Error(`Sonarr has no quality profile that only accepts ${minResolution}p or better. Add one in Sonarr under Settings, Profiles.`);
    }
    const series = await this.sonarr.find(server, tvdbId);
    const listed = new Set((series?.seasons || []).map((s) => s.seasonNumber));
    const waiting = seasons.filter((n) => !listed.has(n));
    if (waiting.length) throw new Error(`Sonarr doesn't list season ${waiting.join(', ')} yet, will try again`);
    // Seerr leaves an existing show's profile alone, so a lower one has to be raised here.
    if (series.id && !good.some((p) => p.id === series.qualityProfileId)) {
      await this.sonarr.change(server, series.id, { qualityProfileId: profile.id });
    }
    await this.seerr.call('POST', '/request', {
      body: { mediaType: 'tv', mediaId: id, tvdbId, seasons, is4k: false, serverId: server.id, profileId: profile.id },
    });
  }

  // Sonarr can add new seasons by itself. Opting out has to switch that off too.
  async stopInSonarr(id, media) {
    if (!media || media.externalServiceId == null) return;
    const server = await this.sonarr.server(media.serviceId);
    await this.sonarr.change(server, media.externalServiceId, { monitorNewItems: 'none' });
  }
}
