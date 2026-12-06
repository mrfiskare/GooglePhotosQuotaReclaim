import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { listFavoriteItems, favoritePhotos, scanQuotaInfo, enumerateAll } from '../lib/rpc.mjs';
import { snapshotFavorites } from '../lib/favorites.mjs';
import { needsRecovery } from '../lib/batch.mjs';
import { manifestStats } from '../lib/manifest.mjs';

const tokens = { path: '/u/2/', at: 'test', fsid: 'test', bl: 'test' };
const row = (media, dedup) => [media, null, null, dedup];
function browser(responses) {
  const requests = [];
  return {
    requests,
    async evaluate(expression) {
      return runInNewContext(expression, {
        URLSearchParams,
        fetch: async (url, options) => {
          const query = new URL(url).searchParams;
          const wrapped = JSON.parse(new URLSearchParams(options.body).get('f.req'));
          requests.push({ rpc: query.get('rpcids'), sourcePath: query.get('source-path'), data: JSON.parse(wrapped[0][0][1]) });
          assert.ok(responses.length, 'Unexpected request');
          const response = responses.shift();
          if (response instanceof Error) throw response;
          if (typeof response === 'string') return { status: 200, text: async () => response };
          return { status: 200, text: async () => JSON.stringify([['wrb.fr', query.get('rpcids'), JSON.stringify(response)]]) };
        },
      });
    },
  };
}

test('favorites snapshot follows pagination, matches album-specific keys, and preserves trashed records', async () => {
  const cdp = browser([
    [[row('library-a', 'dedup-a')], 'next'],
    [[], 'last'],
    [[row('library-b', 'dedup-b')], null],
  ]);
  const items = [
    { mediaKey: 'library-a', dedupKey: 'dedup-a' },
    { mediaKey: 'album-b', dedupKey: 'dedup-b' },
    { mediaKey: 'plain', dedupKey: 'dedup-plain', isFavorite: true },
    { mediaKey: 'old', trashedAt: 'test-date', isFavorite: true },
  ];
  await snapshotFavorites(cdp, tokens, items);
  assert.deepEqual(items.map(i => i.isFavorite), [true, true, false, true]);
  assert.deepEqual(cdp.requests.map(r => r.data[2]), [null, 'next', 'last']);
  assert.ok(cdp.requests.every(r => r.rpc === 'EzkLib' && r.sourcePath === '/u/2/favorites'));
  assert.deepEqual(cdp.requests[0].data.slice(0, 2), ['Favorites', [[5, '8', 0, 9]]]);
});

test('failed or incomplete favorite lookup never converts unknown or true selections to false', async () => {
  for (const response of [new Error('Network failed'), null, [null], [[row('bad', null)], null], [[], 'next']]) {
    const item = { mediaKey: 'photo', isFavorite: true };
    const cdp = browser([[[row('other', 'dedup-other')], 'next'], response]);
    await assert.rejects(snapshotFavorites(cdp, tokens, [item]));
    assert.equal(item.isFavorite, true);
  }
  const item = { mediaKey: 'plain' };
  await snapshotFavorites(browser([[]]), tokens, [item]);
  assert.equal(item.isFavorite, false);
});

test('favorites lookup retries a missing response at the same page without dropping earlier favorites', async () => {
  const cdp = browser([
    [[row('a', 'dedup-a')], 'next'], '', new Error('Failed to fetch'), [[row('b', 'dedup-b')], null],
  ]);
  const items = [{ mediaKey: 'a' }, { mediaKey: 'b' }];
  await snapshotFavorites(cdp, tokens, items);
  assert.deepEqual(cdp.requests.map(r => r.data[2]), [null, 'next', 'next', 'next']);
  assert.deepEqual(items.map(i => i.isFavorite), [true, true]);
});

test('bulk discovery rechecks omitted IDs, falls back to detail, and counts unknown quota', async () => {
  const detail = (name, quota) => Object.assign(Array(35).fill(null), { 3: name, 9: 10, 34: [quota, 10, 2] });
  const requests = [];
  const cdp = { async evaluate(expression) {
    if (expression.includes('fDcn4b')) {
      assert.match(expression, /"fallback","unknown"/);
      const info = ['fallback', null, 'fallback.jpg'];
      info[30] = [1];
      const unknown = ['unknown'];
      return [info, unknown];
    }
    assert.match(expression, /EWgK9e/);
    requests.push(expression);
    const rows = requests.length === 1 ? [['charged', detail('charged.jpg', 1)], ['other', detail('other.jpg', 1)]] : [['free', detail('free.jpg', 2)]];
    return JSON.stringify([['wrb.fr', 'EWgK9e', JSON.stringify([[null, rows]])]]);
  } };
  const result = await scanQuotaInfo(cdp, tokens, ['charged', 'free', 'fallback', 'unknown']);
  assert.equal(requests.length, 2);
  assert.doesNotMatch(requests[1], /charged/);
  assert.deepEqual(result.items.map(q => [q[0], q[30][0]]), [['charged', 1], ['free', 2], ['fallback', 1]]);
  assert.equal(result.missing, 1);
});

test('media paging accepts empty archive and rejects repeated or malformed library pages', async () => {
  assert.deepEqual(await enumerateAll(browser([[]]), tokens, { archive: true }), []);
  await assert.rejects(enumerateAll(browser([[[], 'next'], [[], 'next']]), tokens), /Repeated/);
  await assert.rejects(enumerateAll(browser([null]), tokens), /Invalid/);
});

test('favorite writes use replacement dedup keys and reject failed or missing response envelopes', async () => {
  const cdp = browser([[null]]);
  await favoritePhotos(cdp, tokens, ['replacement-a', 'replacement-b']);
  assert.deepEqual(cdp.requests, [{ rpc: 'Ftfh0', sourcePath: '/u/2/favorites', data: [[[null, 'replacement-a'], [null, 'replacement-b']], [1]] }]);
  await assert.rejects(favoritePhotos(browser(['[["er", "Ftfh0", 403]]']), tokens, ['replacement']));
  await assert.rejects(favoritePhotos(browser(['<html>Not signed in</html>']), tokens, ['replacement']));
  await assert.rejects(favoritePhotos(browser(['[["wrb.fr", "different-rpc", "null"]]']), tokens, ['replacement']));
  await assert.rejects(favoritePhotos(browser([]), tokens, [null]));
});

test('pending favorites keep recovery active and expose independent restoration statistics', () => {
  const item = { trashedAt: 'test-date', verified: true, isFavorite: true };
  assert.equal(needsRecovery(item), true);
  assert.equal(manifestStats([item]).favoritesPending, 1);
  item.favoriteRestored = true;
  assert.equal(needsRecovery(item), false);
  assert.equal(manifestStats([item]).favoritesPending, 0);
  assert.equal(manifestStats([item]).favoritesRestored, 1);
  assert.equal(manifestStats([item]).favoritesSaved, 1);
});
