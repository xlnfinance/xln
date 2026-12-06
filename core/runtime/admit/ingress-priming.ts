import type { RuntimeReplica } from '../types';
import type { EntityInput } from '../../entity/types';
import { createStructuredLogger, logContained } from '../../support/logger';
import { cryptoPoolEnabled } from '../../protocol/crypto/crypto-pool';
import { primeInboundLayersAtIngress } from '../../books/pay/materialize-context';
import { primeProposalHankos } from '../../entity/consensus/proposal/hanko/prime-hankos';
import { requireEntityEncryptionPrivateKey } from '../../entity/auth/crypto';

/**
 * Start pool work (Hanko recovery, onion-layer decryption) for freshly queued
 * Entity inputs. The frame that consumes them then finds warm memos; without
 * a pool this is a no-op. Never throws: a missing local replica or key just
 * leaves the synchronous path to do the work.
 */
const primingLog = createStructuredLogger('runtime.ingress_priming');

type PendingPrime = { txs: NonNullable<EntityInput['entityTxs']>; env: RuntimeReplica };
const pendingByEntity = new Map<string, PendingPrime>();
let flushScheduled = false;
const FLUSH_AT_ITEMS = 512;
let pendingItems = 0;

/** One coalesced prime. A thrown prime or a thrown log stays inside this call. */
export const primeEntityIngressBestEffort = (
  entityId: string,
  txs: NonNullable<EntityInput['entityTxs']>,
  env: RuntimeReplica,
): void => {
  try {
    void primeProposalHankos(txs, env.accountAuthorityExecutionMode === 'cutover' ? 'frame' : 'frame-and-dispute');
    const replica = Array.from(env.state.eReplicas.values()).find(
      candidate => candidate.entityId.toLowerCase() === entityId,
    );
    if (!replica) return;
    primeInboundLayersAtIngress({
      state: replica.state,
      proposalTxs: txs,
      entityEncryptionPublicKey: replica.state.entityEncryptionPublicKey,
      entityEncryptionPrivateKey: requireEntityEncryptionPrivateKey(env, replica.entityId),
    });
  } catch (error) {
    // The timer must not become an uncaught exception. The frame still judges the input.
    logContained(() => primingLog.error('prime_failed', {
      entityId,
      error: error instanceof Error ? error.message : String(error),
    }));
  }
};

const flushPending = (): void => {
  flushScheduled = false;
  const batches = [...pendingByEntity];
  pendingByEntity.clear();
  pendingItems = 0;
  for (const [entityId, { txs, env }] of batches) {
    // Priming is best effort and runs from a timer: a malformed input (or a
    // missing local key) must reach the frame that judges it, never escape
    // here as an uncaught exception that exits the process.
    primeEntityIngressBestEffort(entityId, txs, env);
  }
};

/**
 * Inputs arrive one WebSocket message at a time; jobs are coalesced per
 * Entity and flushed on the next macrotask (or at FLUSH_AT_ITEMS) so the pool
 * sees a few large batches instead of thousands of one-item jobs.
 */
export const primeEntityInputsAtIngress = (env: RuntimeReplica, inputs: readonly EntityInput[]): void => {
  if (!cryptoPoolEnabled()) return;
  for (const input of inputs) {
    if (!Array.isArray(input.entityTxs) || input.entityTxs.length === 0) continue;
    const entityId = String(input.entityId || '').toLowerCase();
    const bucket = pendingByEntity.get(entityId);
    if (bucket) bucket.txs.push(...input.entityTxs);
    else pendingByEntity.set(entityId, { txs: [...input.entityTxs], env });
    pendingItems += input.entityTxs.length;
  }
  if (pendingItems >= FLUSH_AT_ITEMS) {
    flushPending();
    return;
  }
  if (!flushScheduled && pendingItems > 0) {
    flushScheduled = true;
    setTimeout(flushPending, 0);
  }
};
