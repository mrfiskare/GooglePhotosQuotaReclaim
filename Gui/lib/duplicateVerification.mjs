import path from 'node:path';
import { batchQuotaInfo } from './rpc.mjs';
import { checkedDownloadBytes } from './downloadFiles.mjs';

function uploadIdentity(item) {
  // Only immutable automatic downloads provide content evidence. Never infer
  // duplicates from filenames, dates, perceptual similarity, or cloud dedup IDs.
  if (!item.automaticDownload || !item.reuploadComplete || !item.trashedAt ||
      !item.pushedAs || item.motionKind || item.metadataError) return null;
  const file = item.downloadFiles?.find(file => file.path === item.downloadedAs);
  if (!file || !/^[a-f0-9]{64}$/.test(file.sha256) || !(file.size > 0)) return null;
  return JSON.stringify([
    file.sha256, file.size, path.extname(item.downloadedAs).toLowerCase(),
    // Archive and favorite state must agree: a shared replacement cannot have
    // conflicting archive states. Album memberships remain separate records.
    Boolean(item.isArchived), Boolean(item.isFavorite), Boolean(item.metadataAppliedAt),
    ...['captureTime', 'captureOffsetMs', 'latitude', 'longitude'].map(key => item[key] ?? null),
  ]);
}

export async function verifyIdenticalDuplicates(cdp, tokens, items, cloudRows) {
  const groups = new Map();
  for (const item of items) {
    const identity = uploadIdentity(item);
    if (!identity) continue;
    if (!groups.has(identity)) groups.set(identity, []);
    groups.get(identity).push(item);
  }
  const cloud = new Map(cloudRows.filter(row => row?.[0] && row?.[3]).map(row => [row[0], row]));
  const candidates = [];
  const checked = new Map();
  const intact = async item => {
    if (!checked.has(item)) checked.set(item, await checkedDownloadBytes(item) > 0);
    return checked.get(item);
  };
  for (const group of groups.values()) {
    const pending = group.filter(item => item.verified !== true);
    if (!pending.length) continue;
    const originals = new Set(group.map(item => item.mediaKey));
    const peers = group.filter(item => item.verified === true && !item.duplicateOf &&
      item.newMediaKey && !originals.has(item.newMediaKey) && cloud.has(item.newMediaKey));
    for (const item of pending) {
      if (!await intact(item)) continue;
      for (const peer of peers) {
        if (await intact(peer)) candidates.push({ item, peer });
      }
    }
  }
  if (!candidates.length) return [];
  const keys = [...new Set(candidates.map(({ peer }) => peer.newMediaKey))];
  const infos = new Map((await batchQuotaInfo(cdp, tokens, keys)).map(info => [info?.[0], info]));
  const resolved = [];
  for (const { item, peer } of candidates) {
    if (item.verified === true) continue;
    const info = infos.get(peer.newMediaKey);
    // A previous verified flag is not sufficient. Confirm today's replacement
    // by exact pushed filename, current quota, and presence outside Trash.
    if (![0, 2].includes(info?.[30]?.[0]) ||
        typeof info?.[2] !== 'string' || info[2].toLowerCase() !== peer.pushedAs.toLowerCase()) continue;
    item.verified = true;
    item.verifiedAt = new Date().toISOString();
    item.newMediaKey = peer.newMediaKey;
    item.newDedupKey = cloud.get(peer.newMediaKey)[3];
    item.verificationMethod = 'identical-file';
    item.duplicateOf = peer.mediaKey;
    delete item.verifyNote;
    resolved.push(item);
  }
  return resolved;
}
