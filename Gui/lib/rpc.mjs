import { setTimeout as delay } from 'node:timers/promises';

// Module-level caches — cleared on each new SSE connection (= page refresh)
const _albumListCache = { value: null };
const _albumContentCache = new Map(); // albumId → items[]

export function clearAlbumsCache() {
  _albumListCache.value = null;
  _albumContentCache.clear();
}

export async function getTokens(cdp) {
  const t = await cdp.evaluate(`
    (() => {
      const g = window.WIZ_global_data;
      if (!g) return { error: 'WIZ_global_data not found' };
      return { at: g.SNlM0e, fsid: g.FdrFJe, bl: g.cfb2h, path: g.eptZe };
    })()`);
  if (t?.error) throw new Error(t.error);
  return t;
}

export async function callRpc(cdp, rpcId, data, tokens, { allowEmpty = false, reqType = 'generic', sourcePath = null } = {}) {
  if (!tokens) tokens = await getTokens(cdp);
  const sourcePathExpr = sourcePath != null ? JSON.stringify(sourcePath) : 'window.location.pathname';
  const text = await cdp.evaluate(`
    (async () => {
      const rpcId = ${JSON.stringify(rpcId)};
      const wrapped = [[[rpcId, ${JSON.stringify(JSON.stringify(data))}, null, ${JSON.stringify(reqType)}]]];
      const body = 'f.req=' + encodeURIComponent(JSON.stringify(wrapped)) + '&at=' + encodeURIComponent(${JSON.stringify(tokens.at)}) + '&';
      const params = new URLSearchParams({
        rpcids: rpcId,
        'source-path': ${sourcePathExpr},
        'f.sid': ${JSON.stringify(tokens.fsid)},
        bl: ${JSON.stringify(tokens.bl)},
        pageId: 'none',
        rt: 'c',
      });
      const url = ${JSON.stringify(`https://photos.google.com${tokens.path}data/batchexecute?`)} + params;
      const resp = await fetch(url, {
        method: 'POST', credentials: 'include',
        headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body,
      });
      return resp.text();
    })()`);
  const lines = text.split('\n').filter(l => l.includes('wrb.fr'));
  if (!lines.length) {
    if (allowEmpty) return null;
    throw new Error(`RPC ${rpcId}: empty response`);
  }
  const parsed = JSON.parse(lines[0]);
  return JSON.parse(parsed[0][2]);
}

export async function enumerateAll(cdp, tokens, { albumId = null, mode = 1, archive = false, onPage } = {}) {
  const items = [];
  let pageToken = null;
  let page = 0;
  const prefix = tokens.path.match(/^\/u\/\d+/)?.[0] ?? '';
  const seenTokens = new Set();
  do {
    let payload, pageItems, nextToken;
    if (albumId) {
      // snAcKc [albumId, pageToken, null, null] → payload[1]=items, payload[2]=nextPage
      payload = await callRpc(cdp, 'snAcKc', [albumId, pageToken, null, null], tokens, { sourcePath: `${prefix}/album/${encodeURIComponent(albumId)}` });
      pageItems = payload?.[1];
      nextToken = payload?.[2] ?? null;
    } else if (archive) {
      // archive uses source-path=/u/N/archive and payload position[5]=2
      payload = await callRpc(cdp, 'lcxiM', [pageToken, null, 500, null, 1, 2], tokens, { sourcePath: `${prefix}/archive` });
      pageItems = payload?.[0];
      nextToken = payload?.[1] ?? null;
    } else {
      payload = await callRpc(cdp, 'lcxiM', [pageToken, null, 500, null, mode, 1], tokens, { sourcePath: `${prefix}/photos` });
      pageItems = payload?.[0];
      nextToken = payload?.[1] ?? null;
    }
    if (Array.isArray(payload) && (payload.length === 0 || (pageItems == null && (albumId || typeof nextToken === 'string')))) pageItems ??= [];
    if (!Array.isArray(pageItems) || (nextToken != null && typeof nextToken !== 'string')) throw new Error('Invalid Google Photos media page');
    if (nextToken && seenTokens.has(nextToken)) throw new Error('Repeated Google Photos media page token');
    seenTokens.add(nextToken);
    page++;
    items.push(...pageItems);
    if (onPage) await onPage(page, items.length, pageItems);
    pageToken = nextToken;
  } while (pageToken);
  return items;
}

export async function batchQuotaInfo(cdp, tokens, mediaKeys) {
  const PARALLEL = 8;
  const results = [];
  for (let i = 0; i < mediaKeys.length; i += PARALLEL) {
    let chunk = mediaKeys.slice(i, i + PARALLEL);
    for (let attempt = 0; chunk.length && attempt < 3; attempt++) {
      if (attempt) await delay(250 * 2 ** (attempt - 1));
      const items = await cdp.evaluate(`
      (async () => {
        const keys = ${JSON.stringify(chunk)};
        const prefix = ${JSON.stringify(tokens.path.match(/^\/u\/\d+/)?.[0] ?? '')};
        const fetched = await Promise.all(keys.map(async key => {
          try {
            const wrapped = [[["fDcn4b", JSON.stringify([key]), null, "1"]]];
            const body = 'f.req=' + encodeURIComponent(JSON.stringify(wrapped)) + '&at=' + encodeURIComponent(${JSON.stringify(tokens.at)}) + '&';
            const params = new URLSearchParams({
              rpcids: 'fDcn4b', 'source-path': prefix + '/photo/' + key,
              'f.sid': ${JSON.stringify(tokens.fsid)}, bl: ${JSON.stringify(tokens.bl)}, pageId: 'none', rt: 'c',
            });
            const url = ${JSON.stringify(`https://photos.google.com${tokens.path}data/batchexecute?`)} + params;
            const resp = await fetch(url, { method: 'POST', credentials: 'include', headers: {'content-type': 'application/x-www-form-urlencoded;charset=UTF-8'}, body, signal: AbortSignal.timeout(15000) });
            if (!resp.ok) return null;
            const text = await resp.text();
            const line = text.split('\\n').find(l => l.includes('wrb.fr'));
            if (!line) return null;
            const payload = JSON.parse(JSON.parse(line)[0][2]);
            return payload?.[0]?.[0] === key ? payload[0] : null;
          } catch { return null; }
        }));
        return fetched.filter(Boolean);
      })()`);
      const remaining = new Set(chunk);
      for (const info of Array.isArray(items) ? items : []) if (remaining.delete(info?.[0])) results.push(info);
      chunk = [...remaining];
    }
  }
  return results;
}

export async function quotaInfo(cdp, tokens, mediaKey) {
  if (!mediaKey) return null;
  const results = await batchQuotaInfo(cdp, tokens, [mediaKey]);
  return results.find(qi => qi?.[0] === mediaKey) ?? results[0] ?? null;
}

// Discovery needs only identity, name, size, capture time and quota status. One
// bulk RPC replaces up to 100 parallel detail requests; detail is a fallback.
export async function scanQuotaInfo(cdp, tokens, mediaKeys) {
  const keys = [...new Set(mediaKeys)];
  const known = new Map();
  const fields = Array(36).fill(null);
  fields[24] = [];
  fields[35] = [];
  const prefix = tokens.path.match(/^\/u\/\d+/)?.[0] ?? '';
  for (let start = 0; start < keys.length; start += 100) {
    const chunk = keys.slice(start, start + 100);
    const pending = new Set(chunk);
    for (let attempt = 0; pending.size && attempt < 2; attempt++) {
      if (attempt) await delay(350);
      let payload;
      try {
        payload = await callRpc(cdp, 'EWgK9e', [[[[...pending].map(key => [key])], [fields]]], tokens,
          { sourcePath: `${prefix}/photos` });
      } catch { continue; }
      const rows = payload?.[0]?.[1];
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        const key = row?.[0], detail = row?.[1];
        const quota = Array.isArray(detail) ? detail.at(-1) : null;
        if (!pending.has(key) || !Array.isArray(quota) || ![0, 1, 2].includes(quota[0]) ||
            (quota[0] === 1 && (typeof detail[3] !== 'string' || !detail[3]))) continue;
        const info = [key, null, detail[3], detail[6], detail[7], detail[9]];
        info[14] = detail[18];
        info[30] = quota;
        known.set(key, info);
        pending.delete(key);
      }
    }
    if (pending.size) {
      for (const info of await batchQuotaInfo(cdp, tokens, [...pending])) {
        if ([0, 1, 2].includes(info?.[30]?.[0]) && (info[30][0] !== 1 || (typeof info[2] === 'string' && info[2]))) known.set(info[0], info);
      }
    }
  }
  return { items: keys.filter(key => known.has(key)).map(key => known.get(key)), missing: keys.filter(key => !known.has(key)).length };
}

export async function listTrashItems(cdp, tokens) {
  const prefix = tokens.path.match(/^\/u\/\d+/)?.[0] ?? '';
  const items = [];
  const seen = new Set();
  let pageToken = null;
  do {
    const data = await callRpc(cdp, 'zy0IHe', [pageToken], tokens, { sourcePath: `${prefix}/trash` });
    if (!Array.isArray(data) || (data[0] != null && !Array.isArray(data[0])) ||
        (data[1] != null && typeof data[1] !== 'string')) throw new Error('Invalid Google Photos Trash page');
    for (const row of data[0] ?? []) {
      if (typeof row?.[0] !== 'string' || typeof row?.[3] !== 'string') throw new Error('Invalid Google Photos Trash item');
      items.push(row);
    }
    pageToken = data[1] || null;
    if (pageToken && seen.has(pageToken)) throw new Error('Repeated Google Photos Trash page token');
    seen.add(pageToken);
  } while (pageToken);
  return items;
}

export async function listFavoriteItems(cdp, tokens) {
  const items = [];
  const seenTokens = new Set();
  const prefix = tokens.path.match(/^(\/u\/\d+)/)?.[0] ?? '';
  let pageToken = null;
  do {
    let result;
    for (let attempt = 0; ; attempt++) {
      try {
        result = await callRpc(cdp, 'EzkLib', ['Favorites', [[5, '8', 0, 9]], pageToken],
          tokens, { sourcePath: `${prefix}/favorites` });
        break;
      } catch (err) {
        if (attempt === 2 || !/RPC EzkLib: empty response|Failed to fetch/i.test(err.message)) throw err;
        await delay(350 * 2 ** attempt);
      }
    }
    if (Array.isArray(result) && result.length === 0) break;
    if (!Array.isArray(result?.[0]) ||
        (result[1] != null && typeof result[1] !== 'string')) {
      throw new Error('Favorites lookup: invalid page response');
    }
    for (const item of result[0]) {
      if (!Array.isArray(item) || typeof item[0] !== 'string' || !item[0] ||
          typeof item[3] !== 'string' || !item[3]) throw new Error('Favorites lookup: missing media keys');
      items.push(item);
    }
    pageToken = result[1] || null;
    if (pageToken && seenTokens.has(pageToken)) throw new Error('Favorites lookup: repeated page token');
    if (pageToken) seenTokens.add(pageToken);
  } while (pageToken);
  return items;
}

export async function favoritePhotos(cdp, tokens, dedupKeys) {
  if (!dedupKeys.length) return;
  if (dedupKeys.some(key => typeof key !== 'string' || !key)) throw new Error('Missing replacement dedup key');
  const prefix = tokens.path.match(/^(\/u\/\d+)/)?.[0] ?? '';
  const result = await cdp.evaluate(`
    (async () => {
      const data = [${JSON.stringify(dedupKeys.map(key => [null, key]))}, [1]];
      const wrapped = [[['Ftfh0', JSON.stringify(data), null, 'generic']]];
      const body = 'f.req=' + encodeURIComponent(JSON.stringify(wrapped)) + '&at=' + encodeURIComponent(${JSON.stringify(tokens.at)}) + '&';
      const params = new URLSearchParams({ rpcids: 'Ftfh0', 'source-path': ${JSON.stringify(`${prefix}/favorites`)},
        'f.sid': ${JSON.stringify(tokens.fsid)}, bl: ${JSON.stringify(tokens.bl)}, pageId: 'none', rt: 'c' });
      const response = await fetch(${JSON.stringify(`https://photos.google.com${tokens.path}data/batchexecute?`)} + params,
        { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' }, body });
      const text = await response.text();
      let acknowledged = false;
      try {
        const line = text.split('\\n').find(line => line.includes('"wrb.fr"'));
        const envelope = JSON.parse(line);
        const entry = envelope.find(row => row?.[0] === 'wrb.fr' && row?.[1] === 'Ftfh0');
        if (typeof entry?.[2] === 'string') {
          JSON.parse(entry[2]);
          acknowledged = true;
        }
      } catch {}
      return { status: response.status, ok: acknowledged && !text.includes('"er"') };
    })()`);
  if (result.status !== 200 || !result.ok) throw new Error(`Favorite restoration failed: HTTP ${result.status}`);
}

export async function archivePhoto(cdp, tokens, mediaKey) {
  const r = await cdp.evaluate(`
    (async () => {
      const d = [[[null,[1],[null,${JSON.stringify(mediaKey)}]]],null,1];
      const w = [[['w7TP3c', JSON.stringify(d), null, 'generic']]];
      const body = 'f.req=' + encodeURIComponent(JSON.stringify(w)) + '&at=' + encodeURIComponent(${JSON.stringify(tokens.at)}) + '&';
      const p = new URLSearchParams({ rpcids: 'w7TP3c', 'source-path': ${JSON.stringify(tokens.path)}, 'f.sid': ${JSON.stringify(tokens.fsid)}, bl: ${JSON.stringify(tokens.bl)}, pageId: 'none', rt: 'c' });
      const resp = await fetch(${JSON.stringify(`https://photos.google.com${tokens.path}data/batchexecute?`)} + p, {
        method: 'POST', credentials: 'include',
        headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' }, body,
      });
      const t = await resp.text();
      return { status: resp.status, hasError: t.includes('"er"') };
    })()`);
  if (r.status !== 200 || r.hasError) throw new Error(`w7TP3c status=${r.status} hasError=${r.hasError}`);
}

export async function enumerateAlbumCached(cdp, tokens, albumId) {
  if (_albumContentCache.has(albumId)) return _albumContentCache.get(albumId);
  const items = await enumerateAll(cdp, tokens, { albumId });
  _albumContentCache.set(albumId, items);
  return items;
}

export async function listAllAlbums(cdp, tokens) {
  if (_albumListCache.value) return _albumListCache.value;
  const accountMatch = tokens.path.match(/^(\/u\/\d+\/)/);
  const accountPrefix = accountMatch ? accountMatch[1] : '/';
  const albums = [];
  const albumIds = new Set();
  const pageTokens = new Set();
  let pageToken = null;
  do {
    // The /albums HTML bootstrap contains only the first page, even below 100 rows.
    const result = await callRpc(cdp, 'Z5xsfc',
      [pageToken, null, null, null, 1, null, null, 100, [2], 5], tokens,
      { sourcePath: `${accountPrefix}albums` });
    // Google may end the traversal with an empty payload rather than [[], null].
    if (Array.isArray(result) && result.length === 0) break;
    if (!Array.isArray(result?.[0]) ||
        (result[1] != null && typeof result[1] !== 'string')) {
      throw new Error('Album discovery: invalid page response');
    }
    for (const entry of result[0]) {
      if (!Array.isArray(entry)) continue;
      const albumId = entry[0];
      if (!albumId || typeof albumId !== 'string' || albumIds.has(albumId)) continue;
      const infoObj = entry.find(e => e && typeof e === 'object' && !Array.isArray(e) && e['72930366']);
      if (!infoObj) continue;
      const info = infoObj['72930366'];
      const title = typeof info?.[1] === 'string' ? info[1] : `(untitled ${albumId.slice(-6)})`;
      const count = typeof info?.[3] === 'number' ? info[3] : null;
      // info[0]: 1 = personal album, 4 = shared/collaborative album
      const isShared = info?.[0] === 4;
      albums.push({ albumId, title, count, ...(isShared ? { isShared: true } : {}) });
      albumIds.add(albumId);
    }
    pageToken = result[1] || null;
    if (pageToken && pageTokens.has(pageToken)) {
      throw new Error('Album discovery: repeated page token');
    }
    if (pageToken) pageTokens.add(pageToken);
  } while (pageToken);
  // Publish only a complete traversal; failed requests must be retried from page one.
  _albumListCache.value = albums;
  return albums;
}
