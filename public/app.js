const $ = (s) => document.querySelector(s);
const main = $('#main');
const sheet = $('#sheet');
const filterBox = $('#filters');
const reviewBox = $('#review');
const confirmBox = $('#confirm');
const copyBox = $('#copy');
const modals = [sheet, filterBox, reviewBox, confirmBox, copyBox];
let config;

// ---------- switching pages ----------
// The old page stays up until the new one is complete, so nothing flashes in between.
// A page takes a `put` when it starts and hands it everything at once. If the person has
// moved on by then, `put` stops it.
const STALE = new Error('');
let turn = 0;
let arriving = null; // the timer that says "Loading" when a page takes long
const takeTurn = () => {
  clearTimeout(arriving);
  arriving = null;
  return ++turn;
};
const screen = () => {
  const mine = turn;
  return (...nodes) => {
    if (mine !== turn) throw STALE;
    main.replaceChildren(...nodes);
    if (!arriving) return;
    clearTimeout(arriving);
    arriving = null;
    window.scrollTo(0, 0);
  };
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// Builds elements with text only, so titles can never inject markup.
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v);
  }
  el.append(...kids.flat().filter((x) => x !== null && x !== undefined && x !== false));
  return el;
}

async function api(path, body) {
  let res;
  try {
    res = await fetch(`/api/${path}`, body && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error("Can't reach the Discover server.");
  }
  const out = await res.json().catch(() => ({ error: 'The server sent an unreadable answer.' }));
  if (res.status === 401 && path !== 'login') showLogin();
  if (!res.ok) throw new Error(out.error);
  return out;
}
const query = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== '' && v != null)).toString();

let toastTimer;
function toast(text) {
  if (!text) return;
  const t = $('#toast');
  t.textContent = text;
  t.classList.add('on');
  placeToast();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    t.classList.remove('on');
    if (t.matches(':popover-open')) t.hidePopover();
  }, 5000);
}
// An open dialog makes the rest of the page inactive, so the message sits inside it. As a popover it
// is still drawn on top of everything, at the bottom of the screen, and not cut off by the dialog.
function placeToast() {
  const t = $('#toast');
  (openStack.at(-1) || document.body).append(t);
  if (t.classList.contains('on')) t.showPopover?.();
}
const attempt = async (button, work) => {
  button.disabled = true;
  try {
    return await work();
  } catch (e) {
    toast(e.message);
  } finally {
    button.disabled = false;
  }
};

const DAY = 86400000;
const date = (ms) => new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const kind = (i) => (i.type === 'movie' ? 'Movie' : 'Show');
const STATUS = { requested: 'Waiting for approval', downloading: 'Downloading', partial: 'Partly in library', available: 'In library', blocklisted: 'Blocked in Seerr' };

// ---------- download progress ----------
// Any element made by progressSlot() is filled in while its title is downloading.
let downloads = {};
let downloadErrors = [];
const fillErrors = () => $('#progress-errors')?.replaceChildren(...downloadErrors.map((e) => h('p', { className: 'warn' }, `${e}. Progress may be missing or late.`)));
const slots = '[data-progress]';
const progressSlot = (key, full = false) => {
  const el = h('div', { className: 'progress', 'data-progress': key, 'data-full': full ? '1' : null });
  fillSlot(el);
  return el;
};
const duration = (s) => {
  if (s === null || s === undefined) return '';
  if (s < 60) return 'under 1 min';
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 172800) return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
  return `${Math.round(s / 86400)} days`;
};
const gb = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.round(n / 1e6)} MB`);
// The bar shows how far along it is, so the words only say what remains.
function progressText(p) {
  if (p.state === 'importing') return p.stateText;
  const remaining = `${[duration(p.seconds), gb(p.left)].filter(Boolean).join(', ')} left`;
  if (p.state === 'downloading') return remaining;
  const failed = p.parts?.filter((x) => x.state === 'problem').length;
  const what = p.state === 'problem' && p.parts?.length > 1 ? `Problem with ${failed} of ${p.parts.length} downloads` : p.stateText;
  return `${what}, ${remaining}`;
}
const bar = (p, label) => h('div', { className: `bar ${p.state}`, role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(p.percent), 'aria-label': label }, h('i', { style: `width:${p.percent}%` }));

function fillSlot(el) {
  const p = downloads[el.dataset.progress];
  const print = JSON.stringify(p) || '';
  if (el.print === print) return;
  el.print = print;
  if (!p) return el.replaceChildren();
  const tone = p.state === 'problem' ? 'warn' : 'note';
  if (!el.dataset.full) return el.replaceChildren(bar(p, 'Download progress'), h('p', { className: tone, title: p.message }, progressText(p)));
  el.replaceChildren(
    bar(p, 'Download progress'),
    h('p', { className: tone }, progressText(p)),
    p.message ? h('p', { className: 'warn' }, p.message) : '',
    p.parts.length > 1 ? h('ul', { className: 'plain parts' }, p.parts.map((x) => h('li', {}, h('span', {}, x.label || 'Download'), bar(x, x.label), h('span', { className: x.state === 'problem' ? 'warn' : 'note' }, progressText(x))))) : '');
}

let pollTimer;
async function poll() {
  clearTimeout(pollTimer);
  let next = 30000;
  if (config && !document.hidden) {
    try {
      const before = Object.keys(downloads);
      ({ items: downloads, errors: downloadErrors } = await api('progress'));
      fillErrors();
      document.querySelectorAll(slots).forEach(fillSlot);
      if (Object.keys(downloads).length) next = 5000;
      if (before.sort().join() !== Object.keys(downloads).sort().join()) paintDownloads().catch(() => {});
    } catch {
      // The pages show their own errors; the next round tries again.
    }
  }
  clearTimeout(pollTimer);
  pollTimer = setTimeout(poll, next);
}
document.addEventListener('visibilitychange', () => !document.hidden && poll());

// ---------- cards ----------
const starsLabel = (n) => (n === 1 ? '1 star' : `${n} stars`);
const starRow = (n) => h('span', { className: 'stars', role: 'img', 'aria-label': `${n} out of 5 stars` }, '★★★★★', h('span', { style: `width:${n * 20}%` }, '★★★★★'));

// Shows this person's stars and opens the review popup.
function rateButton(item, after) {
  const b = h('button', { className: 'rate', onclick: () => openReview(item, (r) => { paint(); after?.(r); }) });
  const paint = () => {
    const rated = item.stars !== null && item.stars !== undefined;
    b.textContent = rated ? `★ ${item.stars}` : '☆ Rate';
    b.classList.toggle('on', rated);
    b.setAttribute('aria-label', rated ? `Your rating for ${item.title}: ${starsLabel(item.stars)}. Change it` : `Rate ${item.title}`);
  };
  paint();
  return b;
}

async function openReview(item, after) {
  const rated = item.stars !== null && item.stars !== undefined;
  // Cards don't carry the written text, so fetch it before it could be overwritten.
  let text = item.review;
  if (rated && text === undefined) {
    try {
      text = (await api(`title?${query({ type: item.type, id: item.id })}`)).review;
    } catch (e) {
      return toast(e.message);
    }
  }
  let stars = rated ? item.stars : null;
  // Each star is two halves: the left one gives half a star.
  const picks = [1, 2, 3, 4, 5].map((n) => h('span', { className: 'star' }, h('span', { 'aria-hidden': 'true' }, '★'), h('i', { 'aria-hidden': 'true' }, '★'),
    [n - 0.5, n].map((v) => h('input', { type: 'radio', name: 'stars', value: String(v), checked: stars === v, 'aria-label': starsLabel(v), onchange: () => { stars = v; paint(); } }))));
  // The number box shows the rating and takes a typed one, rounded to the nearest half.
  const typed = h('input', { className: 'typed', inputMode: 'decimal', autocomplete: 'off', maxLength: 5, placeholder: '0', 'aria-label': 'Stars, from 0 to 5',
    onclick: () => { if (stars === null) { stars = 0; paint(); } typed.select(); },
    oninput: () => {
      const n = typed.value.trim() ? Number(typed.value.replace(',', '.')) : NaN;
      stars = Number.isFinite(n) ? Math.round(Math.min(5, Math.max(0, n)) * 2) / 2 : null;
      paint(false);
    },
    onchange: () => paint() });
  const save = h('button', { type: 'submit', className: 'main' }, 'Save');
  const paint = (number = true) => {
    picks.forEach((el, i) => {
      el.classList.toggle('lit', stars >= i + 1);
      el.classList.toggle('half', stars === i + 0.5);
      el.querySelectorAll('input').forEach((x) => (x.checked = Number(x.value) === stars));
    });
    if (number) typed.value = stars ?? '';
    save.disabled = stars === null;
  };
  const area = h('textarea', { name: 'text', rows: 5, maxLength: 5000, value: text || '', placeholder: 'Review (optional)', 'aria-label': 'Your review' });
  const send = async (value) => {
    const res = await api('review', { type: item.type, id: item.id, stars: value, text: area.value });
    Object.assign(item, { stars: res.stars, review: res.review, reviewedAt: res.reviewedAt });
    // A library row behind this popup shows the stars too.
    document.querySelectorAll('.item').forEach((el) => {
      if (el.paint && el.shows.key === item.key) {
        el.shows.stars = res.stars;
        el.paint();
      }
    });
    reviewBox.close();
    toast(value === null ? 'Rating removed' : `Saved ${starsLabel(value)} for ${item.title}`);
    after?.(res);
  };
  reviewBox.replaceChildren(
    h('div', { className: 'filter-head' }, h('h2', {}, item.title), h('button', { type: 'button', onclick: () => reviewBox.close() }, 'Close')),
    h('form', { onsubmit: (e) => { e.preventDefault(); attempt(save, () => send(stars)); } },
      h('div', { className: 'review-body' }, h('div', { className: 'star-pick', role: 'radiogroup', 'aria-label': 'Stars' }, typed, picks), area),
      h('div', { className: 'filter-foot' },
        rated ? h('button', { type: 'button', onclick: (e) => attempt(e.currentTarget, () => send(null)) }, 'Remove rating') : h('span', {}),
        save)));
  paint();
  openModal(reviewBox);
}

function requestButton(item, className = 'get') {
  const b = h('button', { className });
  const paint = () => {
    const open = !item.status || (item.type === 'tv' && item.status === 'partial');
    b.textContent = !item.status ? 'Download' : item.status === 'partial' && item.type === 'tv' ? 'Download more' : STATUS[item.status];
    b.disabled = !open;
  };
  b.addEventListener('click', async () => {
    // Shows go through the details, where the seasons are.
    if (item.type === 'tv') return openTitle(item);
    b.disabled = true;
    try {
      item.status = (await api('request', { type: item.type, id: item.id })).status;
      toast(item.status === 'requested' ? `${item.title} is waiting for approval` : `Downloading ${item.title}`);
      poll();
    } catch (e) {
      toast(e.message);
    }
    paint();
  });
  paint();
  return b;
}

function poster(item, { size = 'w342', button = true, badge = true } = {}) {
  const inner = item.poster
    ? h('img', { src: `${config.imageBase}/${size}${item.poster}`, alt: '', loading: 'lazy', decoding: 'sync' })
    : h('div', { className: 'blank' }, item.title || '');
  const props = { className: 'poster' };
  if (!button) return h('div', props, inner);
  return h('button', { ...props, type: 'button', 'aria-label': `Details for ${item.title}`, onclick: () => openTitle(item) },
    inner,
    badge && item.status && h('span', { className: `badge ${item.status}` }, STATUS[item.status]));
}

function heartIcon() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M12 20.5C7 16.6 3 13.2 3 8.9 3 6.2 5.1 4 7.7 4c1.7 0 3.3.9 4.3 2.4C13 4.9 14.6 4 16.3 4 18.9 4 21 6.2 21 8.9c0 4.3-4 7.7-9 11.6z');
  svg.append(path);
  return svg;
}

// Puts a title on this account's own list. Every heart for the same title follows along.
function heartButton(item) {
  const b = h('button', { type: 'button', className: 'heart' }, heartIcon());
  b.key = item.key;
  b.paint = (on) => {
    item.listed = on;
    b.setAttribute('aria-pressed', String(on));
    b.setAttribute('aria-label', `${on ? 'Remove' : 'Add'} ${item.title} ${on ? 'from' : 'to'} my list`);
  };
  b.paint(!!item.listed);
  b.addEventListener('click', () => attempt(b, async () => {
    const { listed } = await api('list', { type: item.type, id: item.id, on: !item.listed });
    document.querySelectorAll('.heart').forEach((x) => x.key === item.key && x.paint(listed));
    if (location.hash === '#/mylist') await myList();
  }));
  return b;
}
const thumb = (item, options) => h('figure', { className: 'thumb' }, poster(item, options), heartButton(item));

// On the pages for browsing, rating and downloading happen in the details.
const plainCard = (item) => card(item, { acts: false });
function card(item, { acts = true } = {}) {
  const facts = [item.year, kind(item), item.votes >= 10 && item.rating ? `${item.rating.toFixed(1)}/10` : null, item.watched ? 'watched' : null].filter(Boolean).join(', ');
  const el = h('article', { className: 'card' });
  el.shows = item;
  const body = h('div', {});
  if (item.unmatched) {
    body.append(poster(item, { button: false }), h('p', { className: 'name' }, item.title),
      h('div', { className: 'acts' }, h('button', { className: 'get', onclick: () => (location.hash = `#/search/${encodeURIComponent(item.title)}`) }, 'Search')));
  } else {
    body.append(
      thumb(item),
      progressSlot(item.key),
      h('p', { className: 'name' }, item.title),
      h('p', { className: 'note' }, facts),
      acts ? h('div', { className: 'acts' }, rateButton(item), requestButton(item)) : '');
  }
  if (item.rank) el.append(h('div', { className: `rank${item.rank > 9 ? ' wide' : ''}`, 'aria-label': `Number ${item.rank}` }, String(item.rank)));
  el.append(body);
  return el;
}

