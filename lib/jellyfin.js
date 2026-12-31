const MINUTES = 60000;
// Jellyfin has a setting per account for each of these.
const mayCopy = (policy) => policy?.EnableContentDownloading !== false && policy?.EnableVideoPlaybackTranscoding !== false;

export class Jellyfin {
  constructor(seerr, store, { url, publicUrl, seerrUrl } = {}) {
    Object.assign(this, { seerr, data: store.data, save: () => store.save(), url, publicUrl, seerrUrl });
    this.views = new Map();
  }

  // Uses JELLYFIN_URL, or the Jellyfin server that Seerr itself is connected to.
  async server() {
    const clean = (u) => u?.replace(/\/+$/, '');
    if (this.url) return { base: clean(this.url), open: clean(this.publicUrl || this.url) };
    const s = await this.seerr.cached('/settings/jellyfin', null, 10 * MINUTES).catch(() => null);
    if (!s?.ip) throw new Error('Set JELLYFIN_URL to the address of your Jellyfin server.');
    const local = /^(localhost|127\.0\.0\.1|::1)$/.test(s.ip);
    const base = `${s.useSsl ? 'https' : 'http'}://${local ? new URL(this.seerrUrl).hostname : s.ip}:${s.port}${clean(s.urlBase) || ''}`;
    return { base, open: clean(this.publicUrl || s.externalHostname || base) };
  }

  #auth(token) {
    return `MediaBrowser Client="Discover", Device="Discover web page", DeviceId="discover-web", Version="1.0"${token ? `, Token="${token}"` : ''}`;
  }

  // For answers that are files. They can take hours, so only the caller ends them.
  async stream(route, { token, signal }) {
    const { base } = await this.server();
    const res = await fetch(base + route, { headers: { Authorization: this.#auth(token) }, signal });
    if (!res.ok) throw new Error(`Jellyfin answered with HTTP ${res.status}`);
    return res;
  }

  async call(method, route, { token, body } = {}) {
    const { base } = await this.server();
    const auth = this.#auth(token);
    let res;
    try {
      res = await fetch(base + route, {
        method,
        headers: { Authorization: auth, Accept: 'application/json', 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(20000),
      });
    } catch (e) {
      throw new Error(`Can't reach Jellyfin at ${base}: ${e.cause?.code || e.message}`);
    }
    if (!res.ok) throw Object.assign(new Error(`Jellyfin answered with HTTP ${res.status}`), { status: res.status });
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  // Jellyfin checks the password; it is never stored here.
  async signIn(name, password) {
    const r = await this.call('POST', '/Users/AuthenticateByName', { body: { Username: name, Pw: password } });
    return { id: r.User.Id.replace(/-/g, '').toLowerCase(), name: r.User.Name, admin: !!r.User.Policy?.IsAdministrator, mayCopy: mayCopy(r.User.Policy), token: r.AccessToken, serverId: r.ServerId };
  }
  signOut(user) {
    this.views.delete(user.id);
    return this.call('POST', '/Sessions/Logout', { token: user.token }).catch(() => {});
  }

  // What this account has in its libraries and has watched, keyed like "movie:123".
  async view(user) {
    const hit = this.views.get(user.id);
    if (hit && hit.until > Date.now()) return hit.value;
    const value = this.#load(user).catch((e) => {
      console.error(`Jellyfin view for ${user.name}: ${e.message}`);
      return hit ? hit.value : new Map();
    });
    this.views.set(user.id, { value, until: Date.now() + 10 * MINUTES });
    return value;
  }

  // The same, asked right now. Throws if Jellyfin can't say.
  async fresh(user) {
    this.views.delete(user.id);
    return this.#load(user);
  }

  // Deleted files stay listed until Jellyfin's next scan, and Seerr copies that. This makes it look at once.
  async filesGone(key) {
    const user = Object.values(this.data.users).find((u) => u.admin && u.token);
    const item = user && (await this.view(user)).get(key);
    if (!item) return;
    const { Items } = await this.call('GET', `/Items?userId=${user.id}&ids=${item.itemId}&fields=Path`, { token: user.token });
    if (Items[0]?.Path) await this.call('POST', '/Library/Media/Updated', { token: user.token, body: { Updates: [{ Path: Items[0].Path, UpdateType: 'Deleted' }] } });
  }

  async #load(user) {
    try {
      const me = await this.call('GET', '/Users/Me', { token: user.token });
      user.name = me.Name;
      user.admin = !!me.Policy?.IsAdministrator;
      user.mayCopy = mayCopy(me.Policy);
    } catch (e) {
      // Signed out, disabled or deleted in Jellyfin: end the session here as well.
      if (e.status === 401 || e.status === 403) user.token = null;
      throw e;
    }
    const map = new Map();
    const size = 1000;
    for (let start = 0; ; start += size) {
      const page = await this.call(
        'GET',
        `/Items?userId=${user.id}&recursive=true&includeItemTypes=Movie,Series&fields=ProviderIds,RecursiveItemCount&enableUserData=true&enableImages=false&startIndex=${start}&limit=${size}`,
        { token: user.token }
      );
      for (const i of page.Items) {
        const tmdb = Number(i.ProviderIds?.Tmdb);
        if (!tmdb) continue;
        const u = i.UserData || {};
        const seen = i.Type === 'Series' ? (i.RecursiveItemCount || 0) - (u.UnplayedItemCount ?? i.RecursiveItemCount ?? 0) : 0;
        const key = `${i.Type === 'Movie' ? 'movie' : 'tv'}:${tmdb}`;
        // Three episodes is enough to call a show watched.
        const watched = !!u.Played || seen >= 3;
        map.set(key, { itemId: i.Id, watched, at: Date.parse(u.LastPlayedDate || '') || 0 });
        if (watched && i.Type === 'Series') this.data.watchedShows[key] = true;
      }
      if (page.Items.length < size) break;
    }
    this.save();
    return map;
  }
}
