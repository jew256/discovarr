import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Store, lovedByAnyone } from './lib/store.js';
import { Seerr, SeerrError, normalize } from './lib/seerr.js';
import { Cleaner, isStored, planFor } from './lib/cleanup.js';
import { recommend } from './lib/recommend.js';
import { Jellyfin } from './lib/jellyfin.js';
import { Lidarr, Music, isMusicId } from './lib/music.js';
import { FileDates } from './lib/added.js';
import { Copies, choices, tracks } from './lib/copies.js';
import { Remover } from './lib/remove.js';
import { Letterboxd, userName } from './lib/letterboxd.js';
import { answer, question, rankAgain, stopRankingAgain, undo, unplace, unranked } from './lib/rank.js';
import { Progress } from './lib/progress.js';
import { Arr, EpisodePicker, EpisodeWatcher, Sonarr, followState, isFollowed } from './lib/seasons.js';
import { SERVICES, Top10 } from './lib/top10.js';

const env = process.env;
const missing = ['SEERR_URL', 'SEERR_API_KEY'].filter((k) => !env[k]);
if (missing.length) {
  console.error(`Missing settings: ${missing.join(', ')}. Copy .env.example to .env and fill it in.`);
  process.exit(1);
}

const here = path.dirname(fileURLToPath(import.meta.url));
// Node gives up on an address after a quarter of a second, which is too short for servers far away.
net.setDefaultAutoSelectFamilyAttemptTimeout(3000);

const dir = env.DATA_DIR || path.join(here, 'data');
const imageBase = env.IMAGE_BASE || 'https://image.tmdb.org/t/p';
const store = new Store(dir);
const seerr = new Seerr({ url: env.SEERR_URL, apiKey: env.SEERR_API_KEY, dir });
const top10 = new Top10(seerr, dir, { netflixUrl: env.NETFLIX_URL, listBase: env.LIST_BASE });
const sonarr = new Sonarr(seerr, { url: env.SONARR_URL, apiKey: env.SONARR_API_KEY, seerrUrl: env.SEERR_URL });
const radarr = new Arr(seerr, 'Radarr', { url: env.RADARR_URL, apiKey: env.RADARR_API_KEY, seerrUrl: env.SEERR_URL });
const lidarr = new Lidarr({ url: env.LIDARR_URL, apiKey: env.LIDARR_API_KEY });
const progress = new Progress(seerr, { movie: radarr, tv: sonarr, album: lidarr });
const jellyfin = new Jellyfin(seerr, store, { url: env.JELLYFIN_URL, publicUrl: env.JELLYFIN_PUBLIC_URL, seerrUrl: env.SEERR_URL });
const dates = new FileDates(store, seerr, sonarr);
const cleaner = new Cleaner(store, seerr, dates, (key) => remover.settle(key));
const music = new Music({ lidarr, jellyfin, progress, catalogUrl: env.MUSICBRAINZ_URL, coverUrl: env.COVER_URL });
const remover = new Remover({ store, seerr, radarr, sonarr, jellyfin });
const watcher = new EpisodeWatcher(store, seerr, sonarr);
const picker = new EpisodePicker(store, seerr, sonarr, jellyfin);
const data = store.data;
const copies = new Copies(store, jellyfin, env.COPIES_DIR || path.join(dir, 'copies'));
const letterboxd = new Letterboxd(store, seerr, { base: env.LETTERBOXD_URL, changed: changeReview });

