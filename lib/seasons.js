// Sonarr, single episodes, and new episodes of shows you have or have watched.
import { inLibrary } from './seerr.js';
import { onlyDisliked } from './store.js';

const DAY = 86400000;
const AHEAD = 7 * DAY; // how early an episode is set up in Sonarr
const DELETED = 7;

async function getJson(url, headers, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: { Accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  // Deleting answers with an empty body.
  const text = await res.text();
  return text ? JSON.parse(text) : null;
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
      const own = { id: s.id, is4k: s.is4k, main: s === main, active: s.activeProfileId, setup: s };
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
  // The show as this server has it, or undefined.
  async find(server, { id, tvdbId }, media) {
    const list = await this.api(server, '/series');
    return list.find((s) => (media?.externalServiceId != null && s.id === media.externalServiceId && media.serviceId === server.id)
      || (tvdbId && s.tvdbId === tvdbId) || s.tmdbId === id);
  }
  episodes(server, seriesId) {
    return this.api(server, `/episode?seriesId=${seriesId}`);
  }
  async monitor(server, ids, monitored) {
    if (ids.length) await this.api(server, '/episode/monitor', { method: 'PUT', body: JSON.stringify({ episodeIds: ids, monitored }) });
  }
  async search(server, ids) {
    if (ids.length) await this.api(server, '/command', { method: 'POST', body: JSON.stringify({ name: 'EpisodeSearch', episodeIds: ids }) });
  }
  // Adds a show without downloading anything yet, set up the way Seerr would do it.
  async add(server, tvdbId, { profileId, anime = false } = {}) {
    if (!tvdbId) throw new Error('This show has no TVDB id, which Sonarr needs');
    const found = (await this.api(server, `/series/lookup?term=${encodeURIComponent(`tvdb:${tvdbId}`)}`))[0];
    if (!found) throw new Error("Sonarr doesn't know this show");
    const s = server.setup;
    const own = (name, animeName) => (anime && s[animeName]) || s[name];
    const series = await this.api(server, '/series', { method: 'POST', body: JSON.stringify({
      tvdbId,
      title: found.title,
      qualityProfileId: profileId || own('activeProfileId', 'activeAnimeProfileId'),
      languageProfileId: own('activeLanguageProfileId', 'activeAnimeLanguageProfileId'),
      rootFolderPath: own('activeDirectory', 'activeAnimeDirectory'),
      seriesType: anime ? s.animeSeriesType || 'anime' : s.seriesType || 'standard',
      tags: (anime ? s.animeTags : s.tags) || [],
      seasonFolder: !!s.enableSeasonFolders,
      monitored: true,
      monitorNewItems: 'none',
      seasons: (found.seasons || []).map((x) => ({ seasonNumber: x.seasonNumber, monitored: false })),
      // "skip" keeps Sonarr from resetting the episodes that are picked right after this.
      addOptions: { monitor: 'skip', searchForMissingEpisodes: false, searchForCutoffUnmetEpisodes: false },
    }) });
    // Sonarr fetches the episode list after it has answered.
    for (let i = 0; i < 40; i++) {
      if ((await this.episodes(server, series.id)).length) return series;
      await new Promise((r) => setTimeout(r, 750));
    }
    throw new Error('Sonarr added the show but has no episodes for it yet. Try again in a minute.');
  }
  // The lookup answer is not the full record, so read the series before changing it.
  async change(server, seriesId, fields) {
    const series = await this.api(server, `/series/${seriesId}`);
    if (Object.entries(fields).every(([k, v]) => series[k] === v)) return;
    await this.api(server, `/series/${seriesId}`, { method: 'PUT', body: JSON.stringify({ ...series, ...fields }) });
  }
}

// ---------- which shows ----------
const day = (ms) => new Date(ms).toISOString().slice(0, 10);

// Seerr knows an anime by this TMDB keyword.
const isAnime = (details) => (details.keywords || []).some((k) => k.id === 210024);
const airs = (e) => Date.parse(e.airDateUtc || '') || null;
const label = (e) => `S${String(e.seasonNumber).padStart(2, '0')}E${String(e.episodeNumber).padStart(2, '0')}`;

// Why a show is or isn't followed. Shared by the page and the background check.
export function followState(key, media, data) {
  const choice = data.seasonChoice[key];
  // 'picked': the show is only here because someone picked single episodes.
  if (choice === 'off' || choice === 'picked') return 'off';
  if (choice === 'on') return 'on';
  if (!data.settings.seasons.enabled) return 'disabled';
  if (onlyDisliked(data, key)) return 'disliked';
  if (media && (inLibrary(media.status) || inLibrary(media.status4k))) return 'library';
  if (!data.settings.seasons.includeWatched) return 'none';
  // A show that used to be in the library counts as watched too.
  if (data.watchedShows[key] || media?.status === DELETED) return 'watched';
  return 'none';
}
export const isFollowed = (state) => ['on', 'library', 'watched'].includes(state);

// ---------- single episodes ----------
export class EpisodePicker {
  constructor(store, seerr, sonarr, jellyfin) {
    Object.assign(this, { store, seerr, sonarr, jellyfin });
  }

  async #show(id) {
    const [details, lib] = await Promise.all([this.seerr.details('tv', id), this.seerr.library()]);
    const media = lib.get(`tv:${id}`);
    const tvdbId = details.externalIds?.tvdbId || media?.tvdbId;
    const server = await this.sonarr.server(media?.serviceId);
    return { details, media, tvdbId, server, series: await this.sonarr.find(server, { id, tvdbId }, media) };
  }

  async list(user, id, season) {
    const { server, series } = await this.#show(id);
    const inJellyfin = this.#inJellyfin(user, id, season);
    let episodes = [];
    if (series) {
      const [all, queue] = await Promise.all([this.sonarr.episodes(server, series.id), this.sonarr.api(server, '/queue?page=1&pageSize=1000')]);
      const queued = new Set(queue.records.map((r) => r.episodeId));
      episodes = all.filter((e) => e.seasonNumber === season).map((e) => ({
        number: e.episodeNumber,
        title: e.title,
        airDate: e.airDate || null,
        state: e.hasFile ? 'have' : queued.has(e.id) ? 'downloading' : e.monitored && series.monitored && !(airs(e) <= Date.now()) ? 'planned' : null,
      }));
    }
    if (!episodes.length) {
      const s = await this.seerr.cached(`/tv/${id}/season/${season}`, null, 10 * 60000);
      episodes = (s.episodes || []).map((e) => ({ number: e.episodeNumber, title: e.name, airDate: e.airDate || null, state: null }));
    }
    const have = await inJellyfin;
    for (const e of episodes) if (have.has(e.number)) e.state = 'have';
    return episodes.sort((a, b) => a.number - b.number);
  }

  // Covers files that Sonarr doesn't manage.
  async #inJellyfin(user, id, season) {
    try {
      const show = (await this.jellyfin.view(user)).get(`tv:${id}`);
      if (!show) return new Set();
      const r = await this.jellyfin.call('GET', `/Items?userId=${user.id}&parentId=${show.itemId}&recursive=true&includeItemTypes=Episode&enableImages=false`, { token: user.token });
      const have = r.Items.filter((i) => i.Type === 'Episode' && i.LocationType !== 'Virtual' && i.ParentIndexNumber === season);
      return new Set(have.flatMap((i) => Array.from({ length: Math.max(1, (i.IndexNumberEnd || i.IndexNumber) - i.IndexNumber + 1) }, (_, n) => i.IndexNumber + n)));
    } catch (e) {
      console.error(`Episodes in Jellyfin for tv:${id}: ${e.message}`);
      return new Set();
    }
  }

  // `picks` is a list of { season, episode }.
  async get(id, picks) {
    const { details, media, tvdbId, server, series: old } = await this.#show(id);
    const series = old || (await this.sonarr.add(server, tvdbId, { anime: isAnime(details) }));
    const all = await this.sonarr.episodes(server, series.id);
    const wanted = picks.map((p) => {
      const e = all.find((x) => x.seasonNumber === p.season && x.episodeNumber === p.episode);
      if (!e) throw new Error(`Sonarr doesn't list ${label({ seasonNumber: p.season, episodeNumber: p.episode })} of this show`);
      return e;
    }).filter((e) => !e.hasFile);
    if (old) await this.sonarr.change(server, series.id, { monitored: true });
    await this.sonarr.monitor(server, wanted.filter((e) => !e.monitored).map((e) => e.id), true);
    // Later ones are picked up by Sonarr when they come out.
    await this.sonarr.search(server, wanted.filter((e) => airs(e) && airs(e) <= Date.now()).map((e) => e.id));
    const { seasonChoice } = this.store.data;
    // Picking a few episodes of a new show is no reason to follow it.
    if (!old && !(media && (inLibrary(media.status) || inLibrary(media.status4k)))) seasonChoice[`tv:${id}`] ??= 'picked';
    this.store.save();
  }
}

