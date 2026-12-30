import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Readable } from 'node:stream';
import { writeAtomic } from './store.js';

const NETFLIX = 'https://www.netflix.com/tudum/top10/data/all-weeks-countries.tsv';
const MDB = 'https://mdblist.com/lists/';

// Lists that follow the US charts. Many similar ones are worldwide, so compare before switching.
// Hulu and Peacock only exist in the US.
// `match` finds the service in Seerr's own provider list, for the fallback row.
export const SERVICES = {
  netflix: { name: 'Netflix', tv: 'snoak/top-10-netflix-shows-in-the-us', movie: 'snoak/top-10-netflix-movies-in-the-us', match: /^netflix$/i },
  hulu: { name: 'Hulu', tv: 'diimaan/hulu-top-10-tv-shows', movie: 'diimaan/hulu-top-10-movies', match: /^hulu$/i },
  disney: { name: 'Disney+', tv: 'snoak/top-10-disney-shows-in-the-us', movie: 'snoak/top-10-disney-movies-in-the-us', match: /^disney (plus|\+)$/i },
  prime: { name: 'Prime Video', tv: 'snoak/top-10-amazon-prime-shows-in-the-us', movie: 'snoak/top-10-amazon-prime-movies-in-the-us', match: /^amazon prime video$/i },
  max: { name: 'HBO Max', tv: 'snoak/top-10-hbo-max-shows-in-the-us', movie: 'snoak/top-10-hbo-max-movies-in-the-us', match: /^(hbo )?max$/i },
  apple: { name: 'Apple TV+', tv: 'snoak/top-10-apple-tv-shows-in-the-us', movie: 'snoak/top-10-apple-tv-movies-in-the-us', match: /^apple tv( ?plus|\+)?$/i },
  paramount: { name: 'Paramount+', tv: 'snoak/top-10-paramount-shows-in-the-us', movie: 'snoak/top-10-paramount-movies-in-the-us', match: /^paramount( ?plus|\+)/i },
  peacock: { name: 'Peacock', tv: 'diimaan/peacock-top-10-tv-shows', movie: 'diimaan/peacock-top-10-movies', match: /^peacock/i },
};

const plain = (s) =>
  s.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '');

// The file is grouped by country with the newest week first, so stop once that week is read.
export async function parseNetflix(lines, region) {
  const out = { week: null, tv: [], movie: [] };
  for await (const line of lines) {
    const [, iso, week, category, rank, show] = line.split('\t');
    if (iso !== region) {
      if (out.week) break;
      continue;
    }
    out.week ??= week;
    if (week !== out.week) break;
    const list = category === 'TV' ? out.tv : out.movie;
    // Two seasons of one show can both chart; list the show once, at its best rank.
    if (!list.some((x) => x.title === show)) list.push({ rank: Number(rank), title: show });
  }
  return out;
}

export class Top10 {
  constructor(seerr, dir, { netflixUrl = NETFLIX, listBase = MDB } = {}) {
    this.seerr = seerr;
    this.file = path.join(dir, 'top10.json');
    this.netflixUrl = netflixUrl;
    this.listBase = listBase;
    this.pending = new Map();
    try {
      this.saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      this.saved = {};
    }
  }

  async get(service, type, region) {
    const id = `${service}:${type}:${region}`;
    const from = SERVICES[service][type];
    // A row saved from another list is of no use.
    const hit = this.saved[id]?.from === from ? this.saved[id] : null;
    if (hit && Date.now() - hit.at < (hit.fallback ? 1 : 8) * 3600000) return hit;
    if (!this.pending.has(id)) {
      const p = this.#load(service, type, region)
        .then((row) => {
          // An older real chart beats a fallback, for up to two weeks.
          if (row.fallback && hit && !hit.fallback && Date.now() - hit.at < 14 * 86400000) return hit;
          this.saved[id] = { ...row, from, at: Date.now() };
          writeAtomic(this.file, JSON.stringify(this.saved));
          return this.saved[id];
        })
        .finally(() => this.pending.delete(id));
      this.pending.set(id, p);
    }
    return this.pending.get(id);
  }

  async #load(service, type, region) {
    const errors = [];
    if (service === 'netflix') {
      try {
        return await this.#netflix(type, region);
      } catch (e) {
        errors.push(`Netflix chart: ${e.message}`);
      }
    }
    // The community lists follow the US charts.
    if (region === 'US') {
      try {
        return await this.#list(SERVICES[service][type]);
      } catch (e) {
        errors.push(`MDBList: ${e.message}`);
      }
    }
    if (errors.length) console.error(`Top 10 for ${service} (${type}): ${errors.join('; ')}`);
    return this.#popular(service, type, region);
  }

  async #netflix(type, region) {
    if (!this.netflixFile || Date.now() - this.netflixFile.at > 6 * 3600000 || this.netflixFile.region !== region) {
      const load = (async () => {
        const res = await fetch(this.netflixUrl, { signal: AbortSignal.timeout(120000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = Readable.fromWeb(res.body);
        try {
          return await parseNetflix(readline.createInterface({ input: body, crlfDelay: Infinity }), region);
        } finally {
          body.destroy();
        }
      })();
      this.netflixFile = { at: Date.now(), region, load };
      load.catch(() => (this.netflixFile = null));
    }
    const chart = await this.netflixFile.load;
    if (!chart[type].length) throw new Error(`nothing listed for ${region}`);
    const items = await Promise.all(chart[type].map((e) => this.#findTitle(e, type)));
    return { items };
  }

  // Netflix gives only a title, so look it up. No exact match means no guess.
  async #findTitle({ rank, title }, type) {
    const { items } = await this.seerr.list('/search', { query: title, page: 1 });
    const best = items
      .filter((i) => i.type === type && plain(i.title) === plain(title))
      .sort((a, b) => b.popularity - a.popularity)[0];
    return best ? { ...best, rank } : { rank, title, type, unmatched: true, key: `unmatched:${type}:${title}` };
  }

  async #list(slug) {
    const res = await fetch(`${this.listBase}${slug}/json`, { signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const list = await res.json();
    if (!Array.isArray(list) || !list.length) throw new Error('empty list');
    const items = [];
    for (const e of [...list].sort((a, b) => a.rank - b.rank).slice(0, 10)) {
      const type = e.mediatype === 'movie' ? 'movie' : 'tv';
      const rank = e.rank >= 1000 ? Math.round(e.rank / 1000) : items.length + 1;
      const meta = await this.seerr.title(type, e.id).catch(() => null);
      items.push(
        meta
          ? { ...meta, rank }
          : { rank, title: e.title, year: String(e.release_year || ''), type, unmatched: true, key: `unmatched:${type}:${e.title}` }
      );
    }
    return { items };
  }

  async #popular(service, type, region) {
    const s = SERVICES[service];
    const providers = await this.seerr.cached(`/watchproviders/${type === 'tv' ? 'tv' : 'movies'}`, { watchRegion: region }, 86400000);
    const provider = providers.find((p) => s.match.test(p.name));
    if (!provider) return { items: [], fallback: true };
    const { items } = await this.seerr.list(
      `/discover/${type === 'tv' ? 'tv' : 'movies'}`,
      { page: 1, sortBy: 'popularity.desc', watchProviders: provider.id, watchRegion: region },
      type
    );
    return { items: items.slice(0, 10), fallback: true };
  }
}
