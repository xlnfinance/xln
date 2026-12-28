/** Which Runtimes a local stand ran, where each keeps its journal, and the keys it signs with. */

import { existsSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../account/crypto';
import { CUSTODY_SIGNER_LABEL } from '../../../../custody/identity/pin';
import { crossLoadSignerLabels, deriveManagedSignerSeed, deriveMeshChildSeed } from '../../../node/orchestrator/mesh/mesh-seeds';
import { deriveRuntimeIdFromSeed } from '../../../node/storage/runtime-db-path';
import type { RuntimeReplica } from '../../../runtime/types';
import { deriveLoadLaneSeeds } from '../hlt/lanes/worker-lanes';

export type StandSigner = { seed: string; label: string };
export type StandRuntime = {
  /** Short public name: h1, mm, custody, user-0007. */
  name: string;
  runtimeId: string;
  /** Folder that holds `<runtimeId>-wal`. */
  dbRoot: string;
  seed: string;
  signers: readonly StandSigner[];
  /** Hubs and makers keep one more signer per network, labelled `<label>:<network>`. */
  perNetwork: boolean;
  /** A maker quotes each token pair from an Entity of its own, labelled `…:pair:<n>` from the second on. */
  pairs: number;
};

const MAX_LOAD_USERS = 1_000;
const MAX_MAKER_PAIRS = 12;
const MAX_CROSS_SWAPS = 16;

const candidates = (meshRootSeed: string): Array<Omit<StandRuntime, 'runtimeId' | 'dbRoot'>> => {
  const mesh = (name: string, label: string, pairs = 1): Omit<StandRuntime, 'runtimeId' | 'dbRoot'> => {
    const seed = deriveMeshChildSeed(meshRootSeed, `runtime:${name}`);
    return { name, seed, signers: [{ seed, label }], perNetwork: true, pairs };
  };
  const custodySeed = deriveMeshChildSeed(meshRootSeed, 'runtime:custody');
  return [
    ...['h1', 'h2', 'h3'].map((name) => mesh(name, `${name}-hub`)),
    mesh('mm', 'mm-1', MAX_MAKER_PAIRS),
    // Custody and the load users keep the signer's seed apart from the Runtime's own.
    {
      name: 'custody',
      seed: `${custodySeed}:runtime`,
      // A cross-network load opens its two wallets, one per network, inside custody's Runtime.
      signers: [
        { seed: custodySeed, label: CUSTODY_SIGNER_LABEL },
        ...Array.from({ length: MAX_CROSS_SWAPS }, (_, index) => crossLoadSignerLabels(index)).flat()
          .map((label) => ({ seed: deriveManagedSignerSeed(custodySeed, label), label })),
      ],
      perNetwork: true,
      pairs: 1,
    },
    ...deriveLoadLaneSeeds(meshRootSeed, MAX_LOAD_USERS).map((seed, index) => ({
      name: `user-${String(index + 1).padStart(4, '0')}`,
      seed: `${seed}:runtime`,
      signers: [{ seed, label: 'owner' }],
      perNetwork: false,
      pairs: 1,
    })),
  ];
};

const WAL_FOLDER = /^(0x[0-9a-f]{40})-wal$/;

/** Every `<runtimeId>-wal` folder under the stand, by Runtime id. */
const journalFolders = (root: string): Map<string, string> => {
  const found = new Map<string, string>();
  const visit = (folder: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const runtimeId = WAL_FOLDER.exec(entry.name)?.[1];
      if (!runtimeId) { visit(join(folder, entry.name)); continue; }
      const other = found.get(runtimeId);
      if (other) throw new Error(`STAND_JOURNAL_DUPLICATE:${runtimeId}:${relative(root, other)}:${relative(root, folder)}`);
      found.set(runtimeId, folder);
    }
  };
  if (existsSync(root)) visit(root);
  return found;
};

export const findStandRuntimes = (workDir: string, meshRootSeed: string): StandRuntime[] => {
  const folders = journalFolders(join(workDir, 'prod-mesh'));
  const runtimes = candidates(meshRootSeed).flatMap((candidate) => {
    const runtimeId = deriveRuntimeIdFromSeed(candidate.seed);
    const dbRoot = folders.get(runtimeId);
    folders.delete(runtimeId);
    return dbRoot ? [{ ...candidate, runtimeId, dbRoot }] : [];
  });
  if (folders.size > 0) throw new Error(`STAND_JOURNAL_OWNER_UNKNOWN:${[...folders.keys()].join(',')}`);
  if (runtimes.length === 0) throw new Error(`STAND_JOURNALS_MISSING:${workDir}`);
  return runtimes;
};

/** Replay signs again what the Runtime signed, so it needs exactly the keys of its own Entities. */
export const registerStandSigners = (env: RuntimeReplica, runtime: StandRuntime): void => {
  const networks = runtime.perNetwork ? [...env.state.jReplicas.keys()] : [];
  for (const { seed, label } of runtime.signers) {
    const bases = [label, ...networks.map((network) => `${label}:${network}`)];
    for (const full of bases.flatMap((base) => Array.from({ length: runtime.pairs }, (_, pair) => pair === 0 ? base : `${base}:pair:${pair + 1}`))) {
      registerSignerKey(runtime.seed, deriveSignerAddressSync(seed, full).toLowerCase(), deriveSignerKeySync(seed, full));
    }
  }
};