const failure = (e, retry) => h('div', { className: 'note' }, h('p', { className: 'warn' }, e.message), retry && h('button', { onclick: retry }, 'Try again'));

// Rows seen before show at once and are only redrawn when something in them changed.
const rowCache = new Map();
const ghosts = () => Array.from({ length: 8 }, () => h('div', { className: 'ghost', 'aria-hidden': 'true' }, h('i', {})));

// On a phone a row is a short grid instead of a sideways strip; the rest is one tap away.
function fold(strip) {
  const hidden = strip.children.length - 4;
  if (hidden < 1) return null;
  strip.classList.add('folded');
  const all = h('button', { className: 'all', onclick: () => {
    strip.classList.remove('folded');
    strip.children[4].querySelector('button')?.focus({ preventScroll: true });
    all.remove();
  } }, `Show ${hidden} more`);
  return all;
}

// Buttons that slide a row sideways. They are only there when something is out of view.
function arrows(strip, title) {
  const arrow = (way, path) => {
    const b = h('button', { type: 'button', 'aria-label': `${way < 0 ? 'Back' : 'More'} in ${title}`, onclick: () => strip.scrollBy({
      left: way * strip.clientWidth * 0.85,
      behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
    }) });
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.append(document.createElementNS(svg.namespaceURI, 'path'));
    svg.firstChild.setAttribute('d', path);
    b.append(svg);
    return b;
  };
  const back = arrow(-1, 'M15 5l-7 7 7 7');
  const on = arrow(1, 'M9 5l7 7-7 7');
  const el = h('div', { className: 'arrows', hidden: true }, back, on);
  el.update = () => {
    const rest = strip.scrollWidth - strip.clientWidth;
    el.hidden = rest < 8;
    back.disabled = strip.scrollLeft < 8;
    on.disabled = strip.scrollLeft > rest - 8;
  };
  strip.addEventListener('scroll', el.update, { passive: true });
  new ResizeObserver(el.update).observe(strip);
  return el;
}

function row(id, title, { ranked = false, empty } = {}) {
  const strip = h('div', { className: `strip${ranked ? ' ranked' : ''}`, tabIndex: 0, role: 'group', 'aria-label': title }, ghosts());
  strip.classList.add('folded');
  const slide = arrows(strip, title);
  const el = h('section', { className: 'row' }, h('div', { className: 'row-head' }, h('h2', {}, title), slide), strip);
  let drawn = '';
  const draw = (r) => {
    const print = JSON.stringify(r);
    if (print === drawn) return;
    const open = drawn && !strip.classList.contains('folded');
    drawn = print;
    if (r.fallback) el.querySelector('h2').textContent = title.replace('Top', 'Popular');
    if (r.fallback) strip.classList.remove('ranked');
    strip.classList.remove('folded');
    strip.replaceChildren(...(r.items.length ? r.items.map(plainCard) : [h('p', { className: 'note' }, empty || 'Nothing here right now.')]));
    el.querySelector('.all')?.remove();
    const all = !open && fold(strip);
    if (all) el.append(all);
    slide.update();
  };
  if (rowCache.has(id)) draw(rowCache.get(id));
  const load = async () => {
    try {
      const r = await api(`row?${query({ id })}`);
      rowCache.set(id, r);
      draw(r);
    } catch (e) {
      if (!drawn) strip.replaceChildren(failure(e, load));
    }
  };
  let started = null;
  el.first = () => (drawn ? null : (started ??= load()));
  // Rows further down load as they come near the screen.
  new IntersectionObserver((seen, o) => {
    if (seen.some((s) => s.isIntersecting)) {
      o.disconnect();
      started ??= load();
    }
  }, { rootMargin: '500px' }).observe(el);
  return el;
}

function pagedGrid(fetchPage, empty, draw = card) {
  const grid = h('div', { className: 'grid' });
  const more = h('button', { className: 'more', hidden: true }, 'Show more');
  const box = h('div', {}, grid, more);
  const seen = new Set();
  let page = 1;
  let failed = false;
  const load = async () => {
    failed = false;
    more.disabled = true;
    more.hidden = false;
    more.textContent = 'Loading';
    try {
      const r = await fetchPage(page++);
      for (const i of r.items) {
        if (seen.has(i.key)) continue;
        seen.add(i.key);
        grid.append(draw(i));
      }
      if (!seen.size && !r.more) box.replaceChildren(h('p', { className: 'note' }, empty));
      more.hidden = !r.more;
    } catch (e) {
      page--;
      failed = true;
      toast(e.message);
    }
    more.disabled = false;
    more.textContent = failed ? 'Try again' : 'Show more';
    // Look again, in case the new cards didn't fill the screen.
    near.unobserve(more);
    near.observe(more);
  };
  // The next page loads as you scroll; the button is there if that doesn't happen.
  const near = new IntersectionObserver((seen) => {
    if (seen.some((x) => x.isIntersecting) && !more.disabled && !failed) load();
  }, { rootMargin: '600px' });
  more.addEventListener('click', load);
  box.first = load();
  return box;
}

// ---------- popups ----------
const openStack = [];
const depth = () => history.state?.modal || 0;
function openModal(d) {
  if (d.open) return;
  d.showModal();
  openStack.push(d);
  // Gives the phone's Back button something to close.
  if (depth() < openStack.length) history.pushState({ modal: openStack.length }, '');
}
const closeModals = (keep = 0) => {
  for (const d of openStack.slice(keep).reverse()) d.close();
};
for (const d of modals) {
  d.addEventListener('click', (e) => e.target === d && d.close());
  d.addEventListener('close', () => {
    openStack.splice(openStack.indexOf(d), 1);
    placeToast();
    if (depth() > openStack.length) history.back();
  });
}
addEventListener('popstate', () => closeModals(depth()));

