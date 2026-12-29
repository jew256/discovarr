import test from 'node:test';
import assert from 'node:assert/strict';
import { Letterboxd, parseFeed, userName } from '../lib/letterboxd.js';

const film = (id, { guid = `letterboxd-review-${id}`, rating = '4.5', text = '<p>Good &amp; <i>loud</i>.<br />Really.</p><p>Second &#8217;part&#x2019;</p>', tmdb = `<tmdb:movieId>${id}</tmdb:movieId>`, title = `Film ${id}` } = {}) =>
  `<item><title>x</title><guid isPermaLink="false">${guid}</guid><pubDate>Tue, 29 Dec 2026 02:20:18 +1300</pubDate><letterboxd:filmTitle>${title}</letterboxd:filmTitle><letterboxd:filmYear>2020</letterboxd:filmYear>${rating ? `<letterboxd:memberRating>${rating}</letterboxd:memberRating>` : ''}${tmdb}<description><![CDATA[ <p><img src="https://a/b.jpg"/></p> ${text} ]]></description></item>`;
const list = '<item><title>My list</title><guid isPermaLink="false">letterboxd-list-1</guid><description><![CDATA[<ul><li>a</li></ul>]]></description></item>';
const rss = (...items) => `<?xml version="1.0"?><rss version="2.0"><channel>${items.join('')}</channel></rss>`;

test('films are read, lists are not, and text comes out plain', () => {
  const [a, b, ...rest] = parseFeed(rss(film(1, { title: 'Fast &amp; Loud' }), list, film(2, { guid: 'letterboxd-watch-2', rating: '', text: '<p>Watched on Saturday December 26, 2026.</p>' })));
  assert.equal(rest.length, 0);
  assert.equal(a.title, 'Fast & Loud');
  assert.equal(a.stars, 4.5);
  assert.equal(a.text, 'Good & loud.\nReally.\n\nSecond ’part’');
  assert.equal(a.at, Date.parse('2026-12-28T13:20:18Z'));
  assert.deepEqual([b.stars, b.text], [null, '']);
});
test('names and profile links', () => {
  for (const t of ['Dave', '@dave', 'letterboxd.com/dave', 'https://letterboxd.com/dave/rss/', ' https://www.letterboxd.com/dave/films/ ']) assert.equal(userName(t), 'dave');
  for (const t of ['', '../x', 'a b', 'https://evil.test/dave', 'https://letterboxd.com/', null]) assert.equal(userName(t), null);
});

const setup = (xml) => {
  const user = { reviews: {}, letterboxd: { name: 'dave' } };
  const seerr = { title: async (type, id) => ({ key: `${type}:${id}`, type, id, title: `Film ${id}`, genres: [] }), list: async () => ({ items: [] }) };
  const l = new Letterboxd({ save() {} }, seerr, { changed: (key, change) => change() });
  l.feed = async () => parseFeed(xml());
  return { user, l };
};
test('own reviews are never overwritten, imported ones follow Letterboxd', async () => {
  let xml = rss(film(1), film(2), film(3, { rating: '' }));
  const { user, l } = setup(() => xml);
  user.reviews['movie:1'] = { stars: 1, text: 'mine' };
  assert.deepEqual(await l.sync(user), { added: 1, updated: 0, unrated: 1 });
  assert.equal(user.reviews['movie:1'].text, 'mine');
  xml = rss(film(1), film(2, { rating: '2.0' }));
  assert.deepEqual(await l.sync(user), { added: 0, updated: 1, unrated: 0 });
  assert.equal(user.reviews['movie:2'].stars, 2);
  assert.deepEqual(await l.sync(user), { added: 0, updated: 0, unrated: 0 });
});
test('a removed review stays away until there is a newer entry', async () => {
  let xml = rss(film(1));
  const { user, l } = setup(() => xml);
  user.letterboxd.removed = { 'movie:1': 'letterboxd-review-1' };
  await l.sync(user);
  assert.equal(user.reviews['movie:1'], undefined);
  xml = rss(film(1, { guid: 'letterboxd-review-99', rating: '5.0' }), film(1));
  await l.sync(user);
  assert.equal(user.reviews['movie:1'].stars, 5);
});