// Every change to a review goes through here, because ratings can protect a title from
// auto-delete. Losing that protection starts a new notice period.
function changeReview(key, change) {
  const loved = lovedByAnyone(data, key);
  change();
  if (loved && !lovedByAnyone(data, key)) data.guard[key] = Date.now();
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const bad = (m) => new HttpError(400, m);

// ---------- sign-in ----------
const WEEK = 7 * 86400000;
const sign = (text) => crypto.createHmac('sha256', data.secret).update(text).digest('hex');
const same = (a, b) => {
  const h = (s) => crypto.createHash('sha256').update(String(s)).digest();
  return crypto.timingSafeEqual(h(a), h(b));
};
function signedIn(req) {
  const token = /(?:^|;\s*)session=([^;]+)/.exec(req.headers.cookie || '')?.[1] || '';
  const [id, until, mac] = token.split('.');
  if (!mac || !(Number(until) > Date.now()) || !same(mac, sign(`${id}.${until}`))) return null;
  const user = Object.hasOwn(data.users, id) ? data.users[id] : null;
  return user?.token ? user : null;
}
const misses = new Map(); // user name -> times of recent wrong passwords

async function signIn(body) {
  const name = String(body.name || '').trim().slice(0, 200);
  if (!name) throw bad('Enter your Jellyfin user name');
  const slot = name.toLowerCase();
  const recent = (misses.get(slot) || []).filter((t) => t > Date.now() - 15 * 60000);
  if (recent.length >= 10) throw new HttpError(429, 'Too many wrong passwords. Try again in 15 minutes.');
  let account;
  try {
    account = await jellyfin.signIn(name, String(body.password || ''));
  } catch (e) {
    if (e.status !== 401) throw new HttpError(502, e.message);
    if (misses.size > 1000) misses.clear();
    misses.set(slot, [...recent, Date.now()]);
    throw new HttpError(401, 'Jellyfin did not accept that user name and password.');
  }
  misses.delete(slot);
  const user = (data.users[account.id] ??= { reviews: {}, order: [], placing: null, placed: null });
  Object.assign(user, account);
  adoptOldRatings(user);
  jellyfin.views.delete(user.id);
  store.save();
  return user;
}

// Before accounts there was one shared list of likes. It goes to the first admin.
function adoptOldRatings(user) {
  if (!data.ratings || !user.admin) return;
  for (const [key, r] of Object.entries(data.ratings)) {
    user.reviews[key] ??= { stars: r.value === 1 ? 4 : 1, text: '', at: r.at, item: r.item };
  }
  delete data.ratings;
}

// The Seerr account to act as, so approvals and limits set in Seerr still apply.
async function seerrUser(user) {
  if (!user.seerr || user.seerr.until < Date.now()) {
    let id = null;
    try {
      id = (await seerr.call('GET', `/user/jellyfin/${user.id}`)).id;
    } catch (e) {
      if (e.upstream !== 404 && e.upstream !== 400) throw e;
    }
    Object.defineProperty(user, 'seerr', { value: { id, until: Date.now() + 10 * 60000 }, configurable: true, enumerable: false });
  }
  if (user.seerr.id) return user.seerr.id;
  if (user.admin) return undefined; // the owner of the API key
  return Number(env.SEERR_USER_ID) || null;
}

// Single episodes go straight to Sonarr, because Seerr only knows whole seasons. Accounts whose
// show requests need approval in Seerr can't use that way around it.
const MAY_SKIP_APPROVAL = 2 | 16 | 128 | 512; // admin, manage requests, auto-approve, auto-approve shows
async function mayPickEpisodes(user) {
  const id = await seerrUser(user);
  if (id === null) return false;
  if (id === undefined) return true;
  return !!((await seerr.cached(`/user/${id}`, null, 5 * 60000)).permissions & MAY_SKIP_APPROVAL);
}

// Music doesn't pass through Seerr, so nobody could approve it there. It is for people whose movies
// and shows are both approved automatically.
async function mayGetMusic(user) {
  const id = await seerrUser(user);
  if (id === null) return false;
  if (id === undefined) return true;
  const { permissions } = await seerr.cached(`/user/${id}`, null, 5 * 60000);
  return !!(permissions & (2 | 16 | 128)) || (permissions & (256 | 512)) === (256 | 512);
}
const fromMusic = (work) => work.catch((e) => {
  throw e instanceof SeerrError ? e : new HttpError(502, e.message);
});
const musicId = (id) => {
  if (!isMusicId(id)) throw bad('Unknown music');
  return id;
};
async function getMusic(user, work) {
  if (!(await mayGetMusic(user))) throw new HttpError(403, "Your Seerr account can't download without approval, so you can't download music here.");
  await fromMusic(work());
  return {};
}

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

async function decorate(user, items, { hideDisliked = true } = {}) {
  const [lib, mine] = await Promise.all([seerr.library(), jellyfin.view(user)]);
  return items
    .filter((i) => !hideDisliked || !(user.reviews[i.key]?.stars <= 2))
    .map((i) => ({
      ...i,
      status: seerr.statusOf(lib.get(i.key)),
      stars: user.reviews[i.key]?.stars ?? null,
      watched: !!mine.get(i.key)?.watched,
      listed: !!user.list?.[i.key],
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

// The For you filters. Only what Seerr's lists tell about a title can be used here.
function keepFor(q) {
  const tests = [];
  if (q.type === 'movie' || q.type === 'tv') tests.push((i) => i.type === q.type);
  // Movies and shows use different ids for the same genre.
  if (q.genre) tests.push((i) => i.genres.includes(Number(q[`genre_${i.type}`])));
  if (Number(q.rating)) tests.push((i) => i.votes >= 50 && i.rating >= Number(q.rating));
  if (Number(q.from)) tests.push((i) => Number(i.year) >= Number(q.from));
  if (Number(q.to)) tests.push((i) => i.year && Number(i.year) <= Number(q.to));
  if (q.language) tests.push((i) => i.language === q.language);
  return tests.length ? (item) => tests.every((t) => t(item)) : null;
}

const plainRows = {
  trending: ['/discover/trending', undefined, 'Trending today'],
  'popular-movies': ['/discover/movies', 'movie', 'Popular movies'],
  'popular-tv': ['/discover/tv', 'tv', 'Popular shows'],
  upcoming: ['/discover/movies/upcoming', 'movie', 'Coming soon'],
};

function followInfo(key, media) {
  const state = followState(key, media, data);
  return { on: isFollowed(state), state, error: data.seasonErrors[key]?.message || null };
}

async function libraryEntry(user, key, media) {
  const [type, id] = key.split(':');
  const meta = seerr.meta[key] || { key, type, id: Number(id), title: null, genres: [] };
  return {
    ...meta,
    status: seerr.statusOf(media),
    stars: user.reviews[key]?.stars ?? null,
    plan: planFor(key, media, data),
    follow: type === 'tv' ? followInfo(key, media) : null,
    error: data.errors[key]?.message || null,
  };
}

async function availability(type, id, media, jellyfinId) {
  const status = seerr.statusOf(media);
  if (status === 'partial') return 'Partly available in Jellyfin';
  if (status === 'available' || jellyfinId) return 'Available in Jellyfin';
  if (media?.status === 7) return 'Deleted';
  if (media) {
    // Seerr only tells how a request went in the title's own, uncached details.
    const requests = await seerr.call('GET', `/${type}/${id}`).then((d) => d.mediaInfo?.requests || [], () => []);
    const last = requests.sort((a, b) => b.id - a.id)[0];
    const outcome = { 1: 'Waiting for approval', 3: 'Declined', 4: 'Download failed' }[last?.status];
    if (outcome) return outcome;
  }
  return 'Not yet available in Jellyfin';
}

// Changes that could expose a title restart its notice period.
const expose = (key) => (data.guard[key] = Date.now());

// ---------- routes ----------
const routes = {
  'GET /api/config': async ({ user }) => ({
    user: { name: user.name, admin: user.admin, letterboxd: linkView(user) },
    jellyfin: { url: (await jellyfin.server()).open, serverId: user.serverId },
    imageBase,
    music: music.on,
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

  'GET /api/row': async ({ q, user }) => {
    if (q.id === 'recommended') {
      const items = await recommend(seerr, { reviews: user.reviews, order: user.order, watched: await jellyfin.view(user), library: await seerr.library() }, { keep: keepFor(q) });
      return { items: await decorate(user, items) };
    }
    if (q.id?.startsWith('top10:')) {
      const [, service, type] = q.id.split(':');
      if (!Object.hasOwn(SERVICES, service) || (type !== 'tv' && type !== 'movie')) throw bad('Unknown row');
      const row = await top10.get(service, type, data.settings.region);
      // A chart keeps disliked titles, or its numbers would have holes.
      return { ...row, items: await decorate(user, row.items, { hideDisliked: false }) };
    }
    if (!Object.hasOwn(plainRows, q.id || '')) throw bad('Unknown row');
    const [route, type] = plainRows[q.id];
    const { items } = await seerr.list(route, { page: 1 }, type);
    return { items: await decorate(user, items) };
  },

  'GET /api/discover': async ({ q, user }) => {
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
    return { items: await decorate(user, items), more: pages.some((p) => p.totalPages > page) };
  },

  'GET /api/search': async ({ q, user }) => {
    if (!q.q?.trim()) return { items: [], more: false };
    const page = Math.max(1, Number(q.page) || 1);
    const r = await seerr.list('/search', { query: q.q.trim().slice(0, 200), page });
    return { items: await decorate(user, r.items, { hideDisliked: false }), more: r.totalPages > page };
  },

  'GET /api/title': async ({ q, user }) => {
    const { type, id, key } = refOf(q.type, q.id);
    const [d, lib] = await Promise.all([seerr.details(type, id), seerr.library()]);
    const [item] = await decorate(user, [normalize(d, type)], { hideDisliked: false });
    const similar = await seerr
      .list(`/${type}/${id}/recommendations`, { page: 1 }, type)
      .then((r) => decorate(user, r.items.slice(0, 12)))
      .catch(() => []);
    const media = lib.get(key);
    const seasonStatus = Object.fromEntries((media?.seasons || []).map((s) => [s.seasonNumber, seerr.statusOf(s)]));
    const trailer = (d.relatedVideos || []).find((v) => v.type === 'Trailer' && v.site === 'YouTube');
    const jellyfinId = (await jellyfin.view(user)).get(key)?.itemId || null;
    return {
      ...item,
      availability: await availability(type, id, media, jellyfinId),
      review: user.reviews[key]?.text || '',
      reviewedAt: user.reviews[key]?.at || null,
      rank: user.order.indexOf(key) + 1 || null,
      jellyfinId,
      copy: !!jellyfinId && copies.usable && user.mayCopy !== false,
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
      pickEpisodes: type === 'tv' && (await mayPickEpisodes(user).catch(() => false)),
      follow: type === 'tv' ? followInfo(key, media) : null,
      library: media && isStored(media) ? await libraryEntry(user, key, media) : null,
      similar,
    };
  },

  'POST /api/review': async ({ body, user }) => {
    const { type, id, key } = refOf(body.type, body.id);
    if (body.stars === null) {
      const old = user.reviews[key];
      // Remembered, so the next sync doesn't bring it straight back.
      if (old?.from && user.letterboxd) (user.letterboxd.removed ??= {})[key] = old.guid;
      changeReview(key, () => delete user.reviews[key]);
      unplace(user, key);
    } else {
      const { stars } = body;
      if (typeof stars !== 'number' || stars < 0 || stars > 5 || stars * 2 % 1) throw bad('Stars must be from 0 to 5, in steps of a half');
      const text = String(body.text ?? '').trim();
      if (text.length > 5000) throw bad('Keep the review under 5,000 characters');
      const item = await seerr.title(type, id);
      changeReview(key, () => (user.reviews[key] = { stars, text, at: user.reviews[key]?.at || Date.now(), item }));
    }
    store.save();
    return { stars: body.stars, review: user.reviews[key]?.text || '', reviewedAt: user.reviews[key]?.at || null };
  },

  'GET /api/reviews': async ({ user }) => {
    // Back on this page without finishing: the title stays where it was.
    stopRankingAgain(user);
    const place = new Map(user.order.map((key, i) => [key, i + 1]));
    const list = Object.entries(user.reviews);
    const items = await decorate(user, list.map(([, r]) => r.item), { hideDisliked: false });
    const mine = await jellyfin.view(user);
    const recent = [...mine].filter(([k, w]) => w.watched && !user.reviews[k]).sort((a, b) => b[1].at - a[1].at).slice(0, 12);
    const refs = recent.map(([k]) => ({ key: k, type: k.split(':')[0], id: Number(k.split(':')[1]) }));
    await seerr.titles(refs);
    return {
      items: items.map((i, n) => ({ ...i, review: list[n][1].text, at: list[n][1].at, from: list[n][1].from || null, rank: place.get(i.key) || null })),
      unranked: unranked(user).length,
      suggestions: await decorate(user, refs.map((x) => seerr.meta[x.key]).filter(Boolean)),
    };
  },

  'GET /api/list': async ({ user }) => {
    const saved = Object.values(user.list || {}).sort((a, b) => b.at - a.at);
    return { items: await decorate(user, saved.map((x) => x.item), { hideDisliked: false }) };
  },
  'POST /api/list': async ({ body, user }) => {
    const { type, id, key } = refOf(body.type, body.id);
    if (typeof body.on !== 'boolean') throw bad('on must be true or false');
    if (body.on) {
      const item = await seerr.title(type, id);
      (user.list ??= {})[key] ??= { at: Date.now(), item };
    } else if (user.list) delete user.list[key];
    store.save();
    return { listed: body.on };
  },

  'POST /api/letterboxd': async ({ user, body }) => {
    const name = userName(body.name);
    if (!name) throw bad('Enter your Letterboxd user name or a link to your profile');
    const before = user.letterboxd;
    const link = (user.letterboxd = before?.name === name ? before : { name });
    try {
      return { ...(await letterboxd.sync(user)), link: linkView(user) };
    } catch (e) {
      // A name that doesn't work is not kept, so nothing gets lost by a typo.
      if (link !== before) {
        if (before) user.letterboxd = before;
        else delete user.letterboxd;
        store.save();
      }
      throw new HttpError(502, e.message);
    }
  },
  'POST /api/letterboxd/unlink': async ({ user }) => {
    delete user.letterboxd;
    // The reviews stay, and now belong to this page.
    for (const r of Object.values(user.reviews)) delete r.from;
    store.save();
    return { link: null };
  },

  'GET /api/rank': async ({ user }) => rankView(user),
  'POST /api/rank': async ({ user, body }) => {
    if (typeof body.better !== 'boolean') throw bad('Pick one of the two');
    answer(user, String(body.key), String(body.against), body.better);
    return rankView(user);
  },
  'POST /api/rank/undo': async ({ user }) => {
    undo(user);
    return rankView(user);
  },
  'POST /api/rank/again': async ({ user, body }) => {
    const { key } = refOf(body.type, body.id);
    rankAgain(user, key);
    store.save();
    return {};
  },

  'POST /api/request': async ({ body, user }) => {
    const { type, id } = refOf(body.type, body.id);
    const payload = { mediaType: type, mediaId: id, is4k: false };
    if (type === 'tv') {
      const s = body.seasons ?? 'all';
      if (s !== 'all' && !(Array.isArray(s) && s.length && s.every((n) => Number.isInteger(n) && n >= 0))) {
        throw bad('Pick at least one season');
      }
      payload.seasons = s;
    }
    const userId = await seerrUser(user);
    if (userId === null) throw new HttpError(403, "Your Jellyfin account isn't in Seerr yet. Ask the admin to import it under Users in Seerr.");
    await seerr.call('POST', '/request', { body: payload, userId });
    if (data.seasonChoice[`${type}:${id}`] === 'picked') delete data.seasonChoice[`${type}:${id}`];
    seerr.forgetLibrary();
    const lib = await seerr.library().catch(() => null);
    return { status: seerr.statusOf(lib?.get(`${type}:${id}`)) || 'requested' };
  },

  'GET /api/season': async ({ q, user }) => {
    const { id } = refOf('tv', q.id);
    const season = int(Number(q.season), 1, 10000, 'Season');
    try {
      return { episodes: await picker.list(user, id, season) };
    } catch (e) {
      throw e instanceof SeerrError ? e : new HttpError(502, e.message);
    }
  },

  'POST /api/episodes': async ({ body, user }) => {
    const { id, key } = refOf('tv', body.id);
    const { episodes } = body;
    const whole = (n, min) => Number.isInteger(n) && n >= min;
    if (!Array.isArray(episodes) || !episodes.length || episodes.length > 300 || !episodes.every((e) => whole(e?.season, 1) && whole(e.episode, 0))) {
      throw bad('Pick at least one episode');
    }
    if (!(await mayPickEpisodes(user))) throw new HttpError(403, 'Your downloads need approval in Seerr, which only works for whole seasons.');
    if ((await seerr.library()).get(key)?.status === 6) throw new HttpError(403, 'This show is blocklisted in Seerr.');
    const seerrId = await seerrUser(user);
    if (seerrId && (await seerr.call('GET', `/user/${seerrId}/quota`)).tv?.restricted) throw new HttpError(403, 'You reached your limit for shows in Seerr.');
    try {
      await picker.get(id, episodes);
    } catch (e) {
      throw e instanceof SeerrError ? e : new HttpError(502, e.message);
    }
    return {};
  },

  'GET /api/music': async () => {
    const [artists, now] = await Promise.all([fromMusic(music.home()), progress.get()]);
    return { artists, downloading: Object.keys(now.items).filter((k) => k.startsWith('album:')).map((k) => ({ kind: 'album', id: k.slice(6), key: k, title: now.items[k].title, artist: now.items[k].artist, picture: true, status: 'downloading' })) };
  },
  'GET /api/music/search': async ({ q }) => {
    const term = (q.q || '').trim().slice(0, 200);
    return term ? fromMusic(music.search(term)) : { artists: [], albums: [] };
  },
  'GET /api/music/artist': async ({ q, user }) => ({ ...(await fromMusic(music.artist(user, musicId(q.id)))), may: await mayGetMusic(user).catch(() => false) }),
  'GET /api/music/album': async ({ q, user }) => ({ ...(await fromMusic(music.album(user, musicId(q.id)))), may: await mayGetMusic(user).catch(() => false) }),
  'POST /api/music/artist': async ({ body, user }) => getMusic(user, () => music.getArtist(musicId(body.id))),
  'POST /api/music/album': async ({ body, user }) => getMusic(user, () => music.getAlbum(musicId(body.id))),

  'GET /api/copies': async ({ user }) => ({ items: copies.mine(user) }),

  // What a copy can be made of: the episodes of a show, or the sizes and tracks of one file.
  'GET /api/copies/options': async ({ q, user }) => {
    const { type, key } = refOf(q.type, q.id);
    const own = await ownItem(user, key);
    if (type === 'tv' && !q.item) return { episodes: await copies.episodes(user, own) };
    const item = await fileOf(user, type, own, q.item);
    const source = item.MediaSources?.[0];
    if (!source) throw new HttpError(404, 'Jellyfin has no file for this.');
    return { original: source.Size || null, choices: choices(source).map(({ id, name, size }) => ({ id, name, size })), ...tracks(source) };
  },
  'POST /api/copies': async ({ body, user }) => {
    const { type, key } = refOf(body.type, body.id);
    if (!copies.usable) throw new HttpError(501, 'ffmpeg is not installed on this server.');
    const item = await fileOf(user, type, await ownItem(user, key), body.item);
    const two = (n) => String(n ?? 0).padStart(2, '0');
    const title = type === 'movie'
      ? `${item.Name}${item.ProductionYear ? ` (${item.ProductionYear})` : ''}`
      : `${item.SeriesName} S${two(item.ParentIndexNumber)}E${two(item.IndexNumber)}`;
    try {
      await copies.add(user, item, { key, title, quality: body.quality, audio: body.audio, subtitle: body.subtitle });
    } catch (e) {
      throw bad(e.message);
    }
    return { items: copies.mine(user) };
  },
  'POST /api/copies/remove': async ({ body, user }) => {
    copies.remove(user, String(body.id));
    return { items: copies.mine(user) };
  },

  // Ends this account's sign-in on every device that uses this page.
  'POST /api/logout': async ({ user }) => {
    await jellyfin.signOut(user);
    user.token = null;
    store.save();
    return { ok: true };
  },

  'GET /api/progress': () => progress.get(),

  // What is downloading right now, whoever asked for it.
  'GET /api/downloading': async () => {
    const now = await progress.get();
    const refs = Object.keys(now.items).filter((key) => !key.startsWith('album:')).map((key) => ({ key, type: key.split(':')[0], id: Number(key.split(':')[1]) }));
    await seerr.titles(refs);
    const items = refs.map((x) => seerr.meta[x.key] || { ...x, title: 'Unknown title', genres: [] });
    return { items: items.sort((a, b) => a.title.localeCompare(b.title)), progress: now.items, errors: now.errors };
  },

  'GET /api/library': async ({ q, user }) => {
    // The first time takes longest. The page doesn't wait for all of it.
    await Promise.race([dates.refresh().catch((e) => console.error(e.message)), new Promise((r) => setTimeout(r, 3000))]);
    const lib = await seerr.library();
    const stored = [...lib].filter(([, m]) => isStored(m));
    const limit = 60;
    const offset = Math.max(0, Number(q.offset) || 0);
    const needle = (q.q || '').trim().toLowerCase();
    let entries = await Promise.all(stored.map(([k, m]) => libraryEntry(user, k, m)));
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
    entries.sort(by[q.sort] || by.newest);
    const page = entries.slice(offset, offset + limit);
    if (page.some((e) => !e.title)) {
      await seerr.titles(page.filter((e) => !e.title));
      page.forEach((e) => Object.assign(e, seerr.meta[e.key]));
    }
    return { items: page, total: entries.length, unnamed, log: data.log.slice(0, 20) };
  },

  'POST /api/expiry': async ({ body, user }) => {
    const { key } = refOf(body.type, body.id);
    if (typeof body.never !== 'boolean') throw bad('never must be true or false');
    if (body.never) data.keep[key] = true;
    else {
      const days = body.days === null ? null : int(body.days, 1, 3650, 'Days');
      delete data.keep[key];
      if (days === null) delete data.days[key];
      else data.days[key] = days;
      expose(key);
    }
    store.save();
    return entryFor(user, key);
  },

  'POST /api/delete': async ({ body, user }) => {
    const { type, id, key } = refOf(body.type, body.id);
    try {
      await remover.remove(user, type, id);
    } catch (e) {
      throw new HttpError(502, `Not deleted. ${e.message}`);
    }
    console.log(`${user.name} deleted ${seerr.meta[key]?.title || key}`);
    return {};
  },

  'POST /api/follow': async ({ body }) => {
    const { type, id, key } = refOf(body.type, body.id);
    if (type !== 'tv' || typeof body.on !== 'boolean') throw bad('Only shows have new episodes');
    const media = (await seerr.library()).get(key);
    data.seasonChoice[key] = body.on ? 'on' : 'off';
    // It starts from now, so episodes that came out while it was off aren't fetched.
    delete data.following[key];
    delete data.seasonErrors[key];
    store.save();
    if (body.on) watcher.run(key).catch((e) => console.error(e.message));
    let warning = null;
    if (!body.on) {
      await watcher.stop(id, media).catch((e) => {
        warning = `Turned off here, but Sonarr may still download new episodes by itself. ${e.message}`;
      });
    }
    return { ...followInfo(key, media), warning };
  },

  'GET /api/seasons': async () => {
    const out = {
      log: data.seasonLog.slice(0, 20),
      errors: Object.values(data.seasonErrors),
      checkedAt: data.seasonCheckedAt || null,
      profiles: [],
      sonarrError: null,
    };
    try {
      const server = await sonarr.server();
      out.profiles = await sonarr.profiles(server, 1080);
    } catch (e) {
      out.sonarrError = e.message;
    }
    return out;
  },

  // What a set of rules would do, before anything is saved.
  'POST /api/cleanup/preview': async ({ body }) => {
    await dates.refresh().catch(() => {});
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
      if (typeof s?.enabled !== 'boolean' || typeof s.includeWatched !== 'boolean') throw bad('Incomplete new episode settings');
      if (![1080, 2160].includes(s.minResolution)) throw bad('Quality must be 1080 or 2160');
      if (s.profileId !== null) int(s.profileId, 1, 1e6, 'Profile');
      // Turning it back on starts from today instead of catching up.
      if (s.enabled && !data.settings.seasons.enabled) data.following = {};
      next.seasons = { enabled: s.enabled, includeWatched: s.includeWatched, minResolution: s.minResolution, profileId: s.profileId };
    }
    const restarted = next.seasons.enabled && !data.settings.seasons.enabled;
    data.settings = next;
    store.save();
    if (restarted) watcher.run().catch((e) => console.error(e.message));
    return data.settings;
  },
};

// The movie or show in Jellyfin that this account can see, if it may take copies.
async function ownItem(user, key) {
  const own = (await jellyfin.view(user)).get(key);
  if (!own) throw new HttpError(404, 'This is not in your Jellyfin library.');
  if (user.mayCopy === false) throw new HttpError(403, "Your Jellyfin account isn't allowed to download.");
  return own.itemId;
}
async function fileOf(user, type, own, wanted) {
  const item = await copies.item(user, type === 'movie' ? own : String(wanted)).catch((e) => {
    throw new HttpError(502, e.message);
  });
  const plain = (id) => String(id).replace(/-/g, '').toLowerCase();
  if (type === 'tv' && plain(item.SeriesId) !== plain(own)) throw bad('Unknown episode');
  return item;
}

// Sends a finished copy. Browsers ask for parts of it to pick up a download that broke off.
function sendCopy(req, res, user, id) {
  const c = copies.list.find((x) => x.id === id && x.userId === user.id && x.state === 'ready');
  if (!c) throw new HttpError(404, 'This copy is gone. Make it again from the details.');
  const { size } = fs.statSync(copies.file(c));
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  let from = 0;
  let to = size - 1;
  const part = !!m && !!(m[1] || m[2]) && (!req.headers['if-range'] || req.headers['if-range'] === `"${c.id}"`);
  if (part) {
    from = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    if (m[1] && m[2]) to = Math.min(to, Number(m[2]));
    if (from > to) {
      res.writeHead(416, { ...security, 'Content-Range': `bytes */${size}` });
      return res.end();
    }
  }
  const plain = c.name.normalize('NFKD').replace(/[^\x20-\x7e]|["\\%]/g, '') || 'copy';
  const encoded = encodeURIComponent(c.name).replace(/['()*]/g, (x) => `%${x.charCodeAt(0).toString(16).toUpperCase()}`);
  res.writeHead(part ? 206 : 200, {
    ...security,
    'Content-Type': 'video/mp4',
    'Content-Length': to - from + 1,
    'Accept-Ranges': 'bytes',
    ETag: `"${c.id}"`,
    'Cache-Control': 'private, no-cache',
    'Content-Disposition': `attachment; filename="${plain}.mp4"; filename*=UTF-8''${encoded}.mp4`,
    ...(part ? { 'Content-Range': `bytes ${from}-${to}/${size}` } : {}),
  });
  if (req.method === 'HEAD') return res.end();
  // Someone closing the page halfway is not an error.
  pipeline(fs.createReadStream(copies.file(c), { start: from, end: to }), res, () => {});
}

const linkView = ({ letterboxd: l }) => (l ? { name: l.name, at: l.at || null, error: l.error || null, unrated: l.unrated || 0 } : null);

function rankView(user) {
  const q = question(user);
  store.save();
  const show = (key) => ({ ...user.reviews[key].item, stars: user.reviews[key].stars, review: user.reviews[key].text });
  const ranked = user.order.length;
  return q ? { ...q, ranked, item: show(q.key), other: show(q.against) } : { done: true, ranked, canUndo: !!user.placed };
}

async function entryFor(user, key) {
  const media = (await seerr.library()).get(key);
  return media ? libraryEntry(user, key, media) : { key };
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

// Pictures of music come from other sites. Passing them on keeps people's browsers from asking there.
async function sendCover(res, q) {
  const address = music.on && music.cover(q.get('type'), musicId(q.get('id')));
  const missing = new HttpError(404, 'No picture');
  if (!address) throw missing;
  const got = await fetch(address, { signal: AbortSignal.timeout(20000) }).catch(() => null);
  const type = got?.headers.get('content-type')?.split(';')[0];
  if (!got?.ok || !['image/jpeg', 'image/png', 'image/webp'].includes(type)) {
    got?.body?.cancel().catch(() => {});
    throw missing;
  }
  const body = Buffer.from(await got.arrayBuffer().catch(() => { throw missing; }));
  res.writeHead(200, { ...security, 'Content-Type': type, 'Content-Length': body.length, 'Cache-Control': 'private, max-age=2592000' });
  res.end(body);
}

// ---------- http ----------
const files = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/icon.png': ['icon.png', 'image/png'],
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

// These affect everyone's files, so they are for Jellyfin admins.
const adminOnly = new Set(['POST /api/expiry', 'POST /api/delete', 'POST /api/follow', 'POST /api/settings', 'POST /api/cleanup/preview', 'GET /api/seasons']);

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
      const user = await signIn(await readBody(req));
      const pass = `${user.id}.${Date.now() + 8 * WEEK}`;
      return send(200, { ok: true }, {
        'Set-Cookie': `session=${pass}.${sign(pass)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${(8 * WEEK) / 1000}`,
      });
    }
    const file = url.pathname === '/api/copies/file' && ['GET', 'HEAD'].includes(req.method);
    if (!file && id !== 'GET /api/music/cover' && !Object.hasOwn(routes, id)) throw new HttpError(404, 'Not found');
    const user = signedIn(req);
    if (!user) throw new HttpError(401, 'Sign in first');
    if (id === 'GET /api/music/cover') return await sendCover(res, url.searchParams);
    if (file) return sendCopy(req, res, user, url.searchParams.get('id'));
    if (adminOnly.has(id) && !user.admin) throw new HttpError(403, 'Only a Jellyfin admin can change this.');
    const q = Object.fromEntries(url.searchParams);
    send(200, await routes[id]({ q, user, body: req.method === 'POST' ? await readBody(req) : null }));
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

// Hourly: bring in Letterboxd reviews, apply the deletion rules, and learn the names of new library titles.
async function background() {
  try {
    // Before the deletion rules, because a new rating can protect a title.
    for (const user of Object.values(data.users)) {
      if (user.letterboxd) await letterboxd.sync(user).catch((e) => console.error(`Letterboxd for ${user.name}: ${e.message}`));
    }
    // Learns what people have watched, before the new episode check uses it.
    await Promise.all(Object.values(data.users).filter((u) => u.token).map((u) => jellyfin.view(u)));
    await dates.refresh().catch((e) => console.error(e.message));
    await cleaner.run();
    await remover.sweep().catch((e) => console.error(`Deleted titles may still be listed. ${e.message}`));
    if (Date.now() - data.seasonCheckedAt > 6 * 3600000 || !Object.keys(data.following).length || env.CHECK_MINUTES) await watcher.run();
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