// ---------- new episodes ----------
export class EpisodeWatcher {
  constructor(store, seerr, sonarr) {
    Object.assign(this, { store, seerr, sonarr });
    this.last = Promise.resolve();
  }

  // One at a time, so two checks can't add the same show twice.
  run(only = null, now = Date.now()) {
    const next = this.last.then(() => this.#run(only, now));
    this.last = next.catch(() => {});
    return next;
  }

  async #run(only, now) {
    const { store, seerr } = this;
    const data = store.data;
    const lib = await seerr.library({ fresh: true });
    const keys = only ? [only] : new Set([...lib.keys(), ...Object.keys(data.watchedShows), ...Object.keys(data.seasonChoice)].filter((k) => k.startsWith('tv:')));
    const seen = new Map(); // what a server answered, for the length of this run
    const once = (name, load) => seen.get(name) || seen.set(name, load()).get(name);
    for (const key of keys) {
      const media = lib.get(key);
      const state = () => followState(key, media, data);
      if (!isFollowed(state())) {
        // Followed again later, it starts from that day.
        if (state() !== 'none') delete data.following[key];
        continue;
      }
      try {
        await this.#check(key, media, state, now, once);
        delete data.seasonErrors[key];
      } catch (e) {
        data.seasonErrors[key] = { message: e.message, title: seerr.meta[key]?.title || key, at: now };
        console.error(`New episode check for ${seerr.meta[key]?.title || key}: ${e.message}`);
      }
    }
    if (!only) {
      for (const key of Object.keys(data.seasonErrors)) if (data.seasonErrors[key].at < now - 2 * DAY) delete data.seasonErrors[key];
      data.seasonCheckedAt = now;
    }
    store.save();
    seerr.forgetLibrary();
  }

