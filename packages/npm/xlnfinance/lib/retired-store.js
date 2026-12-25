import { existsSync, readFileSync, renameSync } from 'node:fs';

/** The daemon appends every start to one log, and only the last start describes the store as it is now. */
const lastStartLog = (paths, metadata) =>
  Number.isSafeInteger(metadata?.logStart) && existsSync(paths.log)
    ? readFileSync(paths.log).subarray(metadata.logStart).toString('utf8')
    : '';

/** A running testnet still names its contracts: missing code there is a fault of its server, not a reset. */
const lostContractsOfOldTestnet = (network, log) => {
  const published = JSON.stringify(network).toLowerCase();
  return log.split('\n').some(line => {
    if (!line.includes('jadapter.restore_failed')) return false;
    const chain = /"name":"([^"]+)"/.exec(line)?.[1] ?? '';
    const depository = /fromReplica contract addresses have no code on chain: .*?depository=(0x[0-9a-fA-F]{40})/.exec(line)?.[1];
    return Object.hasOwn(network.jurisdictions, chain) && depository !== undefined
      && !published.includes(depository.toLowerCase());
  });
};

/**
 * Whether the last start failed because the public testnet was started anew after this store was written.
 * Only a network whose server calls it a testnet without value counts, and a store that is newer than
 * this program never does: that one needs a newer program.
 */
export const isRetiredTestnetStore = (paths, metadata) => {
  if (paths.mode !== 'testnet' || metadata?.ephemeralTestnet !== true || !existsSync(paths.database)) return false;
  const log = lastStartLog(paths, metadata);
  const network = JSON.parse(readFileSync(paths.jurisdictions, 'utf8'));
  const schema = /STORAGE_SCHEMA_MISMATCH:stored=(\d+):current=(\d+)/.exec(log);
  // A program that is ahead of the network does not make a store old: the testnet still runs with this format.
  return schema
    ? Number(schema[1]) < Math.min(Number(schema[2]), Number(network.storageSchemaVersion))
    : lostContractsOfOldTestnet(network, log);
};

/** Why this program could not open the store, or nothing. The store is as it was: a start writes only after it was read. */
export const refusedStoreReason = (paths, metadata) => {
  const log = lastStartLog(paths, metadata);
  if (log.includes('recovery.frame.failed')) {
    return 'The node did not end with a normal stop, and only the version that wrote them can repeat its last steps. '
      + 'Start that version, stop it, then start this one again.';
  }
  if (log.includes('STORAGE_RESTORE_REPLAY_HASH_MISMATCH')) {
    return 'It computes another checksum of the last saved state. Either it is another version than the one that saved it, '
      + 'or the store is damaged.';
  }
  const schema = /STORAGE_SCHEMA_MISMATCH:stored=(\d+):current=(\d+)/.exec(log);
  if (!schema) return undefined;
  return Number(schema[1]) > Number(schema[2])
    ? 'The store was written by a newer version of xln.'
    : 'This version keeps its store in another format and cannot open the store of an older version.';
};

/** The words with which the last start refused the published contracts, or nothing. */
export const refusedStackReason = (paths, metadata) => {
  const log = lastStartLog(paths, metadata);
  return /PUBLISHED_STACK_REFUSED:([^"\n]+)/.exec(log)?.[1]
    ?? (/PREDEPLOYED_CONTRACT_CODE_MISSING|fromReplica contract addresses have no code/.test(log)
      ? 'There are no contracts at the published addresses.'
      : /J_STACK_(ENTITY_REGISTRY|SHARE_DEPOSITORY)_MISMATCH/.test(log)
        ? 'The published contracts do not belong together.'
        : undefined);
};

/** Renames the store beside the new one. Keys and settings lie outside of it and stay in use. */
export const setRetiredStoreAside = (paths, metadata, now = new Date()) => {
  if (!isRetiredTestnetStore(paths, metadata)) {
    throw new Error(
      'Nothing was changed. The last start of this node did not find a store of an old testnet. '
      + 'Start the node first: it says when its store is too old.',
    );
  }
  const aside = `${paths.database}-old-testnet-${now.toISOString().replaceAll(':', '-')}`;
  renameSync(paths.database, aside);
  return aside;
};
