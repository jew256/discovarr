// Scores what Seerr recommends for each liked title, then adjusts by genre taste.
export async function recommend(seerr, ratings, library, { seeds = 24, limit = 60 } = {}) {
  const rated = Object.values(ratings).sort((a, b) => b.at - a.at);
  const likes = rated.filter((r) => r.value === 1).slice(0, seeds);
  const dislikes = rated.filter((r) => r.value === -1).slice(0, seeds);
  if (!likes.length) return [];

  const taste = {};
  for (const r of rated) for (const g of r.item.genres) taste[g] = (taste[g] || 0) + r.value;
  const affinity = (genres) => {
    if (!genres.length) return 0;
    const sum = genres.reduce((n, g) => n + Math.tanh((taste[g] || 0) / 3), 0);
    return sum / genres.length;
  };

  const fetchFor = (r) =>
    seerr
      .list(`/${r.item.type}/${r.item.id}/recommendations`, { page: 1 }, r.item.type)
      .then((d) => d.items)
      .catch(() => []);
  const [good, bad] = await Promise.all([
    Promise.all(likes.map(fetchFor)),
    Promise.all(dislikes.map(fetchFor)),
  ]);

  const pool = new Map();
  good.forEach((items, i) =>
    items.forEach((item, pos) => {
      const points = 1 / (1 + pos * 0.08);
      const e = pool.get(item.key) || { item, score: 0, best: 0 };
      e.score += points;
      if (points > e.best) {
        e.best = points;
        e.because = likes[i].item.title;
      }
      pool.set(item.key, e);
    })
  );
  bad.forEach((items) =>
    items.forEach((item, pos) => {
      const e = pool.get(item.key);
      if (e) e.score -= 0.6 / (1 + pos * 0.08);
    })
  );

  return [...pool.values()]
    .filter(({ item }) => !ratings[item.key] && !library.has(item.key))
    .map((e) => {
      const quality = e.item.votes >= 50 ? (e.item.rating - 6.5) * 0.12 : -0.1;
      return { ...e, score: e.score + affinity(e.item.genres) * 0.8 + quality };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((e) => ({ ...e.item, reason: `Because you liked ${e.because}` }));
}