// Puts a page's filters in the popup and returns the button that opens it.
function filterButton(form, clear) {
  const button = h('button', { type: 'button', 'aria-haspopup': 'dialog', onclick: () => openModal(filterBox) });
  const reset = h('button', { type: 'button', onclick: clear }, 'Clear filters');
  filterBox.replaceChildren(
    h('div', { className: 'filter-head' }, h('h2', {}, 'Filters'), h('button', { type: 'button', onclick: () => filterBox.close() }, 'Close')),
    form,
    h('div', { className: 'filter-foot' }, reset, h('button', { type: 'button', className: 'main', onclick: () => filterBox.close() }, 'Show results')));
  const paint = (count) => {
    button.textContent = count ? `Filters (${count})` : 'Filters';
    button.classList.toggle('active', count > 0);
    reset.disabled = !count;
  };
  paint(0);
  return { button, paint };
}

// ---------- pages ----------
let picked = {}; // discover filters survive moving between pages
const LANGS = { en: 'English', ko: 'Korean', ja: 'Japanese', es: 'Spanish', fr: 'French', de: 'German', it: 'Italian', hi: 'Hindi', zh: 'Chinese', pt: 'Portuguese', sv: 'Swedish', da: 'Danish' };

async function discover() {
  const put = screen();
  const results = h('div', {});
  const select = (name, label, options) => {
    const s = h('select', { name }, options.map(([v, t]) => h('option', { value: v }, t)));
    s.value = picked[name] || '';
    return h('label', {}, label, s);
  };
  const year = (name, label) => h('label', {}, label, h('input', { type: 'number', name, min: 1900, max: 2100, placeholder: 'Any', value: picked[name] || '' }));
  const form = h('form', { className: 'filters', 'aria-label': 'Filters', onsubmit: (e) => e.preventDefault() });
  let f = { genres: [], services: [] };
  const rows = () => [
    row('recommended', 'Recommended for you', { empty: 'Rate a few titles to get recommendations.' }),
    ...config.settings.services.map((id) => {
      const s = config.services.find((x) => x.id === id);
      return row(`top10:${id}:tv`, `Top shows on ${s.name}`, { ranked: true });
    }),
    ...config.settings.services.map((id) => {
      const s = config.services.find((x) => x.id === id);
      return row(`top10:${id}:movie`, `Top movies on ${s.name}`, { ranked: true });
    }),
    row('trending', 'Trending today'),
    row('popular-movies', 'Popular movies'),
    row('popular-tv', 'Popular shows'),
    row('upcoming', 'Coming soon'),
  ];
  const show = () => {
    const count = Object.values(picked).filter(Boolean).length;
    filters.paint(count);
    if (!count) return results.replaceChildren(...rows());
    const g = f.genres.find((x) => x.name === picked.genre) || {};
    const s = f.services.find((x) => x.name === picked.service) || {};
    results.replaceChildren(pagedGrid(
      (page) => api(`discover?${query({ ...picked, genre_movie: g.movie, genre_tv: g.tv, service_movie: s.movie, service_tv: s.tv, page })}`),
      'No titles match these filters. Try removing one.', plainCard));
  };
  const filters = filterButton(form, () => { picked = {}; draw(); show(); });
  const draw = () => form.replaceChildren(
    select('type', 'Type', [['', 'Movies and shows'], ['movie', 'Movies'], ['tv', 'Shows']]),
    select('genre', 'Genre', [['', 'Any'], ...f.genres.map((g) => [g.name, g.name])]),
    select('service', 'Streaming on', [['', 'Any'], ...f.services.map((g) => [g.name, g.name])]),
    select('rating', 'Rated at least', [['', 'Any'], ...[5, 6, 7, 8].map((n) => [String(n), `${n} out of 10`])]),
    select('runtime', 'Length', [['', 'Any'], ['30', '30 min or less'], ['60', '1 hour or less'], ['90', '1½ hours or less'], ['120', '2 hours or less']]),
    year('from', 'From year'), year('to', 'To year'),
    select('language', 'Language', [['', 'Any'], ...Object.entries(LANGS)]),
    select('sort', 'Sort by', [['', 'Most popular'], ['rating', 'Highest rated'], ['newest', 'Newest']]));
  form.addEventListener('change', () => { picked = Object.fromEntries(new FormData(form)); show(); });
  draw();
  show();
  // The part that is on screen first comes in complete, unless it takes long.
  const top = [...results.children].slice(0, 2).map((el) => (el.first instanceof Function ? el.first() : el.first));
  await Promise.race([Promise.all(top), sleep(600)]);
  put(h('div', { className: 'tools' }, filters.button), results);
  try {
    f = await api('filters');
    draw();
    if (picked.genre || picked.service) show();
  } catch (e) {
    toast(e.message);
  }
}

let forYouPicked = {};
async function forYou() {
  const put = screen();
  const results = h('div', {});
  let genres = [];
  const form = h('form', { className: 'filters', 'aria-label': 'Filters', onsubmit: (e) => e.preventDefault() });
  const select = (name, label, options) => {
    const s = h('select', { name }, options.map(([v, t]) => h('option', { value: v }, t)));
    s.value = forYouPicked[name] || '';
    return h('label', {}, label, s);
  };
  const year = (name, label) => h('label', {}, label, h('input', { type: 'number', name, min: 1900, max: 2100, placeholder: 'Any', value: forYouPicked[name] || '' }));
  const draw = () => form.replaceChildren(
    select('type', 'Type', [['', 'Movies and shows'], ['movie', 'Movies'], ['tv', 'Shows']]),
    select('genre', 'Genre', [['', 'Any'], ...genres.map((g) => [g.name, g.name])]),
    select('rating', 'Rated at least', [['', 'Any'], ...[5, 6, 7, 8].map((n) => [String(n), `${n} out of 10`])]),
    year('from', 'From year'), year('to', 'To year'),
    select('language', 'Language', [['', 'Any'], ...Object.entries(LANGS)]));
  let ticket = 0;
  const load = async () => {
    const mine = ++ticket;
    const count = Object.values(forYouPicked).filter(Boolean).length;
    filters.paint(count);
    const g = genres.find((x) => x.name === forYouPicked.genre) || {};
    try {
      const r = await api(`row?${query({ id: 'recommended', ...forYouPicked, genre_movie: g.movie, genre_tv: g.tv })}`);
      if (mine !== ticket) return;
      results.replaceChildren(r.items.length ? h('div', { className: 'grid' }, r.items.map(plainCard))
        : h('p', { className: 'note' }, count ? 'Nothing recommended matches these filters. Try removing one.' : 'Rate a few titles to get recommendations.'));
    } catch (e) {
      if (mine === ticket) results.replaceChildren(failure(e, load));
    }
  };
  const filters = filterButton(form, () => { forYouPicked = {}; draw(); load(); });
  form.addEventListener('change', () => { forYouPicked = Object.fromEntries(new FormData(form)); load(); });
  draw();
  const names = api('filters').then((f) => { genres = f.genres; draw(); }, (e) => toast(e.message));
  // A genre is only a name until the list is there.
  if (forYouPicked.genre) await names;
  await load();
  put(h('div', { className: 'head' }, h('h1', {}, `Recommended for ${config.user.name}`), h('div', { className: 'tools' }, filters.button)), results);
}

async function myList() {
  const put = screen();
  const r = await api('list');
  put(h('div', { className: 'head' }, h('h1', {}, 'My list')),
    r.items.length ? h('div', { className: 'grid' }, r.items.map(card)) : h('p', { className: 'note' }, 'Nothing here yet.'));
}

