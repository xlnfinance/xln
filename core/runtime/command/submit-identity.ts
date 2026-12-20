import type { EntityReplica } from '../../entity/types';
import type { RuntimeReplica } from '../types';

/**
 * Identity lookup and failure handling shared by the two Runtime submit
 * families (J batches and EntityRegistry actions).
 *
 * Both families durably record an attempt keyed by {jurisdiction, entity,
 * signer, hash} and both persist an adapter failure string into a Runtime tx.
 * Two copies of that normalization give two chances for one family to compare
 * `0xAB…` against `0xab…`, or to persist an unbounded revert string into the
 * WAL. The rest of the two families is genuinely different policy and stays
 * separate.
 */

export const normalizeSubmitId = (value: unknown): string =>
  String(value || '').trim().toLowerCase();

export const findSubmitReplica = (
  env: RuntimeReplica,
  entityId: string,
  signerId: string,
): EntityReplica | null => {
  const entity = normalizeSubmitId(entityId);
  const signer = normalizeSubmitId(signerId);
  for (const replica of env.state.eReplicas.values()) {
    if (
      normalizeSubmitId(replica.entityId) === entity &&
      normalizeSubmitId(replica.signerId) === signer
    ) return replica;
  }
  return null;
};

/**
 * Adapter failures carry provider revert strings of unbounded length, and the
 * message reaches the WAL through a Runtime tx. Cap it at the boundary so one
 * hostile RPC response cannot inflate a durable record.
 */
export const MAX_SUBMIT_FAILURE_MESSAGE_CHARS = 4_096;

export const truncateSubmitFailureMessage = (value: unknown): string => {
  const message = String(value || 'unknown');
  const suffix = `...[truncated:${message.length}]`;
  const bounded = message.length <= MAX_SUBMIT_FAILURE_MESSAGE_CHARS
    ? message
    : message.slice(0, MAX_SUBMIT_FAILURE_MESSAGE_CHARS - suffix.length) + suffix;
  // The WAL keeps UTF-8 and replay compares the stored text. Half a surrogate
  // pair, sent by the RPC or left by the cut, would come back as U+FFFD.
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(new TextEncoder().encode(bounded));
};
