// Deletes one title from disk because a person asked for it.
import { versions } from './cleanup.js';

export class Remover {
  constructor({ store, seerr, radarr, sonarr, jellyfin }) {
    Object.assign(this, { store, seerr, radarr, sonarr, jellyfin });
  }

  async remove(user, type, id) {
    const key = `${type}:${id}`;
    const media = (await this.seerr.library({ fresh: true })).get(key);
    const linked = media ? versions(media) : [];
    if (linked.length) {
      for (const is4k of linked) await this.seerr.call('DELETE', `/media/${media.id}/file`, { query: { is4k } });
    } else {
      await this.#unlinked(user, type, id, media);
      // Seerr would go on listing it as available.
      if (media) await this.seerr.call('DELETE', `/media/${media.id}`).catch((e) => console.error(`Seerr still lists ${key}: ${e.message}`));
    }
    const data = this.store.data;
    for (const part of ['errors', 'days', 'guard', 'keep', 'added']) delete data[part]?.[key];
    this.store.save();
    this.seerr.forgetLibrary();
    this.jellyfin.views.clear();
  }

  // Seerr doesn't know where the files are managed, so ask Radarr or Sonarr, then Jellyfin.
  async #unlinked(user, type, id, media) {
    const arr = type === 'movie' ? this.radarr : this.sonarr;
    let entries = [];
    let problem = null;
    try {
      entries = await this.#entries(arr, type, id, media);
    } catch (e) {
      problem = e;
    }
    const drop = async (list) => {
      for (const { server, path } of list) await arr.api(server, `${path}?deleteFiles=true`, { method: 'DELETE' });
    };
    const withFiles = entries.filter((e) => e.files);
    if (withFiles.length) return drop(entries);

    this.jellyfin.views.delete(user.id);
    const item = (await this.jellyfin.view(user)).get(`${type}:${id}`);
    if (!item) throw problem || new Error(`Neither ${arr.name} nor Jellyfin has files for this title.`);
    try {
      await this.jellyfin.call('DELETE', `/Items/${item.itemId}`, { token: user.token });
    } catch (e) {
      if (e.status !== 401 && e.status !== 403) throw e;
      throw new Error('Jellyfin does not let your account delete media. Allow it in Jellyfin under Dashboard, Users.');
    }
    // An entry left behind would download the title again.
    await drop(entries);
  }

  async #entries(arr, type, id, media) {
    const found = [];
    const tvdbId = type === 'tv' ? media?.tvdbId || (await this.seerr.details('tv', id)).externalIds?.tvdbId : null;
    if (type === 'tv' && !tvdbId) return found;
    for (const server of await arr.servers()) {
      const list = await arr.api(server, type === 'movie' ? `/movie?tmdbId=${id}` : `/series?tvdbId=${tvdbId}`);
      for (const x of list) {
        // Checked again here, in case a server ignores the filter and lists everything.
        if (type === 'movie' ? x.tmdbId !== id : x.tvdbId !== tvdbId) continue;
        found.push({ server, path: `/${type === 'movie' ? 'movie' : 'series'}/${x.id}`, files: type === 'movie' ? !!x.hasFile : x.statistics?.episodeFileCount > 0 });
      }
    }
    return found;
  }
}
