// Deletes one title from disk because a person asked for it.
import { DAY, isStored, versions } from './cleanup.js';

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
      if (media) await this.seerr.call('DELETE', `/media/${media.id}`);
    }
    const data = this.store.data;
    for (const part of ['errors', 'days', 'guard', 'keep', 'added']) delete data[part]?.[key];
    await this.settle(key);
    this.store.save();
    this.seerr.forgetLibrary();
    this.jellyfin.views.clear();
  }

  // Seerr lists a deleted title again if it looks while Jellyfin still has it.
  async settle(key) {
    this.store.data.gone[key] = Date.now();
    await this.jellyfin.filesGone(key).catch((e) => console.error(`Jellyfin may list ${key} until its next scan. ${e.message}`));
  }

  // Takes deleted titles that came back that way off Seerr's list.
  async sweep() {
    const { gone, users } = this.store.data;
    const keys = Object.keys(gone);
    const user = Object.values(users).find((u) => u.admin && u.token);
    if (!keys.length || !user) return;
    const lib = await this.seerr.library({ fresh: true });
    let inJellyfin;
    for (const key of keys) {
      const [type, id] = key.split(':');
      const media = lib.get(key);
      if (media && isStored(media)) {
        const arr = type === 'movie' ? this.radarr : this.sonarr;
        inJellyfin ??= await this.jellyfin.fresh(user);
        const back = versions(media).length || (await this.#entries(arr, type, Number(id), media)).some((e) => e.files);
        if (back) delete gone[key];
        else if (!inJellyfin.has(key)) {
          await this.seerr.call('DELETE', `/media/${media.id}`);
          console.log(`Took ${key} off Seerr's list, because its files are gone`);
        }
      }
      if (gone[key] < Date.now() - 7 * DAY) delete gone[key];
    }
    this.store.save();
    this.seerr.forgetLibrary();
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

    const item = (await this.jellyfin.fresh(user)).get(`${type}:${id}`);
    if (!item) {
      if (problem) throw problem;
      // Both were asked and the files are gone already, so only the leftovers have to go.
      return drop(entries);
    }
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
