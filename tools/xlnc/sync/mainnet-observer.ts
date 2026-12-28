import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getCreateAddress, Wallet } from 'ethers';
import { safeParse, safeStringify } from '../../../core/protocol/serialization';
import { exactKeys } from '../../../core/support/boundary-guards';
import { downloadDailyRoot, xlncEntry } from '../../../core/jurisdiction/adapter/kernel/xlnc-manifest';
import { readPreviousManifest, type DailyManifest } from '../../../core/jurisdiction/adapter/kernel/jurisdiction-root';
import { verifyMainnetGenesis, XLNC_MAINNET_PROFILE } from '../mainnet';
import { nodeDir, OBSERVER, type Network } from '../network';
import { fields, requireFact } from './catch-up-proof';

const profile = XLNC_MAINNET_PROFILE;
export const MAINNET_OBSERVER: Network = {
  name: 'XLNC',
  chainId: profile.chainId,
  blockPeriodSeconds: profile.blockPeriodSeconds,
  // The observer always has its own port. It is never a validator.
  validators: 1,
  rpcPort: 19454,
};

export function readInstallation(text: string, genesisText: string) {
  const installation = fields(safeParse(text));
  exactKeys(installation, ['chainId', 'genesisFileSha256', 'genesisHash', 'depository',
    'entityRegistry', 'entityRegistryDeploymentBlock', 'peers'], 'XLNC_INSTALLATION');
  const { chainId, genesisFileSha256, genesisHash, depository, entityRegistry, entityRegistryDeploymentBlock, peers } = installation;
  requireFact(chainId === profile.chainId && typeof genesisHash === 'string' && /^0x[0-9a-f]{64}$/.test(genesisHash) &&
    createHash('sha256').update(genesisText).digest('hex') === genesisFileSha256, 'INSTALLATION_GENESIS');
  const { deployer } = verifyMainnetGenesis(safeParse(genesisText));
  const at = (nonce: number) => getCreateAddress({ from: deployer, nonce }).toLowerCase();
  requireFact(typeof depository === 'string' && typeof entityRegistry === 'string' &&
    depository.toLowerCase() === at(8) && entityRegistry.toLowerCase() === at(2) &&
    typeof entityRegistryDeploymentBlock === 'number' && Number.isSafeInteger(entityRegistryDeploymentBlock) &&
    entityRegistryDeploymentBlock > 0 && entityRegistryDeploymentBlock < profile.governanceBlock, 'INSTALLATION_DEPLOYMENT');
  requireFact(Array.isArray(peers) && peers.length > 0 && peers.length <= 32 && new Set(peers).size === peers.length &&
    peers.every(peer => typeof peer === 'string' && /^enode:\/\/[0-9a-f]{128}@[a-z0-9.-]+:[1-9]\d{0,4}$/.test(peer)
      && Number(peer.split(':').at(-1)) <= 65535), 'INSTALLATION_PEERS');
  return { chainId, genesisHash, depository, entityRegistry, entityRegistryDeploymentBlock, peers };
}

/** Missing days are allowed after a long absence. Never accept an older height, a changed same-day root
 * or a broken link between adjacent days. The authority for a gap is the freshly fetched site document. */
export function requireSuccessor(previous: DailyManifest, next: DailyManifest) {
  if (previous.root === next.root) return;
  const day = (m: DailyManifest) => Math.floor(Date.parse(m.generatedAt) / 86_400_000);
  const gap = day(next) - day(previous);
  requireFact(gap > 0 && (gap > 1 || previous.root === next.previousRoot), 'ROOT_CONTINUITY');
}

export async function prepareMainnetObserver(root: string, signal: AbortSignal) {
  requireFact(!existsSync(join(root, 'network/identity')), 'INSTALLATION_MIXED_NETWORKS');
  const file = join(root, 'network/observer.json');
  const config = readInstallation(await readFile(file, 'utf8'), await readFile(join(root, 'network/genesis.json'), 'utf8'));
  const manifest = await downloadDailyRoot(signal);
  const pin = xlncEntry(manifest, config);
  requireFact(pin.genesisHash === config.genesisHash, 'INSTALLATION_WRONG_GENESIS');
  const dir = nodeDir(root, OBSERVER);
  const accepted = join(dir, 'daily-root.json');
  if (existsSync(accepted)) {
    const previous = readPreviousManifest(await readFile(accepted, 'utf8'), Date.now());
    requireSuccessor(previous, manifest);
    const prior = xlncEntry(previous, config);
    requireFact(prior.genesisHash === pin.genesisHash && (previous.root === manifest.root ||
      (prior.number < pin.number && prior.timestamp < pin.timestamp)), 'ROOT_ROLLBACK');
  }
  if (!existsSync(dir)) {
    const staging = dir + '.installing';
    await mkdir(staging, { mode: 0o700 });
    const save = (name: string, value: string) => writeFile(join(staging, name), value, { mode: 0o600, flag: 'wx' });
    const peers = safeStringify(config.peers);
    await save('key', Wallet.createRandom().privateKey);
    await save('static-nodes.json', peers);
    await save('permissions_config.toml', 'nodes-allowlist=' + peers + '\n');
    await save('mainnet-genesis', pin.genesisHash);
    await rename(staging, dir);
  }
  requireFact(await readFile(join(dir, 'mainnet-genesis'), 'utf8') === pin.genesisHash, 'OBSERVER_WRONG_DIRECTORY');
  return {
    pin,
    async accept() {
      await writeFile(accepted + '.next', safeStringify(manifest), { mode: 0o600, flag: 'wx' });
      await rename(accepted + '.next', accepted);
    },
  };
}