  async #check(key, media, state, now, once) {
    const { store: { data }, seerr, sonarr } = this;
    const id = Number(key.split(':')[1]);
    // First sight: episodes already out don't count as new.
    const rec = (data.following[key] ??= { from: now, searched: [], logged: [] });
    const server = await sonarr.server(media?.serviceId);
    const list = await once(`series ${server.id}`, () => sonarr.api(server, '/series'));
    const same = (tvdbId) => list.find((s) => (media?.externalServiceId != null && media.serviceId === server.id && s.id === media.externalServiceId)
      || (tvdbId && s.tvdbId === tvdbId) || s.tmdbId === id);
    let series = same(media?.tvdbId);
    const { minResolution, profileId } = data.settings.seasons;
    const goodProfiles = async () => {
      const good = await once(`profiles ${server.id}`, () => sonarr.profiles(server, minResolution));
      if (!good.length) {
        throw new Error(`Sonarr has no quality profile that only accepts ${minResolution}p or better. Add one in Sonarr under Settings, Profiles.`);
      }
      return { good, best: good.find((p) => p.id === profileId) || good.find((p) => p.id === server.active) || good[0] };
    };

    if (!series) {
      const details = await seerr.details('tv', id);
      const tvdbId = details.externalIds?.tvdbId || media?.tvdbId;
      series = same(tvdbId);
      if (!series) {
        const soon = (x) => x?.seasonNumber > 0 && x.airDate && x.airDate.slice(0, 10) > day(rec.from) && x.airDate.slice(0, 10) <= day(now + AHEAD);
        // A show that is gone from the library comes back with its next season, not halfway through one.
        const wanted = state() === 'watched' ? (details.seasons || []).some(soon) : [details.lastEpisodeToAir, details.nextEpisodeToAir].some(soon);
        if (!wanted) return;
        const { best } = await goodProfiles();
        series = await sonarr.add(server, tvdbId, { profileId: best.id, anime: isAnime(details) });
      }
    }

