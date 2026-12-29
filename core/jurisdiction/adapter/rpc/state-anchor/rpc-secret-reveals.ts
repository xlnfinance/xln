import { ethers } from 'ethers';
import type { ReadSecretReveals } from '../../events/dispute/revealed-secrets';
import { assertBlockHashInAnchorHistory } from './rpc-debt-provenance';
import { verifyLatestHeaderAnchor } from './rpc-header-hash';
import { readVerifiedGetProof } from './rpc-state-proof';
import { depositorySecretRevealSlot } from './rpc-storage-slots';

const EMPTY_CODE_HASH = ethers.keccak256('0x').toLowerCase();
/** A node that keeps no history still proves the state of its newest 128 blocks. */
const RECENT_STATES = 64;

/**
 * The reveal registry, proven under the last block of the range that holds the finalization.
 *
 * Invariant: "never revealed" is believed only from a block that descends from the finalization, for an address that holds
 * a contract. Counterexample: the newest block of another branch of the same height does not have the reveal yet, and an
 * address without code proves zero for every slot. Both would make the Hub return money that it has paid.
 */
export const createProvenSecretReveals = (
  provider: Pick<ethers.JsonRpcProvider, 'send'>, chainId: number, depository: () => string,
): ReadSecretReveals => async (hashes, tip) => {
  const prove = async (stateRoot: string, height: number): Promise<ReadonlyMap<string, bigint>> => {
    const { account, storage } = await readVerifiedGetProof(
      (method, params) => provider.send(method, params), stateRoot, depository(), hashes.map(depositorySecretRevealSlot), height,
    );
    if (!account || account.codeHash.toLowerCase() === EMPTY_CODE_HASH) throw new Error('J_SECRET_REGISTRY_CONTRACT_MISSING');
    return new Map(hashes.map(hash => {
      const revealedAt = storage.get(depositorySecretRevealSlot(hash));
      if (revealedAt === undefined) throw new Error(`J_SECRET_REGISTRY_PROOF_MISSING:${hash}`);
      return [hash, revealedAt];
    }));
  };
  if (!tip.stateRoot) throw new Error('J_SECRET_REGISTRY_STATE_ROOT_MISSING');
  try {
    return await prove(tip.stateRoot, tip.height);
  } catch (error) {
    if (error instanceof Error && /^(STATE_PROOF_|J_SECRET_REGISTRY_)/.test(error.message)) throw error;
    // The registry never changes a time that it holds, so a node that dropped this old state may prove its newest one.
    // That state itself must record the old block as its ancestor. It keeps 8191 blocks, and a longer pause needs a node
    // with full history.
    const head = verifyLatestHeaderAnchor(await provider.send('eth_getBlockByNumber', ['latest', false]), chainId);
    if (head.blockNumber - tip.height <= RECENT_STATES) throw error;
    await assertBlockHashInAnchorHistory((method, params) => provider.send(method, params), { ...head, chainId }, tip.height, tip.hash);
    return prove(head.stateRoot, head.blockNumber);
  }
};