const reviewView = { type: '', sort: 'rank' };
async function reviews() {
  const put = screen();
  const r = await api('reviews');
  const list = h('div', {});
  const pick = (name, label, options) => {
    const s = h('select', { name }, options.map(([v, t]) => h('option', { value: v }, t)));
    s.value = reviewView[name];
    return h('label', {}, label, s);
  };
  const form = h('form', { className: 'filters', onsubmit: (e) => e.preventDefault() },
    pick('type', 'Type', [['', 'All'], ['movie', 'Movies'], ['tv', 'Shows']]),
    pick('sort', 'Sort by', [['rank', 'My ranking'], ['stars', 'Most stars'], ['newest', 'Newest review']]));
  const filters = filterButton(form, () => {
    Object.assign(reviewView, { type: '', sort: 'rank' });
    for (const k in reviewView) form.elements[k].value = reviewView[k];
    show();
  });
  const show = () => {
    filters.paint([reviewView.type, reviewView.sort !== 'rank'].filter(Boolean).length);
    const by = {
      rank: (a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || b.at - a.at,
      stars: (a, b) => b.stars - a.stars || (a.rank ?? 1e9) - (b.rank ?? 1e9),
      newest: (a, b) => b.at - a.at,
    }[reviewView.sort];
    const items = r.items.filter((i) => !reviewView.type || i.type === reviewView.type).sort(by);
    list.replaceChildren(items.length ? h('div', { className: 'lib' }, items.map(reviewItem))
      : h('p', { className: 'note' }, r.items.length ? 'No reviews of this type yet.' : 'No reviews yet.'));
  };
  const anyRanked = r.items.some((i) => i.rank);
  const reviewItem = (i) => h('div', { className: anyRanked ? 'item reviewed placed' : 'item reviewed' },
    anyRanked && h('span', { className: i.rank > 10 ? 'place low' : 'place', 'aria-label': i.rank ? `Number ${i.rank}` : null }, i.rank ? String(i.rank) : ''),
    poster(i, { size: 'w154', badge: false }),
    h('div', {},
      h('h3', {}, i.title, i.year ? h('span', { className: 'note' }, ` ${i.year}`) : null),
      h('p', {}, starRow(i.stars)),
      i.review ? h('p', { className: 'review-text' }, i.review) : ''),
    h('div', { className: 'side' },
      h('button', { onclick: () => openReview(i, () => reviews().catch((e) => toast(e.message))) }, 'Edit review'),
      i.rank && r.items.length > 1 ? h('button', { onclick: (e) => attempt(e.currentTarget, async () => {
        await api('rank/again', { type: i.type, id: i.id });
        location.hash = '#/rank';
      }) }, 'Rank again') : ''));
  form.addEventListener('change', (e) => { reviewView[e.target.name] = e.target.value; show(); });
  const strip = h('div', { className: 'strip' }, r.suggestions.map((i) => card(i)));
  show();
  put(
    h('div', { className: 'head' }, h('h1', {}, 'My reviews'),
      h('div', { className: 'tools' }, r.unranked ? h('button', { className: 'main', onclick: () => (location.hash = '#/rank') }, 'Start ranking') : '', filters.button)),
    list,
    r.suggestions.length ? h('section', { className: 'section' }, h('h2', {}, 'Watched, not reviewed yet'), strip, fold(strip)) : '');
  if (revealing) {
    revealing = false;
    // The list's own background draws the lines between rows, so it waits for them.
    list.firstChild.animate([{ background: 'transparent', borderColor: 'transparent' }, { background: 'transparent', borderColor: 'transparent' }], Math.min(15, r.items.length) * 70 + 310);
    [...list.querySelectorAll('.item')].slice(0, 15).forEach((el, i) => el.animate(
      [{ opacity: 0, transform: 'scale(.7)' }, { opacity: 1, transform: 'scale(1.03)', offset: 0.7 }, { opacity: 1, transform: 'none' }],
      { duration: 380, delay: i * 70, easing: 'ease-out', fill: 'backwards' }));
  }
}

// ---------- ranking ----------
// The button builds up, pops, and the ranking springs out of it.
let revealing = false;
async function reveal(button) {
  const show = () => {
    Object.assign(reviewView, { type: '', sort: 'rank' });
    location.hash = '#/reviews';
  };
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return show();
  button.disabled = true;
  button.classList.add('building');
  const steps = Array.from({ length: 33 }, (_, i) => {
    const t = i / 32;
    const shake = i % 2 ? 1 : -1;
    return { transform: `translateX(${shake * 7 * t * t}px) rotate(${shake * 3 * t * t}deg) scale(${1 + 0.35 * t * t})`, boxShadow: `0 0 ${70 * t}px ${14 * t}px rgb(255 181 71 / ${0.65 * t})` };
  });
  await button.animate(steps, { duration: 1700, easing: 'linear', fill: 'forwards' }).finished;
  if (!button.isConnected) return; // left the page meanwhile
  burst(button.getBoundingClientRect());
  await button.animate([{ opacity: 1, transform: 'scale(1.35)' }, { opacity: 0, transform: 'scale(2)' }], { duration: 160, easing: 'ease-out', fill: 'forwards' }).finished;
  if (!button.isConnected) return;
  revealing = true;
  show();
}

function burst(from) {
  const sky = h('div', { className: 'burst', 'aria-hidden': 'true' });
  document.body.append(sky);
  const colors = ['#ffb547', '#aa5cc3', '#00a4dc', '#ff8674'];
  const far = Math.min(innerWidth, innerHeight) * 0.55;
  const flying = Array.from({ length: 40 }, (_, i) => {
    const bit = h('i', { style: `left:${from.left + from.width / 2}px;top:${from.top + from.height / 2}px;background:${colors[i % colors.length]}` });
    sky.append(bit);
    const angle = (i / 40) * 2 * Math.PI + Math.random() * 0.3;
    const reach = far * (0.45 + Math.random() * 0.55);
    const x = Math.cos(angle) * reach;
    const y = Math.sin(angle) * reach;
    return bit.animate([
      { transform: 'translate(-50%, -50%) scale(1.4)', opacity: 1 },
      { transform: `translate(${x}px, ${y}px) rotate(${reach}deg) scale(1)`, opacity: 1, offset: 0.6 },
      { transform: `translate(${x * 1.1}px, ${y * 1.1 + 60}px) rotate(${reach * 1.6}deg) scale(.3)`, opacity: 0 },
    ], { duration: 900 + Math.random() * 400, easing: 'cubic-bezier(.15, .8, .4, 1)', fill: 'forwards' }).finished;
  });
  Promise.allSettled(flying).then(() => sky.remove());
}
let rankKeys = null;
async function rank() {
  const put = screen();
  const first = await api('rank');
  const hint = h('p', { className: 'note', hidden: true }, 'No ties allowed!');
  const box = h('div', {});
  put(h('div', { className: 'head' }, h('div', {}, h('h1', {}, 'Which did you like more?'), hint), h('div', { className: 'tools' })), box);
  const tools = main.querySelector('.tools');
  const send = async (path, body) => {
    if (box.inert) return;
    box.inert = true;
    try {
      paint(await api(path, body));
    } catch (e) {
      toast(e.message);
    } finally {
      box.inert = false;
    }
  };
  const paint = (q) => {
    tools.replaceChildren(
      h('button', { disabled: !q.canUndo, onclick: () => send('rank/undo', {}) }, 'Undo'),
      q.done && q.ranked > 1 ? '' : h('button', { onclick: () => (location.hash = '#/reviews') }, q.done ? 'Back to my reviews' : 'Stop for now'));
    rankKeys = null;
    hint.hidden = !!q.done;
    main.firstChild.classList.toggle('finished', !!q.done && q.ranked > 1);
    if (q.done) {
      main.querySelector('h1').textContent = q.ranked > 1 ? 'Everything is ranked' : 'Nothing to compare yet';
      box.replaceChildren(q.ranked > 1 ? h('div', { className: 'finale' }, h('button', { className: 'main', onclick: (e) => reveal(e.currentTarget) }, 'See my ranking')) : h('p', {}, 'Rate at least two movies or shows first.'));
      return;
    }
    main.querySelector('h1').textContent = 'Which did you like more?';
    const choose = (better) => send('rank', { key: q.key, against: q.against, better });
    const side = (item, better) => h('button', { className: 'choice', onclick: () => choose(better) },
      poster(item, { size: 'w500', button: false }), h('span', { className: 'name' }, item.title), h('span', { className: 'note' }, [item.year, kind(item)].filter(Boolean).join(', ')), starRow(item.stars));
    box.replaceChildren(h('div', { className: 'versus' }, side(q.item, true), side(q.other, false)));
    rankKeys = { ArrowLeft: () => choose(true), ArrowRight: () => choose(false) };
  };
  paint(first);
}
addEventListener('keydown', (e) => {
  if (location.hash !== '#/rank' || openStack.length || e.target.matches('input, textarea, select')) return;
  rankKeys?.[e.key]?.();
});

async function search(q) {
  const put = screen();
  $('#search input').value = q;
  const found = pagedGrid((page) => api(`search?${query({ q, page })}`), 'No movies or shows match. Check the spelling or try fewer words.');
  await found.first;
  put(h('div', { className: 'head' }, h('h1', {}, `Results for “${q}”`)), found);
}

const DAY_CHOICES = [7, 14, 30, 60, 90, 180, 365, 730];
const span = (n) => (n % 365 === 0 ? plural(n / 365, 'year') : plural(n, 'day'));

function planText(e) {
  const p = e.plan;
  const left = Math.max(0, Math.ceil((p.deleteAt - Date.now()) / DAY));
  switch (p.state) {
    case 'kept': return ['Never deletes', 'note'];
    case 'liked': return ['Not deleting due to high rating', 'good'];
    case 'unmanaged': return [`Not deleting, not linked to ${e.type === 'movie' ? 'Radarr' : 'Sonarr'}`, 'note'];
    case 'undated': return ['Date added not known, so it stays', 'note'];
    case 'busy': return ['Downloading, so it stays for now', 'note'];
    case 'due': return e.error ? ['Will try again within a day', 'warn'] : ['Deletes today', 'note'];
    case 'scheduled': return [left ? `Deletes in ${plural(left, 'day')}` : 'Deletes today', 'note'];
    default: return [p.ownDays ? `Auto-delete is off (set to ${span(p.ownDays)})` : 'Auto-delete is off', 'note'];
  }
}

// When a title goes, and for admins a button to change that.
function expiry(e, onChange) {
  const [text, tone] = planText(e);
  const line = h('div', { className: 'expiry' }, h('span', { className: tone }, text));
  // For the other states a different date would change nothing.
  if (!config.user.admin || !['kept', 'busy', 'due', 'scheduled', 'off'].includes(e.plan.state)) return line;
  const button = h('button', { onclick: () => {
    const c = config.settings.cleanup;
    const usual = e.type === 'movie' ? c.movieDays : c.tvDays;
    const own = e.plan.ownDays ?? usual;
    const choices = [...new Set([...DAY_CHOICES, usual, own])].sort((a, b) => a - b);
    const pick = h('select', { 'aria-label': `Expiry for ${e.title}` },
      h('option', { value: 'never' }, 'Never delete'),
      choices.map((n) => h('option', { value: String(n) }, `${span(n)}${n === usual ? ' (default)' : ''}`)));
    pick.value = e.plan.state === 'kept' ? 'never' : String(own);
    let chosen = false;
    pick.addEventListener('change', async () => {
      chosen = true;
      const days = Number(pick.value);
      const next = await attempt(pick, () => api('expiry', { type: e.type, id: e.id, never: pick.value === 'never', days: !days || days === usual ? null : days }));
      if (next) {
        Object.assign(e, next);
        // The library row behind an open title follows along.
        document.querySelectorAll('.item').forEach((el) => {
          if (el.paint && el.shows !== e && el.shows.key === e.key) {
            Object.assign(el.shows, next);
            el.paint();
          }
        });
      }
      onChange();
    });
    // Only the dropdown goes back, because redrawing the row would swallow the tap that left it.
    pick.addEventListener('blur', () => { if (!chosen) pick.replaceWith(button); });
    button.replaceWith(pick);
    pick.focus();
    // Opens the list at once where the browser can; otherwise it takes one more tap.
    try { pick.showPicker(); } catch {}
  } }, 'Change expiry');
  line.append(button);
  return line;
}

// What the library and the details show about keeping a title.
function controls(e, onChange) {
  // These change files for everyone, so only Jellyfin admins get them.
  if (!config.user.admin) return [expiry(e, onChange)];
  return [
    e.follow && followToggle(e, onChange),
    expiry(e, onChange),
    h('button', { className: 'delete', onclick: () => confirmDelete(e) }, 'Delete'),
  ];
}

function confirmDelete(e) {
  const go = h('button', { className: 'danger', onclick: () => attempt(go, async () => {
    await api('delete', { type: e.type, id: e.id });
    confirmBox.close();
    toast(`${e.title} deleted`);
    // Everything on screen that still shows the title as being in the library.
    document.querySelectorAll('.item, .card').forEach((el) => {
      if (el.shows?.key === e.key) el.classList.contains('item') ? el.remove() : el.replaceWith(card(Object.assign(el.shows, { status: null, jellyfinId: null }), { acts: !!el.querySelector('.acts') }));
    });
    if (sheet.open) openTitle(e);
  }) }, 'Delete');
  confirmBox.replaceChildren(
    h('div', { className: 'filter-head' }, h('h2', {}, `Delete ${e.title}?`)),
    h('div', { className: 'review-body' }, h('p', {}, e.type === 'movie' ? 'The files are removed from disk.' : 'All seasons are removed from disk.')),
    h('div', { className: 'filter-foot' }, h('button', { onclick: () => confirmBox.close() }, 'Cancel'), go));
  openModal(confirmBox);
}

function followToggle(e, onChange) {
  return h('label', { className: 'toggle', title: 'Download new episodes when they premiere' },
    h('input', { type: 'checkbox', checked: e.follow.on, onchange: async (ev) => {
      const box = ev.target;
      const next = await attempt(box, () => api('follow', { type: e.type, id: e.id, on: box.checked }));
      if (next) e.follow = next;
      if (next?.warning) toast(next.warning);
      onChange?.();
      box.checked = e.follow.on;
    } }), 'Get new episodes');
}

function libraryItem(e) {
  const el = h('div', { className: 'item' });
  el.shows = e;
  const paint = () => {
    el.replaceChildren(
      poster(e, { size: 'w154', badge: false }),
      h('div', {},
        h('h3', {}, e.title || 'Unknown title', e.year ? h('span', { className: 'note' }, ` ${e.year}`) : null, e.stars === null ? null : starRow(e.stars)),
        h('p', { className: 'note' }, `${kind(e)}${e.plan.addedAt ? `, added ${date(e.plan.addedAt)}` : ''}`),
        e.error && h('p', { className: 'warn' }, `Last delete failed: ${e.error}`),
        e.follow?.error && h('p', { className: 'warn' }, `New episode problem: ${e.follow.error}`)),
      h('div', { className: 'side' }, ...controls(e, paint).filter(Boolean)));
  };
  paint();
  el.paint = paint;
  return el;
}

const libView = { sort: 'newest', show: '', type: '', q: '' };
async function library() {
  const put = screen();
  const list = h('div', {});
  const pick = (name, label, options) => {
    const s = h('select', { name }, options.map(([v, t]) => h('option', { value: v }, t)));
    s.value = libView[name];
    return h('label', {}, label, s);
  };
  const form = h('form', { className: 'filters', 'aria-label': 'Library filters', onsubmit: (e) => e.preventDefault() },
    pick('type', 'Type', [['', 'All'], ['movie', 'Movies'], ['tv', 'Shows']]),
    pick('show', 'Show', [['', 'Everything'], ['soon', 'Deleted within 30 days'], ['kept', 'Kept']]),
    pick('sort', 'Sort by', [['newest', 'Newest first'], ['oldest', 'Oldest first'], ['deletion', 'Deleted soonest'], ['title', 'Title']]));
  const find = h('input', { type: 'search', name: 'q', value: libView.q, placeholder: 'Find in library', 'aria-label': 'Find in library' });
  const filters = filterButton(form, () => {
    Object.assign(libView, { type: '', show: '', sort: 'newest' });
    for (const k of ['type', 'show', 'sort']) form.elements[k].value = libView[k];
    load();
  });
  let ticket = 0;
  const load = async () => {
    const mine = ++ticket;
    filters.paint([libView.type, libView.show, libView.sort !== 'newest'].filter(Boolean).length);
    const box = h('div', { className: 'lib' });
    const more = h('button', { className: 'more', hidden: true }, 'Show more');
    const next = async () => {
      const r = await api(`library?${query({ ...libView, offset: box.children.length })}`);
      if (mine !== ticket) return;
      box.append(...r.items.map(libraryItem));
      more.hidden = box.children.length >= r.total;
      return r;
    };
    more.addEventListener('click', () => attempt(more, next));
    try {
      const r = await next();
      if (!r) return;
      list.replaceChildren(
        r.total ? box : h('p', { className: 'note' }, libView.q || libView.show || libView.type ? 'Nothing in your library matches.' : 'Your library is empty.'), more,
        r.unnamed > 60 ? h('p', { className: 'note' }, `Still loading ${plural(r.unnamed, 'title')}.`) : '',
        r.log.length ? h('section', { className: 'section' }, h('h2', {}, 'Recently auto-deleted'), h('ul', { className: 'plain' }, r.log.map((l) => {
          const [type, id] = l.key.split(':');
          return h('li', {}, `${l.title}, ${date(l.at)} `, h('button', { onclick: () => openTitle({ type, id: Number(id), title: l.title }) }, 'View'));
        }))) : '');
    } catch (e) {
      list.replaceChildren(failure(e, load));
    }
  };
  let typing;
  for (const el of [form, find]) {
    el.addEventListener('input', (e) => {
      libView[e.target.name] = e.target.value;
      clearTimeout(typing);
      typing = setTimeout(load, e.target.name === 'q' ? 250 : 0);
    });
  }
  const active = h('section', { id: 'downloading' });
  // Radarr or Sonarr may be slow to answer. The library doesn't wait for long.
  await Promise.all([load(), Promise.race([paintDownloads(active).catch(() => {}), sleep(700)])]);
  put(
    h('div', { className: 'head' }, h('h1', {}, 'Library'), h('div', { className: 'tools' }, find, filters.button)),
    h('div', { id: 'progress-errors' }), active, list);
  poll();
}

// The downloads at the top of the library. Their bars update by themselves, so this is
// only drawn again when one starts or ends.
async function paintDownloads(box = $('#downloading')) {
  if (!box) return;
  const r = await api('downloading');
  ({ progress: downloads, errors: downloadErrors } = r);
  const { items } = r;
  box.replaceChildren(...(items.length ? [h('h2', {}, 'Downloading'), h('div', { className: 'lib' }, items.map((i) => h('div', { className: 'item' },
    poster(i, { size: 'w154', badge: false }),
    h('div', {}, h('h3', {}, i.title, i.year ? h('span', { className: 'note' }, ` ${i.year}`) : null),
      progressSlot(i.key, true)))))] : []));
  fillErrors();
}
function accountPanel() {
  return h('section', { className: 'panel' }, h('h2', {}, 'Account'),
    h('p', {}, config.user.name),
    h('div', {}, h('button', { onclick: (e) => attempt(e.currentTarget, async () => { await api('logout', {}); showLogin(); }) }, 'Sign out')));
}

function letterboxdPanel() {
  const box = h('section', { className: 'panel' });
  const paint = () => {
    const link = config.user.letterboxd;
    const name = h('input', { name: 'name', value: link?.name || '', required: true, autocapitalize: 'none', autocomplete: 'off', placeholder: 'User name or profile link', 'aria-label': 'Letterboxd user name or profile link' });
    const sync = (button, value) => attempt(button, async () => {
      const r = await api('letterboxd', { name: value });
      config.user.letterboxd = r.link;
      toast([r.added && plural(r.added, 'new review'), r.updated && `${plural(r.updated, 'review')} updated`].filter(Boolean).join(', ') || 'No new reviews.');
      paint();
    });
    box.replaceChildren(h('h2', {}, 'Letterboxd'),
      link ? h('p', {}, h('a', { href: `https://letterboxd.com/${link.name}/`, target: '_blank', rel: 'noopener' }, link.name)) : '',
      link?.error ? h('p', { className: 'warn' }, link.error) : '',
      link ? h('div', { className: 'line' },
        h('button', { onclick: (e) => sync(e.currentTarget, link.name) }, 'Check now'),
        h('button', { onclick: (e) => attempt(e.currentTarget, async () => { await api('letterboxd/unlink', {}); config.user.letterboxd = null; toast('Unlinked. Your reviews stay.'); paint(); }) }, 'Unlink'))
        : h('form', { className: 'line', onsubmit: (e) => { e.preventDefault(); sync(e.submitter, name.value); } }, name, h('button', { className: 'main' }, 'Link')));
  };
  paint();
  return box;
}

async function settings() {
  // The hourly check may have changed the Letterboxd status since the page was opened.
  const put = screen();
  config = await api('config');
  if (!config.user.admin) return put(h('div', { className: 'head' }, h('h1', {}, 'Settings')), accountPanel(), letterboxdPanel());
  const s = config.settings;
  const c = s.cleanup;
  const num = (name, value, min, max) => h('input', { type: 'number', name, value, min, max, required: true });
  const field = (label, input, unit) => h('label', { className: 'field' }, label, h('span', { className: 'line' }, input, unit));
  const check = (name, checked, title, note) => h('label', { className: 'check' }, h('input', { type: 'checkbox', name, checked }), h('span', {}, title, note && h('span', { className: 'note' }, h('br'), note)));

  const confirm = h('div', {});
  const cleanup = h('form', { className: 'panel' },
    h('h2', {}, 'Auto-delete'),
    check('enabled', c.enabled, 'Delete old movies and shows from disk'),
    field('Delete movies after', num('movieDays', c.movieDays, 1, 3650), 'days'),
    field('Delete shows after', num('tvDays', c.tvDays, 1, 3650), 'days'),
    field('Always give notice of', num('graceDays', c.graceDays, 1, 90), 'days'),
    field('Delete at most', num('maxPerDay', c.maxPerDay, 1, 500), 'titles a day'),
    check('keepLiked', c.keepLiked, 'Never delete titles that anyone rated 4 or 5 stars'),
    confirm,
    h('div', {}, h('button', { className: 'main' }, 'Save auto-delete')));
  const readCleanup = () => ({
    enabled: cleanup.enabled.checked, keepLiked: cleanup.keepLiked.checked,
    ...Object.fromEntries(['movieDays', 'tvDays', 'graceDays', 'maxPerDay'].map((k) => [k, Number(cleanup[k].value)])),
  });
  const save = async (part, done) => {
    config.settings = await api('settings', part);
    toast(done);
  };
  cleanup.addEventListener('input', () => confirm.replaceChildren());
  cleanup.addEventListener('submit', (e) => {
    e.preventDefault();
    const button = e.submitter;
    attempt(button, async () => {
      const next = readCleanup();
      if (!next.enabled) {
        confirm.replaceChildren();
        return save({ cleanup: next }, 'Saved. Nothing will be deleted.');
      }
      // Show what the rules would remove before turning them on.
      const p = await api('cleanup/preview', next);
      if (!p.first) {
        confirm.replaceChildren();
        return save({ cleanup: next }, 'Saved. Nothing is due for deletion yet.');
      }
      const names = p.sample.join(', ') + (p.first > p.sample.length ? ` and ${p.first - p.sample.length} more` : '');
      const go = h('button', { type: 'button', className: 'danger', onclick: () => attempt(go, async () => {
        await save({ cleanup: next }, 'Saved. Auto-delete is on.');
        confirm.replaceChildren();
      }) }, 'Turn on these rules');
      confirm.replaceChildren(h('div', { className: 'callout', role: 'alert' },
        h('p', {}, `${plural(p.first, 'title')} of ${p.total} in your library ${p.first === 1 ? 'is' : 'are'} past this limit or about to be: ${names}.`),
        h('p', {}, `Deleting starts in ${plural(next.graceDays, 'day')}, at most ${next.maxPerDay} a day. Until then you can keep any of them on the Library page.`),
        p.unmanaged ? h('p', { className: 'note' }, `${plural(p.unmanaged, 'title')} not linked to Radarr or Sonarr will stay.`) : '',
        h('div', { className: 'line' }, go, h('button', { type: 'button', onclick: () => confirm.replaceChildren() }, 'Cancel'))));
      go.focus();
    });
  });

  const n = s.seasons;
  const seasonInfo = h('div', { className: 'section', style: 'margin:0' }, h('p', { className: 'note' }, 'Checking Sonarr'));
  const profile = h('select', { name: 'profileId' }, h('option', { value: '' }, 'Choose for me'));
  const quality = h('select', { name: 'minResolution' }, h('option', { value: '1080' }, '1080p or better'), h('option', { value: '2160' }, '4K only'));
  quality.value = String(n.minResolution);
  const seasons = h('form', { className: 'panel' },
    h('h2', {}, 'New episodes'),
    check('enabled', n.enabled, 'Download new episodes of shows in my library'),
    check('includeWatched', n.includeWatched, 'Also new seasons of shows that were watched before but are gone now'),
    field('Only download in', quality),
    field('Sonarr quality profile', profile),
    seasonInfo,
    h('div', {}, h('button', { className: 'main' }, 'Save new episodes')));
  seasons.addEventListener('submit', (e) => {
    e.preventDefault();
    attempt(e.submitter, () => save({ seasons: {
      enabled: seasons.enabled.checked, includeWatched: seasons.includeWatched.checked,
      minResolution: Number(quality.value), profileId: profile.value ? Number(profile.value) : null,
    } }, 'Saved.'));
  });
  api('seasons').then((r) => {
    profile.append(...r.profiles.map((p) => h('option', { value: String(p.id) }, `${p.name} (${p.lowest === 2160 ? '4K' : `${p.lowest}p`} and up)`)));
    profile.value = n.profileId ? String(n.profileId) : '';
    const out = [];
    if (r.sonarrError) out.push(h('p', { className: 'warn' }, `${r.sonarrError}. New episodes can't be downloaded until this works.`));
    else if (!r.profiles.length) out.push(h('p', { className: 'warn' }, 'Sonarr has no quality profile that only accepts 1080p or better. Add one in Sonarr under Settings, Profiles.'));
    out.push(...r.errors.map((e) => h('p', { className: 'warn' }, `${e.title}: ${e.message}`)));
    if (r.log.length) out.push(h('h3', {}, 'Downloaded automatically'), h('ul', { className: 'plain' }, r.log.map((l) => h('li', {}, `${l.title}, ${l.episodes ? l.episodes.join(', ') : `season ${l.seasons.join(', ')}`}, ${date(l.at)}`))));
    seasonInfo.replaceChildren(...out);
  }).catch((e) => seasonInfo.replaceChildren(failure(e)));

  const charts = h('form', { className: 'panel' },
    h('h2', {}, 'Top rows'),
    h('div', { className: 'choices' }, config.services.map((x) => check(x.id, s.services.includes(x.id), x.name))),
    field('Country', h('input', { name: 'region', value: s.region, maxLength: 2, size: 4, required: true, pattern: '[A-Za-z]{2}', title: 'Two letters, such as US' })),
    h('div', {}, h('button', { className: 'main' }, 'Save rows')));
  charts.addEventListener('submit', (e) => {
    e.preventDefault();
    attempt(e.submitter, () => save({
      services: config.services.map((x) => x.id).filter((id) => charts.elements[id].checked),
      region: charts.region.value.toUpperCase(),
    }, 'Saved.'));
  });
  put(h('div', { className: 'head' }, h('h1', {}, 'Settings')), accountPanel(), letterboxdPanel(), cleanup, seasons, charts);
}

// ---------- details ----------
// The server may know Jellyfin by a name that only works on that machine.
function jellyfinLink(id) {
  const url = new URL(config.jellyfin.url);
  if (['host.docker.internal', 'localhost', '127.0.0.1'].includes(url.hostname)) url.hostname = location.hostname;
  return `${url.href.replace(/\/+$/, '')}/web/#/details?id=${encodeURIComponent(id)}&serverId=${encodeURIComponent(config.jellyfin.serverId)}`;
}

let opening = 0;
async function openTitle(item) {
  const mine = ++opening;
  const close = h('button', { className: 'close', onclick: () => sheet.close() }, 'Close');
  sheet.replaceChildren(close, h('div', { className: 'sheet' }, h('h1', {}, item.title), h('p', { className: 'note' }, 'Loading')));
  openModal(sheet);
  sheet.scrollTop = 0;
  let t;
  try {
    t = await api(`title?${query({ type: item.type, id: item.id })}`);
  } catch (e) {
    if (mine === opening) sheet.lastChild.replaceChildren(h('h1', {}, item.title), failure(e, () => openTitle(item)));
    return;
  }
  if (mine !== opening) return;
  const facts = [t.year, kind(t), t.runtime ? `${t.runtime} min` : null, t.votes >= 10 ? `${t.rating.toFixed(1)}/10` : null, t.genreNames.join(', ')].filter(Boolean).join(' · ');
  const similar = h('div', { className: 'strip' }, t.similar.map(card));
  const review = h('figure', { className: 'my-review' });
  const paintReview = () => {
    review.hidden = !t.review;
    review.replaceChildren(h('blockquote', {}, `“${t.review}”`), h('figcaption', {}, `You, ${date(t.reviewedAt)}`));
  };
  paintReview();
  const planLine = h('div', {});
  const paintPlan = () => {
    if (!t.library) return;
    planLine.replaceChildren(h('div', { className: 'plan' }, ...controls(t.library, paintPlan).filter(Boolean)));
  };
  paintPlan();

  sheet.replaceChildren(close, h('div', { className: 'sheet' },
    h('div', { className: 'sheet-top' }, thumb(t, { button: false }), h('div', {},
      h('h1', {}, t.title), h('p', { className: 'note' }, facts),
      h('p', { className: { 'Available in Jellyfin': 'good', 'Partly available in Jellyfin': 'good', Declined: 'warn', 'Download failed': 'warn' }[t.availability] || 'note' }, t.availability),
      h('div', { className: 'line' }, rateButton(t, paintReview), t.type === 'movie' && requestButton(t, 'main'),
        t.jellyfinId && h('a', { href: jellyfinLink(t.jellyfinId), target: '_blank', rel: 'noopener' }, 'Open in Jellyfin'),
        t.trailer && h('a', { href: t.trailer, target: '_blank', rel: 'noopener' }, 'Watch trailer')),
      progressSlot(t.key, true),
      review,
      h('p', {}, t.overview || 'No description yet.'),
      t.cast.length ? h('p', { className: 'note' }, `With ${t.cast.join(', ')}`) : '',
      t.copy ? copySlot(t) : '',
      planLine,
      t.follow && !t.library && config.user.admin ? h('div', { className: 'line' }, followToggle(t)) : ''))
    , t.type === 'tv' && seasonPicker(t),
    t.similar.length ? h('section', {}, h('h2', {}, 'More like this'), similar, fold(similar)) : ''));
}

const STATES = { have: 'In library', downloading: 'Downloading', planned: 'Downloads when it airs' };

// ---------- copies for this device ----------
let copies = [];
let copyTimer;
function setCopies(items) {
  const before = new Map(copies.map((c) => [c.id, c.state]));
  copies = items;
  document.querySelectorAll('[data-copies]').forEach(fillCopies);
  for (const c of copies) if (c.state === 'ready' && before.has(c.id) && before.get(c.id) !== 'ready') toast(`${c.title} is ready to download`);
  clearTimeout(copyTimer);
  if (copies.some((c) => !['ready', 'failed'].includes(c.state))) copyTimer = setTimeout(loadCopies, 4000);
}
async function loadCopies() {
  if (!config) return;
  try {
    setCopies((await api('copies')).items);
  } catch {
    if (config) copyTimer = setTimeout(loadCopies, 30000);
  }
}
// The button, with what was already made of this title above it.
function copySlot(t) {
  const list = h('div', { className: 'copies', 'data-copies': t.key });
  fillCopies(list);
  loadCopies();
  return h('div', { className: 'copy' }, list, h('button', { 'aria-haspopup': 'dialog', onclick: () => openCopy(t) }, 'Download to this device'));
}
function fillCopies(el) {
  const mine = copies.filter((c) => c.key === el.dataset.copies);
  const print = JSON.stringify(mine);
  if (el.print === print) return;
  el.print = print;
  el.replaceChildren(...mine.map((c) => {
    const episode = /S\d+E\d+$/.exec(c.title)?.[0];
    const name = [episode, c.quality].filter(Boolean).join(', ');
    const drop = h('button', { 'aria-label': `${c.state === 'ready' || c.state === 'failed' ? 'Remove' : 'Cancel'} ${name}`, onclick: () => attempt(drop, async () => setCopies((await api('copies/remove', { id: c.id })).items)) }, c.state === 'ready' || c.state === 'failed' ? 'Remove' : 'Cancel');
    if (c.state === 'ready') {
      return h('div', { className: 'copy-row' }, h('a', { className: 'save', href: `/api/copies/file?id=${c.id}` }, `Save ${name} (${gb(c.size)})`), drop);
    }
    const text = {
      waiting: 'Waiting for another copy',
      converting: ['Preparing', c.seconds !== null && `${duration(c.seconds)} left`].filter(Boolean).join(', '),
      finishing: 'Almost ready',
      failed: c.error,
    }[c.state];
    return h('div', { className: 'copy-row' }, h('div', {},
      c.state === 'failed' ? '' : bar({ state: c.state === 'converting' ? 'downloading' : c.state === 'finishing' ? 'importing' : 'waiting', percent: c.percent }, `${name} progress`),
      h('p', { className: c.state === 'failed' ? 'warn' : 'note' }, `${name}: ${text}`)), drop);
  }));
}

function openCopy(t) {
  const body = h('div', { className: 'review-body' }, h('p', { className: 'note' }, 'Loading'));
  const pick = (label, options, onchange) => {
    const s = h('select', { onchange }, options.map(([v, text]) => h('option', { value: String(v) }, text)));
    return { s, el: h('label', { className: 'field' }, label, s) };
  };
  let asked = 0;
  const fileOptions = async (box, item) => {
    const mine = ++asked;
    box.replaceChildren(h('p', { className: 'note' }, 'Loading'));
    let o;
    try {
      o = await api(`copies/options?${query({ type: t.type, id: t.id, item })}`);
    } catch (e) {
      if (mine === asked) box.replaceChildren(failure(e, () => fileOptions(box, item)));
      return;
    }
    if (mine !== asked) return;
    if (!o.choices.length) return box.replaceChildren(h('p', {}, 'This file is already about as small as a copy would be.'));
    const audio = o.audio.length > 1 && pick('Audio', o.audio.map((a) => [a.index, a.name]));
    if (audio) audio.s.value = String(o.defaultAudio);
    const subs = o.subtitles.length > 0 && pick('Subtitles', [['', 'None'], ...o.subtitles.map((s) => [s.index, s.name])]);
    box.replaceChildren(...[audio && audio.el, subs && subs.el,
      h('div', { className: 'sizes' }, o.choices.map((c) => {
        const b = h('button', { onclick: () => attempt(b, async () => {
          const r = await api('copies', { type: t.type, id: t.id, item, quality: c.id, audio: audio ? Number(audio.s.value) : null, subtitle: subs && subs.s.value ? Number(subs.s.value) : null });
          copyBox.close();
          setCopies(r.items);
        }) }, h('b', {}, c.name), h('span', {}, `about ${gb(c.size)}`));
        return b;
      })),
      o.original ? h('p', { className: 'note' }, `Original: ${gb(o.original)}`) : ''].filter(Boolean));
  };
  copyBox.replaceChildren(
    h('div', { className: 'filter-head' }, h('h2', {}, 'Download to this device'), h('button', { onclick: () => copyBox.close() }, 'Close')), body);
  openModal(copyBox);
  if (t.type === 'movie') return fileOptions(body);
  const start = async () => {
    try {
      const { episodes } = await api(`copies/options?${query({ type: t.type, id: t.id })}`);
      if (!episodes.length) return body.replaceChildren(h('p', {}, 'No episodes in your library.'));
      const box = h('div', { className: 'copy-file' });
      const which = pick('Episode', episodes.map((e) => [e.itemId, `${e.season === 0 ? 'Special' : `S${e.season}`} E${e.episode ?? '?'}: ${e.title}`]), () => fileOptions(box, which.s.value));
      body.replaceChildren(which.el, box);
      await fileOptions(box, which.s.value);
    } catch (e) {
      body.replaceChildren(failure(e, start));
    }
  };
  start();
}

function seasonPicker(t) {
  const go = h('button', { className: 'main' });
  const seasons = []; // { box, number, episodes: [{ box, number }] }
  const count = () => {
    const whole = seasons.filter((s) => s.box.checked).length;
    const single = seasons.filter((s) => !s.box.checked).flatMap((s) => s.episodes).filter((e) => e.box.checked).length;
    go.disabled = !(whole || single) || t.status === 'blocklisted';
    go.textContent = whole || single
      ? `Download ${[whole && plural(whole, 'season'), single && plural(single, 'episode')].filter(Boolean).join(' and ')}`
      : `Pick seasons${t.pickEpisodes ? ' or episodes' : ''}`;
  };
  const list = h('div', { className: 'seasons' }, t.seasons.flatMap((s) => {
    const free = !s.status;
    const me = { number: s.number, episodes: [] };
    const note = h('span', { className: 'note' }, s.status ? STATUS[s.status] : plural(s.episodes, 'episode'));
    me.note = note;
    me.box = h('input', { type: 'checkbox', disabled: !free, onchange: () => {
      me.episodes.forEach((e) => { if (!e.box.disabled) e.box.checked = me.box.checked; });
      me.box.indeterminate = false;
      count();
    } });
    seasons.push(me);
    const name = h('label', { className: 'check' }, me.box, h('span', {}, s.name || `Season ${s.number}`, h('br'), note));
    if (!t.pickEpisodes || !s.episodes) return [h('div', { className: 'season' }, name)];

    const panel = h('div', { className: 'episodes', id: `episodes-${s.number}`, hidden: true });
    // All of them ticked is the same as the season. Some of them shows as a dash.
    const follow = () => {
      const open = me.episodes.filter((e) => !e.box.disabled);
      const on = open.filter((e) => e.box.checked).length;
      if (free) {
        me.box.checked = on > 0 && on === me.episodes.length;
        me.box.indeterminate = on > 0 && !me.box.checked;
      }
      count();
    };
    me.load = async () => {
      panel.replaceChildren(h('p', { className: 'note' }, 'Loading'));
      try {
        const { episodes } = await api(`season?${query({ id: t.id, season: s.number })}`);
        me.episodes = episodes.map((e) => ({ number: e.number, state: e.state, box: h('input', { type: 'checkbox', disabled: !!e.state, checked: me.box.checked && !e.state, onchange: follow }), e }));
        panel.replaceChildren(...me.episodes.map(({ box, e }) => h('label', { className: 'check' }, box,
          h('span', {}, `${e.number}. ${e.title || 'Untitled'}`, h('br'),
            h('span', { className: 'note' }, [e.airDate ? date(`${e.airDate.slice(0, 10)}T12:00`) : 'No date yet', STATES[e.state]].filter(Boolean).join(' · '))))));
        if (!episodes.length) panel.replaceChildren(h('p', { className: 'note' }, 'No episodes announced yet.'));
      } catch (e) {
        panel.replaceChildren(failure(e, me.load));
      }
    };
    const toggle = h('button', { 'aria-expanded': 'false', 'aria-controls': panel.id, 'aria-label': `Episodes of ${s.name || `season ${s.number}`}`, onclick: () => {
      panel.hidden = !panel.hidden;
      toggle.setAttribute('aria-expanded', String(!panel.hidden));
      if (!panel.hidden && !me.episodes.length) me.load();
    } }, 'Episodes');
    return [h('div', { className: 'season' }, name, toggle), panel];
  }));
  go.addEventListener('click', () => attempt(go, async () => {
    const whole = seasons.filter((s) => s.box.checked);
    const some = seasons.filter((s) => !s.box.checked && s.episodes.some((e) => e.box.checked));
    const episodes = some.flatMap((s) => s.episodes.filter((e) => e.box.checked).map((e) => ({ season: s.number, episode: e.number })));
    if (whole.length) {
      await api('request', { type: 'tv', id: t.id, seasons: whole.map((s) => s.number) });
      for (const s of whole) {
        s.box.checked = false;
        s.box.disabled = true;
        s.note.textContent = 'Downloading';
        for (const e of s.episodes) Object.assign(e.box, { checked: false, disabled: true });
      }
    }
    if (episodes.length) {
      await api('episodes', { id: t.id, episodes });
      for (const s of some) {
        s.box.indeterminate = false;
        for (const e of s.episodes) if (e.box.checked) Object.assign(e.box, { checked: false, disabled: true });
      }
    }
    toast(`Downloading ${t.title}, ${[whole.length && plural(whole.length, 'season'), episodes.length && plural(episodes.length, 'episode')].filter(Boolean).join(' and ')}`);
    poll();
  }).then(count));
  count();
  const boxes = () => seasons.map((s) => s.box).filter((b) => !b.disabled);
  return h('section', { className: 'section', style: 'margin:0' }, h('h2', {}, 'Seasons'),
    t.seasons.length ? list : h('p', { className: 'note' }, 'No seasons announced yet.'),
    boxes().length || (t.pickEpisodes && t.seasons.length) ? h('div', { className: 'line' }, go, boxes().length > 1 && h('button', { onclick: () => {
      const all = boxes().every((b) => b.checked);
      for (const b of boxes()) if (b.checked === all) b.click();
    } }, 'Select all')) : '');
}
sheet.addEventListener('close', () => opening++);

// ---------- start ----------
function showLogin() {
  takeTurn();
  rowCache.clear();
  $('#top').hidden = true;
  closeModals();
  downloads = {};
  copies = [];
  clearTimeout(copyTimer);
  config = null;
  const name = h('input', { name: 'name', autocomplete: 'username', autocapitalize: 'none', required: true });
  const pass = h('input', { type: 'password', name: 'password', autocomplete: 'current-password' });
  const note = h('p', { className: 'warn', role: 'alert' });
  main.replaceChildren(h('div', { className: 'login' }, h('h1', {}, 'Jellyfind'), h('form', { onsubmit: (e) => {
    e.preventDefault();
    attempt(e.submitter, async () => {
      try {
        await api('login', { name: name.value, password: pass.value });
        await start();
      } catch (err) {
        note.textContent = err.message;
      }
    });
  } }, h('label', {}, 'User name', name), h('label', {}, 'Password', pass), note, h('button', { className: 'main' }, 'Sign in with Jellyfin'))));
  name.focus();
}

// ---------- music ----------
const MUSIC = { available: 'In library', partial: 'Partly in library', downloading: 'Downloading', wanted: 'Searching' };
const go = (...path) => (location.hash = `#/${path.map(encodeURIComponent).join('/')}`);

function cover(item, onclick) {
  const blank = h('div', { className: 'blank' }, item.title);
  // Not everything has a picture, and that only shows once it is asked for.
  const inner = item.picture ? h('img', { src: `/api/music/cover?${query({ type: item.kind, id: item.id })}`, alt: '', loading: 'lazy', onerror: (e) => e.target.replaceWith(blank) }) : blank;
  const props = { className: `poster square${item.kind === 'artist' ? ' round' : ''}` };
  if (!onclick) return h('div', props, inner);
  return h('button', { ...props, type: 'button', 'aria-label': `Details for ${item.title}`, onclick }, inner,
    item.status && h('span', { className: `badge ${item.status}` }, MUSIC[item.status]));
}

function musicCard(item, by = true) {
  const artist = item.kind === 'artist';
  const note = artist ? item.about || item.genres.join(', ') : [by && item.artist, item.year].filter(Boolean).join(', ');
  return h('article', { className: 'card' }, h('div', {},
    cover(item, () => (artist ? go('music', 'artist', item.id) : openAlbum(item))),
    artist ? '' : progressSlot(`album:${item.id}`),
    h('p', { className: 'name' }, item.title),
    note ? h('p', { className: 'note' }, note) : ''));
}
const musicGrid = (title, items, by) => items.length > 0 && h('section', { className: 'row' }, h('div', { className: 'row-head' }, h('h2', {}, title)), h('div', { className: 'grid' }, items.map((i) => musicCard(i, by))));

function albumButton(a) {
  const b = h('button', { className: 'main', onclick: () => attempt(b, async () => {
    await api('music/album', { id: a.id });
    a.status = 'searching';
    toast(`Looking for ${a.title}`);
    poll();
  }).then(paint) });
  const paint = () => {
    b.textContent = { available: 'In library', partial: 'Download the rest', downloading: 'Downloading', wanted: 'Search again', searching: 'Searching' }[a.status] || 'Download';
    b.disabled = ['available', 'downloading', 'searching'].includes(a.status);
  };
  paint();
  return b;
}

async function openAlbum(item) {
  const mine = ++opening;
  const close = h('button', { className: 'close', onclick: () => sheet.close() }, 'Close');
  sheet.replaceChildren(close, h('div', { className: 'sheet' }, h('h1', {}, item.title), h('p', { className: 'note' }, 'Loading')));
  openModal(sheet);
  sheet.scrollTop = 0;
  let a;
  try {
    a = await api(`music/album?${query({ id: item.id })}`);
  } catch (e) {
    if (mine === opening) sheet.lastChild.replaceChildren(h('h1', {}, item.title), failure(e, () => openAlbum(item)));
    return;
  }
  if (mine !== opening) return;
  const facts = [a.year, [...a.special, a.type].filter(Boolean).join(' '), a.tracks && plural(a.tracks, 'track'), a.minutes && `${a.minutes} min`, a.genres.slice(0, 3).join(', ')].filter(Boolean).join(' · ');
  sheet.replaceChildren(close, h('div', { className: 'sheet' }, h('div', { className: 'sheet-top' }, cover(a), h('div', {},
    h('h1', {}, a.title),
    a.artistId ? h('p', {}, h('a', { href: `#/music/artist/${a.artistId}`, onclick: (e) => {
      // Going to another page closes this by itself.
      if (location.hash !== e.target.hash) return;
      e.preventDefault();
      sheet.close();
    } }, a.artist)) : '',
    h('p', { className: 'note' }, facts),
    a.jellyfinId ? h('p', { className: 'good' }, a.status === 'partial' ? 'Partly available in Jellyfin' : 'Available in Jellyfin') : '',
    h('div', { className: 'line' }, a.may ? albumButton(a) : '',
      a.jellyfinId && h('a', { href: jellyfinLink(a.jellyfinId), target: '_blank', rel: 'noopener' }, 'Open in Jellyfin')),
    progressSlot(`album:${a.id}`, true),
    a.overview ? h('p', {}, a.overview) : ''))));
}

async function musicArtist(id, again = 0) {
  const put = screen();
  const a = await api(`music/artist?${query({ id })}`);
  const all = h('button', { className: 'main', onclick: () => attempt(all, async () => {
    await api('music/artist', { id });
    toast(`Looking for all albums by ${a.title}`);
    poll();
    all.textContent = 'Searching';
    return true;
  }).then((done) => (all.disabled = !!done)) }, 'Download all albums');
  const of = (test) => a.albums.filter(test);
  const studio = (x) => !x.special.length;
  put(
    h('div', { className: 'artist' }, cover(a), h('div', {},
      h('h1', {}, a.title),
      a.about || a.genres.length ? h('p', { className: 'note' }, a.about || a.genres.join(', ')) : '',
      h('div', { className: 'line' }, a.may ? all : '',
        a.jellyfinId && h('a', { href: jellyfinLink(a.jellyfinId), target: '_blank', rel: 'noopener' }, 'Open in Jellyfin')),
      a.overview ? h('p', { className: 'about' }, a.overview) : '')),
    ...[
      a.problem ? failure({ message: `${a.problem}. ${a.albums.length ? 'Some albums may be missing.' : "The albums can't be listed right now."}` }, route) : null,
      musicGrid('Albums', of((x) => x.type === 'Album' && studio(x)), false),
      musicGrid('EPs', of((x) => x.type === 'EP' && studio(x)), false),
      musicGrid('Singles', of((x) => x.type === 'Single' && studio(x)), false),
      musicGrid('Live, compilations and more', of((x) => !studio(x) || !['Album', 'EP', 'Single'].includes(x.type)), false),
      !a.problem && !a.albums.length ? h('p', { className: 'note' }, 'No albums.') : null,
    ].filter(Boolean));
  // The server goes on asking, so the rest often comes in a little later.
  const mine = turn;
  if (a.problem && again < 6) setTimeout(() => mine === turn && !openStack.length && musicArtist(id, again + 1).catch(() => {}), 3000);
}

async function music(part, value) {
  if (part === 'artist') return musicArtist(value);
  const put = screen();
  const q = part === 'search' ? value || '' : '';
  const box = h('form', { className: 'find', role: 'search', onsubmit: (e) => {
    e.preventDefault();
    const text = box.elements.q.value.trim();
    if (text) go('music', 'search', text);
    else go('music');
  } }, h('input', { type: 'search', name: 'q', value: q, placeholder: 'Search artists and albums', 'aria-label': 'Search artists and albums', autocomplete: 'off' }));
  const head = h('div', { className: 'head' }, h('h1', {}, 'Music'), h('div', { className: 'tools' }, box));
  if (q) {
    let r;
    try {
      r = await api(`music/search?${query({ q })}`);
    } catch (e) {
      // The search box stays, so another search is possible.
      return put(head, failure(e, route));
    }
    const found = [musicGrid('Artists', r.artists), musicGrid('Albums', r.albums)].filter(Boolean);
    return put(head, ...(found.length ? found : [h('p', { className: 'note' }, 'No artists or albums match. Check the spelling or try fewer words.')]));
  }
  const r = await api('music');
  const rows = [musicGrid('Downloading', r.downloading), musicGrid('In your library', r.artists)].filter(Boolean);
  put(head, ...(rows.length ? rows : [h('p', { className: 'note' }, 'No music in your library yet.')]));
}

const pages = { discover, music, foryou: forYou, mylist: myList, library, reviews, rank, settings };
async function route() {
  if (!config) return;
  closeModals();
  const [, name, rest, more] = location.hash.split('/');
  if (name === 'downloads') return location.replace('#/library'); // it had a page of its own before
  document.querySelectorAll('header a').forEach((a) => (a.hash === `#/${name === 'rank' ? 'reviews' : name || 'discover'}` ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current')));
  if (name !== 'search') $('#search input').value = '';
  const mine = takeTurn();
  arriving = setTimeout(() => {
    main.replaceChildren(h('p', { className: 'note' }, 'Loading'));
    window.scrollTo(0, 0);
  }, 700);
  try {
    if (name === 'search') await search(decodeURIComponent(rest || ''));
    else await (pages[name] || discover)(...(name === 'music' ? [rest, decodeURIComponent(more || '')] : []));
  } catch (e) {
    if (mine !== turn) return;
    clearTimeout(arriving);
    main.replaceChildren(failure(e, route));
  }
}
async function start() {
  try {
    config = await api('config');
  } catch (e) {
    if (!$('.login')) main.replaceChildren(failure(e, start));
    return;
  }
  $('#account').textContent = config.user.name;
  $('#top').hidden = false;
  $('nav a[href="#/music"]').hidden = !config.music;
  route();
  poll();
}
addEventListener('hashchange', route);

// The menu button only shows on phones, where the tabs are a dropdown.
const menuButton = $('#menu');
const setMenu = (open) => menuButton.setAttribute('aria-expanded', String(open));
const menuIsOpen = () => menuButton.getAttribute('aria-expanded') === 'true';
menuButton.addEventListener('click', () => setMenu(!menuIsOpen()));
addEventListener('click', (e) => { if (!e.target.closest('#menu')) setMenu(false); });
addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !menuIsOpen()) return;
  setMenu(false);
  menuButton.focus();
});
$('#search').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = new FormData(e.target).get('q').trim();
  if (q) location.hash = `#/search/${encodeURIComponent(q)}`;
});
start();