    const fresh = (await sonarr.episodes(server, series.id)).filter((e) => e.seasonNumber > 0 && airs(e) > rec.from);
    const due = fresh.filter((e) => !e.hasFile && airs(e) <= now + AHEAD);
    if (due.length) {
      const { good, best } = await goodProfiles();
      // Someone may have turned it off in the meantime.
      if (!isFollowed(state())) return;
      const fits = good.some((p) => p.id === series.qualityProfileId);
      await sonarr.change(server, series.id, { monitored: true, ...(fits ? {} : { qualityProfileId: best.id }) });
      const added = due.filter((e) => !e.monitored);
      await sonarr.monitor(server, added.map((e) => e.id), true);
      // Sonarr picks up a monitored episode when it comes out. This is for the ones it can have missed.
      const late = due.filter((e) => airs(e) <= now && !rec.searched.includes(e.id) && (added.includes(e) || airs(e) < now - DAY));
      await sonarr.search(server, late.map((e) => e.id));
      rec.searched.push(...late.map((e) => e.id));
    }
    rec.searched = rec.searched.filter((x) => due.some((e) => e.id === x));
    const got = fresh.filter((e) => e.hasFile);
    const news = got.filter((e) => !rec.logged.includes(e.id));
    rec.logged = got.map((e) => e.id);
    if (news.length) {
      data.seasonLog.unshift({ key, title: series.title, episodes: news.map(label), at: now });
      data.seasonLog.length = Math.min(data.seasonLog.length, 200);
    }
  }

  // Opting out also has to stop what Sonarr would do by itself. Episodes that are already out stay as they are.
  async stop(id, media, now = Date.now()) {
    const { sonarr } = this;
    const server = await sonarr.server(media?.serviceId);
    const found = await sonarr.find(server, { id, tvdbId: media?.tvdbId }, media);
    if (!found) return;
    const [series, all] = await Promise.all([sonarr.api(server, `/series/${found.id}`), sonarr.episodes(server, found.id)]);
    const later = all.filter((e) => !(airs(e) <= now));
    const open = new Set(later.map((e) => e.seasonNumber));
    if (series.status !== 'ended') open.add(Math.max(...series.seasons.map((s) => s.seasonNumber)));
    // An episode announced later takes over its season's setting. Changing that also changes every episode in it.
    const closing = new Set(series.seasons.filter((s) => s.monitored && open.has(s.seasonNumber)).map((s) => s.seasonNumber));
    const seasons = series.seasons.map((s) => (closing.has(s.seasonNumber) ? { ...s, monitored: false } : s));
    const keep = all.filter((e) => closing.has(e.seasonNumber) && e.monitored && !later.includes(e)).map((e) => e.id);
    const stop = later.filter((e) => e.monitored).map((e) => e.id);
    if (closing.size || series.monitorNewItems !== 'none') {
      await sonarr.api(server, `/series/${series.id}`, { method: 'PUT', body: JSON.stringify({ ...series, monitorNewItems: 'none', seasons }) });
    }
    await sonarr.monitor(server, keep, true);
    await sonarr.monitor(server, stop, false);
  }
}
