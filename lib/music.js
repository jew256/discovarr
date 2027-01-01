// Music, through Lidarr. Seerr doesn't know music, so this talks to Lidarr itself.
import { Arr } from './seasons.js';

const MINUTE = 60000;
const HOUR = 60 * MINUTE;
const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const isMusicId = (id) => typeof id === 'string' && ID.test(id);
const year = (date) => (/^[1-9]\d{3}/.test(date || '') ? date.slice(0, 4) : '');
const plain = (s) => (s || '').normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export class Lidarr extends Arr {
  constructor({ url, apiKey } = {}) {
    super(null, 'Lidarr', { url: url?.replace(/\/+$/, ''), apiKey });
  }
  get on() {
    return !!(this.url || this.apiKey);
  }
  async servers() {
    if (!this.on) return [];
    if (!this.url || !this.apiKey) throw new Error('Set both LIDARR_URL and LIDARR_API_KEY');
    return [{ id: 0, base: this.url, key: this.apiKey }];
  }
  // Searching goes through Lidarr to a service on the internet, which can be slow.
  async api(server, route, { method = 'GET', body } = {}) {
    let res;
    try {
      res = await fetch(`${server.base}/api/v1${route}`, {
        method,
        headers: { 'X-Api-Key': server.key, Accept: 'application/json', 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.timeout(60000),
      });
    } catch (e) {
      throw new Error(`Can't reach Lidarr at ${server.base}: ${e.cause?.code || e.message}`);
    }
    const text = await res.text();
    let out = null;
    try {
      out = text ? JSON.parse(text) : null;
    } catch {
      throw new Error(`${server.base} doesn't answer like Lidarr`);
    }
    if (res.ok) return out;
    if (res.status === 401) throw new Error('Lidarr refused the API key');
    const why = Array.isArray(out) ? out.map((x) => x.errorMessage).filter(Boolean).join('. ') : out?.message;
    throw new Error(`Lidarr said: ${why || `HTTP ${res.status}`}`);
  }
  async call(route, options) {
    return this.api((await this.servers())[0], route, options);
  }
  send(method, route, body) {
    return this.call(route, { method, body: JSON.stringify(body) });
  }
}

// What an album in Lidarr has come to.
export function albumStatus(album) {
  const s = album?.statistics;
  if (s?.trackFileCount > 0) return s.trackFileCount >= s.totalTrackCount ? 'available' : 'partial';
  return album?.id && album.monitored ? 'wanted' : null;
}

export class Music {
  constructor({ lidarr, jellyfin, progress, catalogUrl = 'https://musicbrainz.org/ws/2', coverUrl = 'https://coverartarchive.org' }) {
    Object.assign(this, { lidarr, jellyfin, progress, catalogUrl, coverUrl });
    this.covers = new Map(); // id -> address of its picture
    this.catalogs = new Map(); // artist id -> { until, albums }
    this.owned = new Map(); // Jellyfin user id -> { until, value }
    this.turn = Promise.resolve();
  }
  get on() {
    return this.lidarr.on;
  }

  // ---------- reading ----------
  async home() {
    const artists = await this.lidarr.call('/artist');
    return artists
      .filter((a) => a.statistics?.trackFileCount > 0)
      .map((a) => this.#artist(a))
      .sort((a, b) => a.title.localeCompare(b.title));
  }

  async search(term) {
    const found = await this.lidarr.call(`/search?term=${encodeURIComponent(term)}`);
    const albums = found.map((x) => x.album).filter(Boolean);
    const known = albums.filter((a) => a.id).map((a) => a.id);
    // The search answer says nothing about the files.
    const full = known.length ? await this.lidarr.call(`/album?${known.map((id) => `albumIds=${id}`).join('&')}`) : [];
    const byId = new Map(full.map((a) => [a.id, a]));
    return {
      artists: found.map((x) => x.artist).filter(Boolean).map((a) => this.#artist(a)),
      albums: await this.#withDownloads(albums.map((a) => this.#album({ ...a, statistics: byId.get(a.id)?.statistics }))),
    };
  }

  async artist(user, id) {
    const own = await this.#own(id);
    const [found, mine, catalog] = await Promise.all([
      own || this.lidarr.call(`/artist/lookup?term=${encodeURIComponent(`lidarr:${id}`)}`).then((r) => r[0]),
      own ? this.lidarr.call(`/album?artistId=${own.id}`) : [],
      // If this takes long, the page goes on without it. The list is ready for the next time then.
      Promise.race([this.#catalog(id), wait(this.patience ?? 5000).then(() => ({ albums: [], problem: 'MusicBrainz is slow to answer' }))]),
    ]);
    if (!found) throw new Error("Lidarr doesn't know this artist");
    const artist = this.#artist(found);
    // Lidarr only lists the kinds of albums its metadata profile allows, so the catalog comes first.
    const inLidarr = new Map(mine.map((a) => [a.foreignAlbumId, a]));
    const known = [...catalog.albums];
    if (catalog.problem) {
      const ids = new Set(known.map((a) => a.id));
      known.push(...(await this.#byName(id, artist.title)).filter((a) => !ids.has(a.id)));
    }
    const albums = known.map((c) => (inLidarr.has(c.id) ? { ...c, status: albumStatus(inLidarr.get(c.id)) } : { ...c }));
    const listed = new Set(albums.map((a) => a.id));
    for (const a of mine) if (!listed.has(a.foreignAlbumId)) albums.push(this.#album(a));
    for (const a of albums) Object.assign(a, { artist: artist.title, artistId: id });
    albums.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    return {
      ...artist,
      overview: found.overview || '',
      jellyfinId: (await this.#jellyfin(user)).artist(id, artist.title),
      problem: catalog.problem,
      albums: await this.#withDownloads(albums),
    };
  }

  async album(user, id) {
    const raw = await this.#lookup(id);
    const own = raw.id ? (await this.lidarr.call(`/album?albumIds=${raw.id}`))[0] : null;
    const [album] = await this.#withDownloads([this.#album({ ...raw, statistics: own?.statistics, monitored: own?.monitored })]);
    const release = raw.releases?.find((r) => r.monitored) || raw.releases?.[0];
    return {
      ...album,
      overview: raw.overview || '',
      genres: raw.genres || [],
      tracks: release?.trackCount || null,
      minutes: release?.duration ? Math.round(release.duration / MINUTE) : null,
      jellyfinId: (await this.#jellyfin(user)).album(id, album.artist, album.title),
    };
  }

  // The address of a picture. It only ever comes from Lidarr's answers or the cover archive.
  cover(type, id) {
    return this.covers.get(id) || (type === 'album' ? `${this.coverUrl}/release-group/${id}/front-500` : null);
  }

  // ---------- downloading ----------
  async getAlbum(id) {
    const raw = await this.#lookup(id);
    const artistId = raw.artist?.foreignArtistId;
    if (!artistId) throw new Error("Lidarr doesn't know who made this album");
    const own = await this.#own(artistId);
    let { id: albumId } = raw;
    if (!albumId) {
      const artist = own || {
        ...raw.artist,
        ...(await this.#defaults()),
        monitored: true,
        monitorNewItems: 'none',
        // Only this album, not everything else by the artist.
        addOptions: { monitor: 'unknown', albumsToMonitor: [id], searchForMissingAlbums: false },
      };
      const added = await this.lidarr.send('POST', '/album', { ...raw, artist, monitored: true, addOptions: { searchForNewAlbum: false } });
      albumId = added.id;
    }
    if (own && !own.monitored) await this.lidarr.send('PUT', '/artist/editor', { artistIds: [own.id], monitored: true });
    if (raw.id) await this.#search([albumId]);
    else {
      this.#searchLater(albumId).catch((e) => console.error(`${raw.title} was added to Lidarr but not searched for. ${e.message}`));
    }
  }

  // Everything by an artist, as far as Lidarr's metadata profile allows.
  async getArtist(id) {
    const own = await this.#own(id);
    if (!own) {
      const [found] = await this.lidarr.call(`/artist/lookup?term=${encodeURIComponent(`lidarr:${id}`)}`);
      if (!found) throw new Error("Lidarr doesn't know this artist");
      await this.lidarr.send('POST', '/artist', { ...found, ...(await this.#defaults()), monitored: true, addOptions: { monitor: 'all', searchForMissingAlbums: true } });
      return;
    }
    const albums = (await this.lidarr.call(`/album?artistId=${own.id}`)).filter((a) => albumStatus(a) !== 'available');
    if (!own.monitored) await this.lidarr.send('PUT', '/artist/editor', { artistIds: [own.id], monitored: true });
    if (!albums.length) return;
    await this.lidarr.send('PUT', '/album/monitor', { albumIds: albums.map((a) => a.id), monitored: true });
    const out = albums.filter((a) => a.releaseDate && Date.parse(a.releaseDate) <= Date.now()).map((a) => a.id);
    if (out.length) await this.lidarr.send('POST', '/command', { name: 'AlbumSearch', albumIds: out });
  }

  async #search(albumIds) {
    await this.lidarr.send('PUT', '/album/monitor', { albumIds, monitored: true });
    await this.lidarr.send('POST', '/command', { name: 'AlbumSearch', albumIds });
  }
  // A new album has no tracks until Lidarr has read up on the artist, and can't be judged before that.
  async #searchLater(albumId) {
    const busy = /^(RefreshArtist|BulkRefreshArtist|RefreshAlbum|RescanFolders)$/;
    for (let i = 0; i < 60; i++) {
      await wait(this.pause ?? 5000);
      const commands = await this.lidarr.call('/command').catch(() => null);
      if (commands && !commands.some((c) => busy.test(c.name) && ['queued', 'started'].includes(c.status))) break;
    }
    await this.#search([albumId]);
  }

  async #defaults() {
    const roots = await this.lidarr.call('/rootfolder');
    const root = roots.find((r) => r.accessible !== false);
    if (!root) throw new Error('Lidarr has no root folder it can use. Add one in Lidarr under Settings, Media Management');
    return {
      rootFolderPath: root.path,
      qualityProfileId: root.defaultQualityProfileId,
      metadataProfileId: root.defaultMetadataProfileId,
      monitorNewItems: root.defaultNewItemMonitorOption || 'all',
      tags: root.defaultTags || [],
    };
  }

  // ---------- helpers ----------
  async #lookup(id) {
    const [raw] = await this.lidarr.call(`/album/lookup?term=${encodeURIComponent(`lidarr:${id}`)}`);
    if (!raw) throw new Error("Lidarr doesn't know this album");
    return raw;
  }
  async #own(id) {
    return (await this.lidarr.call(`/artist?mbId=${id}`)).find((a) => a.foreignArtistId === id) || null;
  }

  #picture(id, images, kinds) {
    const image = kinds.map((k) => images?.find((i) => i.coverType === k)).find(Boolean) || null;
    if (/^https?:\/\//.test(image?.remoteUrl || '')) this.covers.set(id, image.remoteUrl);
  }
  #artist(a) {
    this.#picture(a.foreignArtistId, a.images, ['poster', 'headshot', 'fanart']);
    return {
      kind: 'artist', id: a.foreignArtistId, title: a.artistName, about: a.disambiguation || '', genres: (a.genres || []).slice(0, 3),
      picture: this.covers.has(a.foreignArtistId), added: !!a.id,
    };
  }
  #album(a) {
    this.#picture(a.foreignAlbumId, a.images, ['cover', 'disc']);
    return {
      kind: 'album', id: a.foreignAlbumId, title: a.title, artist: a.artist?.artistName || '', artistId: a.artist?.foreignArtistId || null,
      date: a.releaseDate?.slice(0, 10) || '', year: year(a.releaseDate), type: a.albumType || '', special: a.secondaryTypes || [],
      picture: true, status: albumStatus(a),
    };
  }
  async #withDownloads(albums) {
    const { items } = await this.progress.get().catch(() => ({ items: {} }));
    for (const a of albums) if (items[`album:${a.id}`]) a.status = 'downloading';
    return albums;
  }

  // Lidarr can't list the albums of an artist it doesn't have. MusicBrainz can, and uses the same ids.
  // Answers with what it got, and with the problem if that isn't everything.
  #catalog(id) {
    const hit = this.catalogs.get(id);
    if (hit?.until > Date.now()) return hit.value;
    const value = this.#browse(id);
    this.catalogs.set(id, { until: Infinity, value });
    value.then(({ problem }) => {
      if (problem) {
        console.error(`MusicBrainz, albums of ${id}: ${problem}`);
        this.catalogs.delete(id);
      } else this.catalogs.set(id, { until: Date.now() + 24 * HOUR, value });
    });
    if (this.catalogs.size > 300) this.catalogs.delete(this.catalogs.keys().next().value);
    return value;
  }
  async #browse(id) {
    const albums = [];
    try {
      for (let offset = 0; offset < 500; offset += 100) {
        const page = await this.#ask(`/release-group?artist=${id}&type=album%7Cep%7Csingle&release-group-status=website-default&limit=100&offset=${offset}&fmt=json`);
        for (const g of page['release-groups']) {
          const date = g['first-release-date'] || '';
          albums.push({ kind: 'album', id: g.id, title: g.title, date, year: year(date), type: g['primary-type'] || '', special: g['secondary-types'] || [], picture: true, status: null });
        }
        if (offset + 100 >= page['release-group-count']) break;
      }
      return { albums, problem: null };
    } catch (e) {
      return { albums, problem: e.message };
    }
  }
  // MusicBrainz allows one question a second from one address, which Jellyfin may be using as well,
  // and turns questions away when it is busy. So they go one by one, and are asked again.
  async #ask(route) {
    for (let tries = 1; ; tries++) {
      const pause = this.askPause ?? 1100;
      const mine = this.turn.then(() => this.#askOnce(route));
      this.turn = mine.then(() => wait(pause), () => wait(pause));
      try {
        return await mine;
      } catch (e) {
        if (e.final || tries === 7) throw e;
        await wait(pause * Math.min(8, 2 ** (tries - 1)));
      }
    }
  }
  async #askOnce(route) {
    let res;
    try {
      res = await fetch(this.catalogUrl + route, {
        headers: { 'User-Agent': 'discovarr/1.0', Accept: 'application/json' },
        signal: AbortSignal.timeout(15000),
      });
      if (res.ok) return await res.json();
    } catch (e) {
      if (e.name === 'TimeoutError') throw new Error("MusicBrainz didn't answer in time");
      throw new Error(`MusicBrainz can't be reached (${e.cause?.code || e.cause?.message || e.message})`);
    }
    await res.body?.cancel().catch(() => {});
    if (res.status === 503 || res.status === 429) throw new Error('MusicBrainz is busy');
    throw Object.assign(new Error(`MusicBrainz refused the question (HTTP ${res.status})`), { final: res.status < 500 });
  }

  // Lidarr's own search finds some of an artist's albums by name.
  async #byName(id, name) {
    const found = await this.lidarr.call(`/album/lookup?term=${encodeURIComponent(name)}`).catch(() => []);
    return found.filter((a) => a.artist?.foreignArtistId === id).map((a) => this.#album(a));
  }

  // Finds music in this account's Jellyfin libraries, by id where the files carry one, else by name.
  async #jellyfin(user) {
    const hit = this.owned.get(user.id);
    if (hit?.until > Date.now()) return hit.value;
    const map = new Map();
    try {
      for (let start = 0; ; start += 1000) {
        const page = await this.jellyfin.call('GET', `/Items?userId=${user.id}&recursive=true&includeItemTypes=MusicAlbum,MusicArtist&fields=ProviderIds&enableImages=false&enableUserData=false&startIndex=${start}&limit=1000`, { token: user.token });
        for (const i of page.Items) {
          const album = i.Type === 'MusicAlbum';
          const known = album ? i.ProviderIds?.MusicBrainzReleaseGroup : i.ProviderIds?.MusicBrainzArtist;
          if (known) map.set(known.toLowerCase(), i.Id);
          const name = album ? `${plain(i.AlbumArtist)}/${plain(i.Name)}` : plain(i.Name);
          if (!map.has(name)) map.set(name, i.Id);
        }
        if (page.Items.length < 1000) break;
      }
    } catch (e) {
      console.error(`Jellyfin's music for ${user.name}: ${e.message}`);
    }
    const value = {
      artist: (id, name) => map.get(id) || (plain(name) && map.get(plain(name))) || null,
      album: (id, artist, title) => map.get(id) || (plain(title) && map.get(`${plain(artist)}/${plain(title)}`)) || null,
    };
    this.owned.set(user.id, { value, until: Date.now() + 5 * MINUTE });
    return value;
  }
}
