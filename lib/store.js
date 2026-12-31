// Small JSON store. Writes go to a temp file first, so a crash can't corrupt the data.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DEFAULTS = {
  secret: null,
  // Jellyfin user id -> { id, name, admin, token, reviews: { key: { stars, text, at, item } }, order: [keys, best first] }
  users: {},
  keep: {}, // key -> true: never auto-delete
  days: {}, // key -> number: this title's own limit
  guard: {}, // key -> ms: when a change last exposed this title to deletion
  added: {}, // show key -> { at, sig }: when its newest file arrived, see lib/added.js
  gone: {}, // key -> ms: deleted from here, so Seerr shouldn't go on listing it
  errors: {}, // key -> { message, at }
  log: [], // auto-delete history, newest first
  following: {}, // key -> { from: ms, searched: [Sonarr episode ids], logged: [ids] }: episodes after `from` are new
  seasonChoice: {}, // key -> 'on' | 'off' | 'picked': overrides the automatic choice
  seasonLog: [], // episodes that came in automatically, newest first
  seasonErrors: {}, // key -> { message, title, at }
  seasonCheckedAt: 0,
  copies: [], // smaller copies people asked for, see lib/copies.js
  watchedShows: {}, // key -> true once anyone has watched it, even if it is deleted later
  settings: {
    region: 'US',
    services: ['netflix', 'hulu', 'disney', 'prime', 'max'],
    cleanup: {
      enabled: false,
      movieDays: 90,
      tvDays: 180,
      keepLiked: true,
      graceDays: 7,
      maxPerDay: 10,
      armedAt: 0,
    },
    seasons: { enabled: true, includeWatched: true, minResolution: 1080, profileId: null },
  },
};

const everyone = (data, key) => Object.values(data.users).map((u) => u.reviews[key]?.stars).filter((s) => s !== undefined);
export const lovedByAnyone = (data, key) => everyone(data, key).some((s) => s >= 4);
export const onlyDisliked = (data, key) => {
  const stars = everyone(data, key);
  return stars.length > 0 && stars.every((s) => s <= 2);
};

export class Store {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'state.json');
    // A damaged file throws here on purpose: starting empty would lose the "keep" marks.
    const saved = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : {};
    const base = structuredClone(DEFAULTS);
    this.data = {
      ...base,
      ...saved,
      settings: {
        ...base.settings,
        ...saved.settings,
        cleanup: { ...base.settings.cleanup, ...saved.settings?.cleanup },
        seasons: { ...base.settings.seasons, ...saved.settings?.seasons },
      },
    };
    if (!this.data.secret) {
      this.data.secret = crypto.randomBytes(32).toString('hex');
      this.save();
    }
  }
  save() {
    writeAtomic(this.file, JSON.stringify(this.data, null, 1));
  }
}

export function writeAtomic(file, text) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}
