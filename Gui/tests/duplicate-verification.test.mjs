import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describeDownload } from '../lib/downloadFiles.mjs';
import { verifyIdenticalDuplicates } from '../lib/duplicateVerification.mjs';

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gphotos-duplicate-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const items = [];
  for (const id of ['pending', 'peer']) {
    const file = path.join(dir, `${id}.jpg`);
    await fs.writeFile(file, 'identical original photo bytes');
    items.push({ mediaKey: id, filename: 'photo.jpg', pushedAs: `${id}.jpg`, downloadedAs: file,
      downloadFiles: [await describeDownload(file)], automaticDownload: true, reuploadComplete: true,
      trashedAt: 'before', metadataAppliedAt: 'before', captureTime: 123000, captureOffsetMs: 3600000,
      albums: [{ albumId: id }], consumesQuota: true });
  }
  items[1].verified = true;
  items[1].newMediaKey = 'replacement';
  const info = ['replacement', null, 'peer.jpg'];
  info[30] = [2];
  let requests = 0;
  const cdp = { async evaluate(expression) {
    requests++;
    assert.match(expression, /fDcn4b/);
    assert.match(expression, /replacement/);
    return [info];
  } };
  return { items, info, cdp, cloud: [['replacement', null, null, 'replacement-dedup']], requests: () => requests };
}

test('identical originals share only a freshly confirmed replacement and keep independent recovery state', async t => {
  const f = await fixture(t);
  const before = await Promise.all(f.items.map(i => fs.readFile(i.downloadedAs)));
  const result = await verifyIdenticalDuplicates(f.cdp, { path: '/' }, f.items, f.cloud);
  assert.deepEqual(result, [f.items[0]]);
  assert.equal(f.requests(), 1);
  const item = f.items[0];
  assert.equal(item.newMediaKey, 'replacement');
  assert.equal(item.newDedupKey, 'replacement-dedup');
  assert.equal(item.verificationMethod, 'identical-file');
  assert.equal(item.duplicateOf, 'peer');
  assert.equal(item.verified, true);
  assert.equal(f.items.length, 2);
  assert.deepEqual(f.items.map(i => i.albums[0].albumId), ['pending', 'peer']);
  assert.deepEqual(await Promise.all(f.items.map(i => fs.readFile(i.downloadedAs))), before);
});

for (const [label, change] of [
  ['different pixels despite equal names', async f => {
    await fs.writeFile(f.items[0].downloadedAs, 'different photo bytes');
    f.items[0].downloadFiles = [await describeDownload(f.items[0].downloadedAs)];
  }],
  ['tampered pending file', f => fs.writeFile(f.items[0].downloadedAs, 'damaged original photo bytes')],
  ['missing peer file', f => fs.unlink(f.items[1].downloadedAs)],
  ['different capture time', f => { f.items[0].captureTime++; }],
  ['different GPS', f => { f.items[0].latitude = 1; }],
  ['different archive state', f => { f.items[0].isArchived = true; }],
  ['different favorite state', f => { f.items[0].isFavorite = true; }],
  ['different metadata processing', f => { delete f.items[0].metadataAppliedAt; }],
  ['metadata write failure', f => { f.items[1].metadataError = 'write failed'; }],
  ['motion photo', f => { f.items[0].motionKind = 'native-motion-jpeg'; }],
  ['legacy record with no hash', f => { delete f.items[0].downloadFiles; }],
  ['unverified peer', f => { delete f.items[1].verified; }],
  ['duplicate chain', f => { f.items[1].duplicateOf = 'older-record'; }],
  ['original mistaken for replacement', f => { f.items[1].newMediaKey = 'pending'; f.cloud[0][0] = 'pending'; }],
  ['replacement absent outside Trash', f => { f.cloud.length = 0; }],
  ['replacement now charged', f => { f.info[30] = [1]; }],
  ['replacement quota unknown', f => { f.info[30] = [null]; }],
  ['replacement filename changed', f => { f.info[2] = 'unrelated.jpg'; }],
]) {
  test(`duplicate verification rejects ${label}`, async t => {
    const f = await fixture(t);
    await change(f);
    assert.deepEqual(await verifyIdenticalDuplicates(f.cdp, { path: '/' }, f.items, f.cloud), []);
    assert.equal(f.items[0].verified, undefined);
    assert.equal(f.items[0].newMediaKey, undefined);
  });
}
