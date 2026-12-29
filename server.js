import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Store } from './lib/store.js';
import { Seerr, SeerrError, normalize } from './lib/seerr.js';
import { Cleaner, isStored, planFor } from './lib/cleanup.js';
import { recommend } from './lib/recommend.js';
import { Progress } from './lib/progress.js';
import { Arr, PlexHistory, SeasonWatcher, Sonarr, airedSeasons, followState, isFollowed } from './lib/seasons.js';
import { SERVICES, Top10 } from './lib/top10.js';

const env = process.env;
const missing = ['SEERR_URL', 'SEERR_API_KEY', 'APP_PASSWORD'].filter((k) => !env[k]);
if (missing.length) {
  console.error(`Missing settings: ${missing.join(', ')}. Copy .env.example to .env and fill it in.`);
  process.exit(1);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = env.DATA_DIR || path.join(here, 'data');
const imageBase = env.IMAGE_BASE || 'https://image.tmdb.org/t/p';
const store = new Store(dir);
const seerr = new Seerr({ url: env.SEERR_URL, apiKey: env.SEERR_API_KEY, userId: env.SEERR_USER_ID, dir });
const top10 = new Top10(seerr, dir, { netflixUrl: env.NETFLIX_URL, listBase: env.LIST_BASE });
const cleaner = new Cleaner(store, seerr);
const sonarr = new Sonarr(seerr, { url: env.SONARR_URL, apiKey: env.SONARR_API_KEY, seerrUrl: env.SEERR_URL });
const radarr = new Arr(seerr, 'Radarr', { url: env.RADARR_URL, apiKey: env.RADARR_API_KEY, seerrUrl: env.SEERR_URL });
const progress = new Progress(seerr, { movie: radarr, tv: sonarr });
const plex = new PlexHistory(seerr, { url: env.PLEX_URL, token: env.PLEX_TOKEN });
const watcher = new SeasonWatcher(store, seerr, sonarr, plex);
const data = store.data;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const bad = (m) => new HttpError(400, m);

// ---------- sign-in ----------
const WEEK = 7 * 86400000;
const sign = (text) =>
  crypto.createHmac('sha256', data.secret + env.APP_PASSWORD).update(text).digest('hex');
const same = (a, b) => {
  const h = (s) => crypto.createHash('sha256').update(String(s)).digest();
  return crypto.timingSafeEqual(h(a), h(b));
};
const signedIn = (req) => {
  const token = /(?:^|;\s*)session=([^;]+)/.exec(req.headers.cookie || '')?.[1] || '';
  const [until, mac] = token.split('.');
  return !!mac && Number(until) > Date.now() && same(mac, sign(until));
};
let misses = [];

// ---------- helpers ----------
const refOf = (type, id) => {
  const n = Number(id);
  if ((type !== 'movie' && type !== 'tv') || !Number.isInteger(n) || n < 1) throw bad('Unknown title');
  return { type, id: n, key: `${type}:${n}` };
};
const int = (v, min, max, name) => {
  if (!Number.isInteger(v) || v < min || v > max) throw bad(`${name} must be a whole number from ${min} to ${max}`);
  return v;
};

async function decorate(items, { hideDisliked = true } = {}) {
  const lib = await seerr.library();
  return items
    .filter((i) => !hideDisliked || data.ratings[i.key]?.value !== -1)
    .map((i) => ({
      ...i,
      status: seerr.statusOf(lib.get(i.key)),
      vote: data.ratings[i.key]?.value || 0,
    }));
}

const today = () => new Date().toISOString().slice(0, 10);

function discoverQuery(type, q) {
  const movie = type === 'movie';
  const from = movie ? 'primaryReleaseDateGte' : 'firstAirDateGte';
  const to = movie ? 'primaryReleaseDateLte' : 'firstAirDateLte';
  const sort = {
    popular: 'popularity.desc',
    rating: 'vote_average.desc',
    newest: movie ? 'primary_release_date.desc' : 'first_air_date.desc',
  }[q.sort || 'popular'];
  if (!sort) throw bad('Unknown sort');
  const num = (v) => (v && /^\d+(\.\d+)?$/.test(v) ? v : undefined);
  const year = (v) => (v && /^\d{4}$/.test(v) ? v : undefined);
  const votes = q.sort === 'rating' ? 200 : num(q.rating) ? 50 : q.sort === 'newest' ? 5 : undefined;
  const last = year(q.to) ? `${q.to}-12-31` : undefined;
  return {
    page: num(q.page) || 1,
    sortBy: sort,
    genre: num(q[`genre_${type}`]),
    language: /^[a-z]{2}$/.test(q.language || '') ? q.language : undefined,
    [from]: year(q.from) && `${q.from}-01-01`,
    [to]: q.sort === 'newest' && (!last || last > today()) ? today() : last,
    withRuntimeGte: num(q.runtime) ? 1 : undefined,
    withRuntimeLte: num(q.runtime),
    voteAverageGte: num(q.rating),
    voteCountGte: votes,
    watchProviders: num(q[`service_${type}`]),
    watchRegion: num(q[`service_${type}`]) && data.settings.region,
  };
}

const plainRows = {
  trending: ['/discover/trending', undefined, 'Trending today'],
  'popular-movies': ['/discover/movies', 'movie', 'Popular movies'],
  'popular-tv': ['/discover/tv', 'tv', 'Popular shows'],
  upcoming: ['/discover/movies/upcoming', 'movie', 'Coming soon'],
};

function followInfo(key, media) {
  const watched = Object.values(data.plexMatches).includes(Number(key.split(':')[1]));
  const state = followState(key, media, data, { watched, plex: plex.ready });
  return { on: isFollowed(state), state, error: data.seasonErrors[key]?.message || null };
}

async function libraryEntry(key, media) {
  const [type, id] = key.split(':');
  const meta = seerr.meta[key] || { key, type, id: Number(id), title: null, genres: [] };
  return {
    ...meta,
    status: seerr.statusOf(media),
    vote: data.ratings[key]?.value || 0,
    plexUrl: media.mediaUrl || null,
    plan: planFor(key, media, data),
    follow: type === 'tv' ? followInfo(key, media) : null,
    error: data.errors[key]?.message || null,
  };
}

// Changes that could expose a title restart its notice period.
const expose = (key) => (data.guard[key] = Date.now());

// ---------- routes ----------
const routes = {
  'GET /api/config': async () => ({
    imageBase,
    settings: data.settings,
    services: Object.entries(SERVICES).map(([id, s]) => ({ id, name: s.name })),
  }),

  'GET /api/filters': async () => {
    const watchRegion = data.settings.region;
    const [gm, gt, pm, pt] = await Promise.all([
      seerr.cached('/genres/movie', null, 86400000),
      seerr.cached('/genres/tv', null, 86400000),
      seerr.cached('/watchproviders/movies', { watchRegion }, 86400000),
      seerr.cached('/watchproviders/tv', { watchRegion }, 86400000),
    ]);
    // Movies and shows use different ids for the same name, so carry both.
    const merge = (movie, tv) => {
      const all = new Map();
      for (const [type, list] of [['movie', movie], ['tv', tv]]) {
        for (const e of list) all.set(e.name, { ...all.get(e.name), name: e.name, [type]: e.id });
      }
      return [...all.values()];
    };
    const first = (list) => [...list].sort((a, b) => a.displayPriority - b.displayPriority).slice(0, 30);
    return {
      genres: merge(gm, gt).sort((a, b) => a.name.localeCompare(b.name)),
      services: merge(first(pm), first(pt)),
    };
  },

  'GET /api/row': async ({ q }) => {
    if (q.id === 'recommended') {
      const items = await recommend(seerr, data.ratings, await seerr.library());
      return { items: await decorate(items) };
    }
    if (q.id?.startsWith('top10:')) {
      const [, service, type] = q.id.split(':');
      if (!Object.hasOwn(SERVICES, service) || (type !== 'tv' && type !== 'movie')) throw bad('Unknown row');
      const row = await top10.get(service, type, data.settings.region);
      // A chart keeps disliked titles, or its numbers would have holes.
      return { ...row, items: await decorate(row.items, { hideDisliked: false }) };
    }
    if (!Object.hasOwn(plainRows, q.id || '')) throw bad('Unknown row');
    const [route, type] = plainRows[q.id];
    const { items } = await seerr.list(route, { page: 1 }, type);
    return { items: await decorate(items) };
  },

  'GET /api/discover': async ({ q }) => {
    const types = q.type === 'movie' || q.type === 'tv' ? [q.type] : ['movie', 'tv'];
    // A genre or service that only one type has rules the other type out.
    const usable = types.filter((t) => (!q.genre || q[`genre_${t}`]) && (!q.service || q[`service_${t}`]));
    const pages = await Promise.all(
      usable.map((t) => seerr.list(`/discover/${t === 'movie' ? 'movies' : 'tv'}`, discoverQuery(t, q), t))
    );
    const items = [];
    for (let i = 0; pages.some((p) => i < p.items.length); i++) {
      for (const p of pages) if (p.items[i]) items.push(p.items[i]);
    }
    const page = Number(q.page) || 1;
    return { items: await decorate(items), more: pages.some((p) => p.totalPages > page) };
  },

  'GET /api/search': async ({ q }) => {
    if (!q.q?.trim()) return { items: [], more: false };
    const page = Math.max(1, Number(q.page) || 1);
    const r = await seerr.list('/search', { query: q.q.trim().slice(0, 200), page });
    return { items: await decorate(r.items, { hideDisliked: false }), more: r.totalPages > page };
  },

  'GET /api/title': async ({ q }) => {
    const { type, id, key } = refOf(q.type, q.id);
    const [d, lib] = await Promise.all([seerr.details(type, id), seerr.library()]);
    const [item] = await decorate([normalize(d, type)], { hideDisliked: false });
    const similar = await seerr
      .list(`/${type}/${id}/recommendations`, { page: 1 }, type)
      .then((r) => decorate(r.items.slice(0, 12)))
      .catch(() => []);
    const media = lib.get(key);
    const seasonStatus = Object.fromEntries((media?.seasons || []).map((s) => [s.seasonNumber, seerr.statusOf(s)]));
    const trailer = (d.relatedVideos || []).find((v) => v.type === 'Trailer' && v.site === 'YouTube');
    return {
      ...item,
      tagline: d.tagline || '',
      genreNames: (d.genres || []).map((g) => g.name),
      runtime: d.runtime || d.episodeRunTime?.[0] || null,
      cast: (d.credits?.cast || []).slice(0, 6).map((c) => c.name),
      trailer: trailer?.key ? `https://www.youtube.com/watch?v=${encodeURIComponent(trailer.key)}` : null,
      seasons: (d.seasons || [])
        .filter((s) => s.seasonNumber > 0)
        .map((s) => ({
          number: s.seasonNumber,
          name: s.name,
          episodes: s.episodeCount,
          status: seasonStatus[s.seasonNumber] || null,
        })),
      follow: type === 'tv' ? followInfo(key, media) : null,
      library: media && isStored(media) ? await libraryEntry(key, media) : null,
      similar,
    };
  },

  'POST /api/rate': async ({ body }) => {
    const { type, id, key } = refOf(body.type, body.id);
    if (![1, 0, -1].includes(body.value)) throw bad('Rating must be 1, 0 or -1');
    if (body.value) {
      const item = await seerr.title(type, id);
      data.ratings[key] = { value: body.value, at: Date.now(), item };
    } else {
      delete data.ratings[key];
    }
    if (body.value !== 1) expose(key);
    store.save();
    return { vote: body.value };
  },

  'GET /api/ratings': async () => {
    const all = Object.values(data.ratings).sort((a, b) => b.at - a.at);
    return { items: await decorate(all.map((r) => r.item), { hideDisliked: false }) };
  },

  'POST /api/request': async ({ body }) => {
    const { type, id } = refOf(body.type, body.id);
    const payload = { mediaType: type, mediaId: id, is4k: false };
    if (type === 'tv') {
      const s = body.seasons ?? 'all';
      if (s !== 'all' && !(Array.isArray(s) && s.length && s.every((n) => Number.isInteger(n) && n >= 0))) {
        throw bad('Pick at least one season');
      }
      payload.seasons = s;
    }
    await seerr.call('POST', '/request', { body: payload, asUser: true });
    seerr.forgetLibrary();
    const lib = await seerr.library().catch(() => null);
    return { status: seerr.statusOf(lib?.get(`${type}:${id}`)) || 'requested' };
  },

  'GET /api/progress': () => progress.get(),

  'GET /api/requests': async () => {
    const r = await seerr.call('GET', '/request', { query: { take: 40, skip: 0, sort: 'added', filter: 'all' } });
    const list = r.results.filter((x) => x.media);
    await seerr.titles(list.map((x) => ({ type: x.type, id: x.media.tmdbId })));
    const lib = await seerr.library();
    const decision = { 1: 'Waiting for approval', 3: 'Declined', 4: 'Failed' };
    return {
      items: list.map((x) => {
        const key = `${x.type}:${x.media.tmdbId}`;
        const media = lib.get(key) || x.media;
        const status = seerr.statusOf(media);
        const label =
          decision[x.status] ||
          { available: 'In your library', partial: 'Partly in your library', downloading: 'Approved, not in your library yet' }[status] ||
          (media.status === 7 ? 'Deleted since' : 'Approved');
        return {
          ...(seerr.meta[key] || { key, type: x.type, id: x.media.tmdbId, title: 'Unknown title' }),
          status,
          label,
          by: x.requestedBy?.displayName || '',
          at: x.createdAt,
        };
      }),
    };
  },

  'GET /api/library': async ({ q }) => {
    const lib = await seerr.library();
    const stored = [...lib].filter(([, m]) => isStored(m));
    const limit = 60;
    const offset = Math.max(0, Number(q.offset) || 0);
    const needle = (q.q || '').trim().toLowerCase();
    let entries = await Promise.all(stored.map(([k, m]) => libraryEntry(k, m)));
    const unnamed = entries.filter((e) => !e.title).length;
    if (q.type === 'movie' || q.type === 'tv') entries = entries.filter((e) => e.type === q.type);
    if (needle) entries = entries.filter((e) => e.title?.toLowerCase().includes(needle));
    if (q.show === 'kept') entries = entries.filter((e) => ['kept', 'liked'].includes(e.plan.state));
    if (q.show === 'soon') entries = entries.filter((e) => e.plan.deleteAt && e.plan.deleteAt < Date.now() + 30 * 86400000);
    const by = {
      deletion: (a, b) => (a.plan.deleteAt ?? Infinity) - (b.plan.deleteAt ?? Infinity) || (a.plan.addedAt || 0) - (b.plan.addedAt || 0),
      oldest: (a, b) => (a.plan.addedAt || 0) - (b.plan.addedAt || 0),
      newest: (a, b) => (b.plan.addedAt || 0) - (a.plan.addedAt || 0),
      title: (a, b) => (a.title || '~').localeCompare(b.title || '~'),
    };
    // Infinity - Infinity is NaN, which `||` skips to the next rule.
    entries.sort(by[q.sort] || by.deletion);
    const page = entries.slice(offset, offset + limit);
    if (page.some((e) => !e.title)) {
      await seerr.titles(page.filter((e) => !e.title));
      page.forEach((e) => Object.assign(e, seerr.meta[e.key]));
    }
    return { items: page, total: entries.length, unnamed, log: data.log.slice(0, 20) };
  },

  'POST /api/keep': async ({ body }) => {
    const { key } = refOf(body.type, body.id);
    if (typeof body.keep !== 'boolean') throw bad('keep must be true or false');
    if (body.keep) data.keep[key] = true;
    else {
      delete data.keep[key];
      expose(key);
    }
    store.save();
    return entryFor(key);
  },

  'POST /api/days': async ({ body }) => {
    const { key } = refOf(body.type, body.id);
    if (body.days === null) delete data.days[key];
    else data.days[key] = int(body.days, 1, 3650, 'Days');
    expose(key);
    store.save();
    return entryFor(key);
  },

  'POST /api/follow': async ({ body }) => {
    const { type, id, key } = refOf(body.type, body.id);
    if (type !== 'tv' || typeof body.on !== 'boolean') throw bad('Only shows have new seasons');
    const media = (await seerr.library()).get(key);
    data.seasonChoice[key] = body.on ? 'on' : 'off';
    // Start from today, so seasons that came out while it was off aren't fetched.
    if (body.on) data.shows[key] = airedSeasons(await seerr.details(type, id)).at(-1) || 0;
    else delete data.seasonErrors[key];
    store.save();
    let warning = null;
    if (!body.on) {
      await watcher.stopInSonarr(id, media).catch((e) => {
        warning = `Turned off here, but Sonarr may still add new seasons by itself. ${e.message}`;
      });
    }
    return { ...followInfo(key, media), warning };
  },

  'GET /api/seasons': async () => {
    const out = {
      log: data.seasonLog.slice(0, 20),
      errors: Object.values(data.seasonErrors),
      checkedAt: data.seasonCheckedAt || null,
      plex: plex.ready,
      plexError: watcher.plexError || null,
      following: Object.keys(data.shows).length,
      profiles: [],
      sonarrError: null,
    };
    try {
      const server = await sonarr.server();
      out.profiles = await sonarr.profiles(server, 1080);
      const all = await sonarr.api(server, '/series');
      out.selfAdding = all.filter((s) => s.monitored && s.monitorNewItems === 'all').length;
    } catch (e) {
      out.sonarrError = e.message;
    }
    return out;
  },

  // What a set of rules would do, before anything is saved.
  'POST /api/cleanup/preview': async ({ body }) => {
    const cleanup = { ...readCleanup(body), enabled: true, armedAt: Date.now() };
    const trial = { ...data, settings: { ...data.settings, cleanup } };
    const lib = await seerr.library({ fresh: true });
    const plans = [...lib].filter(([, m]) => isStored(m)).map(([k, m]) => ({ k, p: planFor(k, m, trial) }));
    const soon = Date.now() + (cleanup.graceDays + 1) * 86400000;
    const first = plans
      .filter((x) => x.p.deleteAt && x.p.deleteAt <= soon)
      .sort((a, b) => a.p.addedAt - b.p.addedAt);
    const sample = first.slice(0, 5).map((x) => ({ type: x.k.split(':')[0], id: Number(x.k.split(':')[1]), key: x.k }));
    await seerr.titles(sample);
    return {
      total: plans.length,
      first: first.length,
      safe: plans.filter((x) => ['kept', 'liked'].includes(x.p.state)).length,
      unmanaged: plans.filter((x) => x.p.state === 'unmanaged').length,
      sample: sample.map((s) => seerr.meta[s.key]?.title).filter(Boolean),
    };
  },

  'POST /api/settings': async ({ body }) => {
    const next = structuredClone(data.settings);
    if (body.region !== undefined) {
      if (!/^[A-Z]{2}$/.test(body.region)) throw bad('Region must be a two-letter country code, such as US');
      next.region = body.region;
    }
    if (body.services !== undefined) {
      if (!Array.isArray(body.services) || !body.services.every((s) => Object.hasOwn(SERVICES, s))) throw bad('Unknown service');
      next.services = [...new Set(body.services)];
    }
    if (body.cleanup !== undefined) {
      const c = readCleanup(body.cleanup);
      const old = data.settings.cleanup;
      const changed = ['enabled', 'movieDays', 'tvDays', 'keepLiked', 'graceDays'].some((k) => c[k] !== old[k]);
      next.cleanup = { ...c, armedAt: changed ? Date.now() : old.armedAt };
    }
    if (body.seasons !== undefined) {
      const s = body.seasons;
      if (typeof s?.enabled !== 'boolean' || typeof s.includeWatched !== 'boolean') throw bad('Incomplete new season settings');
      if (![1080, 2160].includes(s.minResolution)) throw bad('Quality must be 1080 or 2160');
      if (s.profileId !== null) int(s.profileId, 1, 1e6, 'Profile');
      // Turning it back on starts from today instead of catching up.
      if (s.enabled && !data.settings.seasons.enabled) data.shows = {};
      next.seasons = { enabled: s.enabled, includeWatched: s.includeWatched, minResolution: s.minResolution, profileId: s.profileId };
    }
    const restarted = next.seasons.enabled && !data.settings.seasons.enabled;
    data.settings = next;
    store.save();
    if (restarted) watcher.run().catch((e) => console.error(e.message));
    return data.settings;
  },
};

async function entryFor(key) {
  const media = (await seerr.library()).get(key);
  return media ? libraryEntry(key, media) : { key };
}

function readCleanup(c) {
  if (typeof c?.enabled !== 'boolean' || typeof c.keepLiked !== 'boolean') throw bad('Incomplete deletion settings');
  return {
    enabled: c.enabled,
    movieDays: int(c.movieDays, 1, 3650, 'Days for movies'),
    tvDays: int(c.tvDays, 1, 3650, 'Days for shows'),
    keepLiked: c.keepLiked,
    graceDays: int(c.graceDays, 1, 90, 'Notice period'),
    maxPerDay: int(c.maxPerDay, 1, 500, 'Daily limit'),
  };
}

// ---------- http ----------
const files = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};
const imageOrigin = new URL(imageBase).origin;
const security = {
  'Content-Security-Policy': `default-src 'self'; img-src 'self' data: ${imageOrigin}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

async function readBody(req) {
  if (!/^application\/json/.test(req.headers['content-type'] || '')) throw new HttpError(415, 'Send JSON');
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 20000) throw new HttpError(413, 'Too large');
  }
  try {
    const v = JSON.parse(text);
    if (v && typeof v === 'object') return v;
  } catch {
    // handled below
  }
  throw bad('Send a JSON object');
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const send = (status, value, headers = {}) => {
    res.writeHead(status, { ...security, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
    res.end(JSON.stringify(value));
  };
  try {
    if (req.method === 'GET' && Object.hasOwn(files, url.pathname)) {
      const [name, type] = files[url.pathname];
      res.writeHead(200, { ...security, 'Content-Type': type, 'Cache-Control': 'no-cache' });
      return res.end(fs.readFileSync(path.join(here, 'public', name)));
    }
    if (url.pathname === '/health') return send(200, { ok: true });
    const id = `${req.method} ${url.pathname}`;
    if (id === 'POST /api/login') {
      const body = await readBody(req);
      misses = misses.filter((t) => t > Date.now() - 15 * 60000);
      if (misses.length >= 20) throw new HttpError(429, 'Too many wrong passwords. Try again in 15 minutes.');
      if (!same(body.password || '', env.APP_PASSWORD)) {
        misses.push(Date.now());
        throw new HttpError(401, 'That password is not right.');
      }
      const until = String(Date.now() + 8 * WEEK);
      return send(200, { ok: true }, {
        'Set-Cookie': `session=${until}.${sign(until)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${(8 * WEEK) / 1000}`,
      });
    }
    if (!Object.hasOwn(routes, id)) throw new HttpError(404, 'Not found');
    if (!signedIn(req)) throw new HttpError(401, 'Sign in first');
    const q = Object.fromEntries(url.searchParams);
    send(200, await routes[id]({ q, body: req.method === 'POST' ? await readBody(req) : null }));
  } catch (e) {
    const known = e instanceof HttpError || e instanceof SeerrError;
    if (!known) console.error(e);
    if (res.headersSent) return res.end();
    send(known ? e.status : 500, { error: known ? e.message : 'Something went wrong. The server log has the details.' });
  }
}

const port = Number(env.PORT || 5056);
http.createServer(handle).listen(port, env.HOST || '0.0.0.0', () => {
  console.log(`Discover is running on port ${port}`);
  background();
});

// Hourly: apply the deletion rules, and learn the names of new library titles.
async function background() {
  try {
    await cleaner.run();
    if (Date.now() - data.seasonCheckedAt > 6 * 3600000 || env.CHECK_MINUTES) await watcher.run();
    const lib = await seerr.library();
    const unknown = [...lib].filter(([k, m]) => isStored(m) && !seerr.meta[k]).map(([k]) => {
      const [type, id] = k.split(':');
      return { type, id: Number(id) };
    });
    await seerr.titles(unknown, 3);
  } catch (e) {
    console.error(`Background check failed, will retry in an hour. ${e.message}`);
  }
}
setInterval(background, Number(env.CHECK_MINUTES || 60) * 60000);
