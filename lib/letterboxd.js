// Brings in reviews from a person's public Letterboxd feed. The feed only holds their
// latest entries, so older ones are not in it.
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”' };
const decode = (s) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, e) => {
    if (e[0] !== '#') return NAMED[e] ?? all;
    const code = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });

const field = (item, name) => {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(item);
  if (!m) return '';
  const cdata = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(m[1]);
  return cdata ? cdata[1] : decode(m[1]).trim();
};

// Plain text only. The poster and the "Watched on" line that Letterboxd adds are dropped.
function reviewText(html) {
  return html
    .split(/<\/(?:p|blockquote|li)>/i)
    .map((p) => decode(p.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, '')).trim())
    .filter((p) => p && !/^Watched on \w+day\b.{0,30}$/.test(p))
    .join('\n\n')
    .slice(0, 5000);
}

export function parseFeed(xml) {
  const entries = [];
  for (const [, item] of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const title = field(item, 'letterboxd:filmTitle');
    if (!title) continue; // a list, not a film
    const rating = field(item, 'letterboxd:memberRating');
    const movie = Number(field(item, 'tmdb:movieId'));
    const tv = Number(field(item, 'tmdb:tvId'));
    entries.push({
      guid: field(item, 'guid'),
      title,
      year: field(item, 'letterboxd:filmYear'),
      stars: rating && Number(rating) >= 0 && Number(rating) <= 5 ? Math.round(Number(rating) * 2) / 2 : null,
      text: reviewText(field(item, 'description')),
      at: Date.parse(field(item, 'pubDate')) || Date.now(),
      type: movie ? 'movie' : tv ? 'tv' : null,
      id: movie || tv || null,
    });
  }
  return entries;
}

// Accepts "name", "@name" or a profile link.
export function userName(text) {
  const t = String(text || '').trim();
  const m = /^(?:https?:\/\/)?(?:www\.)?letterboxd\.com\/([a-z0-9_]+)(?:\/.*)?$/i.exec(t) || /^@?([a-z0-9_]+)$/i.exec(t);
  return m && m[1].length <= 40 ? m[1].toLowerCase() : null;
}

export class Letterboxd {
  constructor(store, seerr, { base = 'https://letterboxd.com', changed } = {}) {
    Object.assign(this, { store, seerr, base, changed });
  }

  async feed(name) {
    let res;
    try {
      res = await fetch(`${this.base}/${name}/rss/`, { headers: { Accept: 'application/rss+xml, application/xml' }, signal: AbortSignal.timeout(20000) });
    } catch (e) {
      throw new Error(`Can't reach Letterboxd: ${e.cause?.code || e.message}`);
    }
    if (res.status === 404) throw new Error(`Letterboxd has no public profile called ${name}.`);
    if (!res.ok) throw new Error(`Letterboxd answered with HTTP ${res.status}.`);
    const xml = await res.text();
    if (!/<rss[\s>]/.test(xml)) throw new Error('Letterboxd did not send a feed for this profile.');
    return parseFeed(xml);
  }

  async sync(user) {
    const link = user.letterboxd;
    try {
      const entries = await this.feed(link.name);
      const count = { added: 0, updated: 0, unrated: 0 };
      const seen = new Set();
      // Newest first, so a rewatch wins over the earlier entry.
      for (const e of entries) {
        const item = await this.#match(e);
        if (!item || seen.has(item.key)) continue;
        if (e.stars === null) {
          count.unrated++;
          continue;
        }
        seen.add(item.key);
        // The account may have been unlinked or changed while this ran.
        if (user.letterboxd !== link) return count;
        const old = user.reviews[item.key];
        // What someone wrote or removed here is theirs. Only imported reviews are kept in step.
        if (old && old.from !== 'letterboxd') continue;
        if (!old && link.removed?.[item.key] === e.guid) continue;
        if (old && old.stars === e.stars && old.text === e.text) continue;
        this.changed(item.key, () => {
          user.reviews[item.key] = { stars: e.stars, text: e.text, at: e.at, item, from: 'letterboxd', guid: e.guid };
        });
        count[old ? 'updated' : 'added']++;
      }
      Object.assign(link, { at: Date.now(), error: null, unrated: count.unrated });
      return count;
    } catch (e) {
      link.error = e.message;
      throw e;
    } finally {
      this.store.save();
    }
  }

  async #match(e) {
    if (e.id) return this.seerr.title(e.type, e.id).catch(() => null);
    const plain = (s) => s.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '');
    const { items } = await this.seerr.list('/search', { query: e.title, page: 1 }).catch(() => ({ items: [] }));
    const same = items.filter((i) => plain(i.title) === plain(e.title) && i.year === e.year);
    return same.length === 1 ? same[0] : null;
  }
}
