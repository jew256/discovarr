// Places reviewed titles into one list, best first, by asking which of two is better.
// Each answer halves the places left, so there is always exactly one spot in the end.
export const unranked = (user) => {
  const ranked = new Set(user.order);
  return Object.entries(user.reviews)
    .filter(([key]) => !ranked.has(key))
    .sort((a, b) => a[1].at - b[1].at)
    .map(([key]) => key);
};

const others = (user, key) => user.order.filter((k) => k !== key);
const middle = (p) => Math.floor((p.lo + p.hi) / 2);

// The next question, or null when everything has a place.
export function question(user) {
  if (user.placing?.again) {
    const p = user.placing;
    return { key: p.key, against: others(user, p.key)[middle(p)], canUndo: !!p.history.length };
  }
  let waiting = unranked(user);
  if (waiting.length && !user.order.length) {
    user.order.push(waiting[0]);
    waiting = waiting.slice(1);
  }
  if (!waiting.length) {
    user.placing = null;
    return null;
  }
  if (!waiting.includes(user.placing?.key)) {
    user.placing = { key: waiting[0], lo: 0, hi: user.order.length, history: [] };
  }
  const p = user.placing;
  return { key: p.key, against: user.order[middle(p)], canUndo: !!(p.history.length || user.placed) };
}

export function answer(user, key, against, better) {
  const q = question(user);
  // A second tap or another open tab may answer a question that has moved on.
  if (!q || q.key !== key || q.against !== against) return null;
  const p = user.placing;
  p.history.push([p.lo, p.hi]);
  if (better) p.hi = middle(p);
  else p.lo = middle(p) + 1;
  if (p.lo < p.hi) return null;
  if (p.again) p.was = user.order.indexOf(key);
  user.order = others(user, key);
  user.order.splice(p.lo, 0, key);
  user.placed = p;
  user.placing = null;
  return { key, rank: p.lo + 1 };
}

export function undo(user) {
  if (!user.placing?.history.length) {
    if (!user.placed) return;
    user.placing = user.placed;
    user.placed = null;
    const { key, again, was } = user.placing;
    user.order = others(user, key);
    if (again) user.order.splice(was, 0, key);
  }
  [user.placing.lo, user.placing.hi] = user.placing.history.pop();
}

// Ranks a title anew. It keeps its old place until the last question is answered.
export function rankAgain(user, key) {
  if (!user.order.includes(key) || user.order.length < 2) return;
  user.placing = { key, lo: 0, hi: user.order.length - 1, history: [], again: true };
  user.placed = null;
}
export function stopRankingAgain(user) {
  if (user.placing?.again) user.placing = null;
}

// Takes a title out of the list. Saved positions no longer fit, so they go too.
export function unplace(user, key) {
  user.order = others(user, key);
  user.placing = null;
  user.placed = null;
}
