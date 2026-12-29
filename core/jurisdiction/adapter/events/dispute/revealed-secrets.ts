import { ethers } from 'ethers';
import { Depository__factory } from '../../../../../jurisdictions/typechain-types';
import { DisputeEvidenceUnavailableError } from '../../../../protocol/errors/j-adapter-failure';
import type { ProofBodyStruct } from '../../../../protocol/dispute/proof-body';
import { proofBodyPayments } from '../../../../protocol/dispute/proof-payments';
import { hashHtlcSecret } from '../../../../protocol/htlc/utils';
import type { JEvent } from '../../types';

const iface = Depository__factory.createInterface();
const revealTopic = iface.getEvent('SecretRevealed').topicHash;
type RevealLog = { topics: readonly string[]; data: string };

/** The reveal registry of one Depository. */
export type SecretRegistry = {
  /** When the chain first saw the secret of each hash, in seconds, or 0. */
  revealedAt(hashes: readonly string[]): Promise<ReadonlyMap<string, bigint>>;
  /** Every reveal log of this hash from a block of that second. */
  revealLogs(hash: string, revealedAt: bigint): Promise<readonly RevealLog[]>;
};

/** The last block of the range that holds the finalization. TRON serves no state root. */
export type SecretRegistryTip = Readonly<{ height: number; hash: string; stateRoot: string | null }>;
/** The registry as this block or a descendant of it has it. Any other state must not answer. */
export type ReadSecretReveals = (hashes: readonly string[], tip: SecretRegistryTip) => Promise<ReadonlyMap<string, bigint>>;

export const secretRevealFilter = (address: string, hash: string, fromBlock?: number, toBlock?: number) => ({
  address, topics: [revealTopic, hash],
  ...(fromBlock === undefined ? {} : { fromBlock }), ...(toBlock === undefined ? {} : { toBlock }),
});

/** Nothing proves these logs, so one that cannot be read is no log. The hash proves the secret of the others. */
const readSecret = (log: Pick<ethers.Log, 'topics' | 'data'>): string | undefined => {
  try {
    const secret = String(iface.parseLog({ topics: [...log.topics], data: log.data })?.args['secret']).toLowerCase();
    return ethers.isHexString(secret, 32) ? secret : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The secrets that made the chain pay the payments of a finalized dispute.
 *
 * The chain reports each secret once, and an Entity drops the secret of a payment that it does not know. Counterexample: a
 * payer publishes the secret, then pays an accomplice through a Hub. The chain pays the accomplice out of the dispute, no
 * second event comes, and the Hub would give the payer the money back.
 *
 * A secret counts only until the deadline of its payment, as in the contract. The contract finalizes an unrevealed payment
 * only after its deadline, so a reveal that counts is older than the finalization and every validator reads the same list.
 */
export const attachRevealedSecrets = async (
  event: JEvent,
  clauseEvaluator: string | undefined,
  registry: SecretRegistry,
): Promise<JEvent> => {
  const evidence = event.disputeFinalizationEvidence;
  if (event.name !== 'DisputeFinalized' || !evidence) return event;
  if (!clauseEvaluator) throw new Error('J_DISPUTE_CLAUSE_EVALUATOR_MISSING');
  const read = <T>(answer: Promise<T>): Promise<T> => answer.catch(cause => {
    throw new DisputeEvidenceUnavailableError('J_DISPUTE_EVENT_REFERENCE_READ_FAILED', { cause });
  });
  const payments = proofBodyPayments(event.args['finalProofbody'] as ProofBodyStruct, clauseEvaluator);
  const reveals = payments.length === 0 ? undefined : await read(registry.revealedAt([...new Set(payments.map(({ hash }) => hash))]));
  const secrets = new Set<string>();
  for (const { hash, revealedUntil } of payments) {
    const revealedAt = reveals?.get(hash);
    if (revealedAt === undefined) throw new Error(`J_DISPUTE_EVENT_REVEAL_UNREAD:${hash}`);
    if (revealedAt === 0n || revealedAt > revealedUntil) continue;
    const secret = (await read(registry.revealLogs(hash, revealedAt)))
      .map(readSecret)
      .find(candidate => candidate !== undefined && hashHtlcSecret(candidate).toLowerCase() === hash);
    if (!secret) throw new DisputeEvidenceUnavailableError('J_DISPUTE_EVENT_SECRET_LOG_MISSING');
    secrets.add(secret);
  }
  return { ...event, disputeFinalizationEvidence: { ...evidence, revealedSecrets: [...secrets].sort() } };
};

/** `firstBlock` is the deployment of the stack. The blocks of one second follow each other, so two searches bound them. */
export const createRpcSecretRegistry = (
  provider: Pick<ethers.Provider, 'getBlock' | 'getLogs'>,
  revealedAt: SecretRegistry['revealedAt'],
  depository: string,
  firstBlock: number,
  finalizedAt: number,
): SecretRegistry => {
  const times = new Map<number, number>();
  const timeOf = async (height: number): Promise<number> => {
    const known = times.get(height);
    if (known !== undefined) return known;
    const block = await provider.getBlock(height);
    if (!block) throw new Error(`J_SECRET_BLOCK_MISSING:${height}`);
    times.set(height, block.timestamp);
    return block.timestamp;
  };
  /** The first block that is not older than this second, or the one after the finalization. */
  const firstBlockSince = async (second: number): Promise<number> => {
    let low = firstBlock;
    let high = finalizedAt + 1;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (await timeOf(middle) < second) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  return {
    revealedAt,
    async revealLogs(hash, revealedAt) {
      const second = Number(revealedAt);
      const from = await firstBlockSince(second);
      const to = await firstBlockSince(second + 1) - 1;
      return from > to ? [] : provider.getLogs(secretRevealFilter(depository, hash, from, to));
    },
  };
};
