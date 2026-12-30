// Scores what Seerr recommends for titles this person rated well, then adjusts by genre
// taste. Stars decide what they like; their ranking gives favorites more pull.
// With few ratings, recently watched titles help out.
export async function recommend(seerr, { reviews, order = [], watched, library }, { seeds = 24, limit = 60, keep = null } = {}) {
  const rated = Object.values(reviews)
    .sort((a, b) => b.at - a.at)
    .map((r) => ({ item: r.item, weight: (r.stars - 2.5) / 2.5, reason: `Because you rated ${r.item.title} ${r.stars} ${r.stars === 1 ? 'star' : 'stars'}` }));
  const liking = new Map(rated.filter((r) => r.weight >= 0.5).map((r) => [r.item.key, r]));
  const favorites = order.map((key) => liking.get(key)).filter(Boolean);
  // The best one counts double, the tenth about 1.4 times, and it fades to 1 from there.
  favorites.forEach((r, place) => (r.weight *= 1 + 1 / (1 + place * 0.15)));
  // Half the places go to the favorites, the rest to the newest ratings.
  const good = [...new Set([...favorites.slice(0, seeds / 2), ...liking.values()])].slice(0, seeds);
  const bad = rated.filter((r) => r.weight < 0).slice(0, seeds);
  if (good.length < 10) {
    const recent = [...watched]
      .filter(([key, w]) => w.watched && !reviews[key])
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, 12);
    const items = await Promise.all(recent.map(([key]) => {
      const [type, id] = key.split(':');
      return seerr.title(type, Number(id)).catch(() => null);
    }));
    for (const item of items) if (item) good.push({ item, weight: 0.4, reason: `Because you watched ${item.title}` });
  }
  if (!good.length) return [];

  const taste = {};
  for (const r of [...rated, ...good.filter((g) => g.weight === 0.4)]) {
    for (const g of r.item.genres) taste[g] = (taste[g] || 0) + r.weight;
  }
  const affinity = (genres) =>
    genres.length ? genres.reduce((n, g) => n + Math.tanh((taste[g] || 0) / 3), 0) / genres.length : 0;

  const fetchFor = (r, page = 1) =>
    seerr
      .list(`/${r.item.type}/${r.item.id}/recommendations`, { page }, r.item.type)
      .then((d) => d.items)
      .catch(() => []);
  const [liked, disliked] = await Promise.all([Promise.all(good.map((r) => fetchFor(r))), Promise.all(bad.map((r) => fetchFor(r)))]);

  const pool = new Map();
  const addLiked = (lists, start) => lists.forEach((items, i) =>
    items.forEach((item, n) => {
      const pos = start + n;
      const points = good[i].weight / (1 + pos * 0.08);
      const e = pool.get(item.key) || { item, score: 0, best: 0 };
      e.score += points;
      if (points > e.best) {
        e.best = points;
        e.reason = good[i].reason;
      }
      pool.set(item.key, e);
    })
  );
  addLiked(liked, 0);
  disliked.forEach((items, i) =>
    items.forEach((item, pos) => {
      const e = pool.get(item.key);
      if (e) e.score += (0.6 * bad[i].weight) / (1 + pos * 0.08);
    })
  );

  // Filters go before the cut, or a narrow one would have next to nothing left.
  const fits = ({ item }) => (!keep || keep(item)) && !reviews[item.key] && !library.has(item.key) && !watched.get(item.key)?.watched;
  if (keep && [...pool.values()].filter(fits).length < 20) addLiked(await Promise.all(good.map((r) => fetchFor(r, 2))), 20);

  return [...pool.values()]
    .filter(fits)
    .map((e) => {
      const quality = e.item.votes >= 50 ? (e.item.rating - 6.5) * 0.12 : -0.1;
      return { ...e, score: e.score + affinity(e.item.genres) * 0.8 + quality };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((e) => ({ ...e.item, reason: e.reason }));
}
