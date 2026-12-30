import fs from 'node:fs';
import path from 'node:path';
import { writeAtomic } from './store.js';

const STATUS = { 2: 'requested', 3: 'downloading', 4: 'partial', 5: 'available', 6: 'blocklisted' };
export const inLibrary = (s) => s === 4 || s === 5;

export class SeerrError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export function normalize(r, type = r.mediaType) {
  const date = r.releaseDate || r.firstAirDate || '';
  return {
    key: `${type}:${r.id}`,
    type,
    id: r.id,
    title: r.title || r.name || 'Untitled',
    year: date.slice(0, 4),
    language: r.originalLanguage || null,
    poster: r.posterPath || null,
    overview: r.overview || '',
    rating: r.voteAverage || 0,
    votes: r.voteCount || 0,
    popularity: r.popularity || 0,
    genres: r.genreIds || (r.genres || []).map((g) => g.id),
  };
}

export class Seerr {
  constructor({ url, apiKey, dir }) {
    this.base = `${url.replace(/\/+$/, '')}/api/v1`;
    this.apiKey = apiKey;
    this.cache = new Map();
    this.metaFile = path.join(dir, 'titles.json');
    this.meta = {};
    try {
      this.meta = JSON.parse(fs.readFileSync(this.metaFile, 'utf8'));
    } catch {
      // Only a cache: it is rebuilt from Seerr.
    }
  }

  async call(method, route, { query, body, userId } = {}) {
    // Seerr rejects "+" for a space, so encode each value rather than use URLSearchParams.
    const qs = Object.entries(query || {})
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join('&');
    const headers = { 'X-Api-Key': this.apiKey, Accept: 'application/json' };
    if (body) headers['Content-Type'] = 'application/json';
    if (userId) headers['X-API-User'] = String(userId);
    let res;
    try {
      res = await fetch(`${this.base}${route}${qs ? `?${qs}` : ''}`, {
        method,
        headers,
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      });
    } catch (e) {
      throw new SeerrError(`Can't reach Seerr at ${this.base}: ${e.cause?.code || e.message}`, 502);
    }
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      if (res.ok) throw new SeerrError('Seerr sent an answer that is not JSON. Check SEERR_URL.', 502);
    }
    if (!res.ok) {
      const why = json?.message || json?.error || res.statusText;
      const hint = res.status === 401 || res.status === 403 ? ' Check SEERR_API_KEY.' : '';
      const error = new SeerrError(`Seerr said: ${why}.${hint}`, res.status === 409 ? 409 : 502);
      error.upstream = res.status;
      throw error;
    }
    return json;
  }

  async cached(route, query, ttlMs) {
    const id = route + JSON.stringify(query || {});
    const hit = this.cache.get(id);
    if (hit && hit.until > Date.now()) return hit.value;
    const value = this.call('GET', route, { query });
    this.cache.set(id, { value, until: Date.now() + ttlMs });
    value.catch(() => this.cache.delete(id));
    if (this.cache.size > 600) this.cache.delete(this.cache.keys().next().value);
    return value;
  }

  // Every title Seerr tracks, keyed like "movie:123".
  async library({ fresh = false } = {}) {
    if (!fresh && this.lib && this.libUntil > Date.now()) return this.lib;
    const load = (async () => {
      const map = new Map();
      const take = 100;
      for (let skip = 0; ; skip += take) {
        const page = await this.call('GET', '/media', { query: { take, skip, filter: 'all' } });
        for (const m of page.results) map.set(`${m.mediaType}:${m.tmdbId}`, m);
        if (page.results.length < take) break;
      }
      return map;
    })();
    this.lib = load;
    this.libUntil = Date.now() + 60000;
    load.catch(() => {
      if (this.lib === load) this.lib = null;
    });
    return load;
  }
  forgetLibrary() {
    this.lib = null;
  }

  async list(route, query, type) {
    const data = await this.cached(route, query, 30 * 60000);
    return {
      page: data.page,
      totalPages: data.totalPages,
      items: data.results
        .filter((r) => type || r.mediaType === 'movie' || r.mediaType === 'tv')
        .map((r) => normalize(r, type || r.mediaType)),
    };
  }

  details(type, id) {
    return this.cached(`/${type}/${id}`, null, 10 * 60000);
  }

  // Title and poster for a library entry, kept on disk because they rarely change.
  async title(type, id) {
    const key = `${type}:${id}`;
    if (!this.meta[key]) {
      this.meta[key] = normalize(await this.call('GET', `/${type}/${id}`), type);
      this.metaDirty = true;
    }
    return this.meta[key];
  }
  async titles(refs, parallel = 6) {
    const queue = [...refs];
    await Promise.all(
      Array.from({ length: parallel }, async () => {
        for (let r; (r = queue.shift()); ) {
          await this.title(r.type, r.id).catch(() => null);
        }
      })
    );
    if (this.metaDirty) {
      this.metaDirty = false;
      writeAtomic(this.metaFile, JSON.stringify(this.meta));
    }
  }

  statusOf(media) {
    return (media && STATUS[media.status]) || null;
  }
}
