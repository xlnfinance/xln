import type { EntityTx } from '../../types/entity-tx';

const assertOwnKeysNoSecret = (obj: object, stack: Set<unknown>): void => {
  for (const key of Reflect.ownKeys(obj)) {
    if (key === 'secret') throw new Error('HTLC_PAYMENT_SECRET_CONSENSUS_FORBIDDEN');
    const descriptor = Object.getOwnPropertyDescriptor(obj, key);
    if (!descriptor || !('value' in descriptor)) {
      throw new Error('HTLC_PAYMENT_CONSENSUS_ACCESSOR_FORBIDDEN');
    }
    assertNoSecretFields(descriptor.value, stack);
  }
};

const assertPrototypeChainNoSecret = (value: object): void => {
  let proto = Object.getPrototypeOf(value);
  while (
    proto &&
    proto !== Object.prototype &&
    proto !== Array.prototype &&
    proto !== Map.prototype &&
    proto !== Set.prototype
  ) {
    if (Object.prototype.hasOwnProperty.call(proto, 'secret')) {
      throw new Error('HTLC_PAYMENT_SECRET_CONSENSUS_FORBIDDEN');
    }
    proto = Object.getPrototypeOf(proto);
  }
};

const assertNoSecretFields = (value: unknown, stack: Set<unknown>): void => {
  if (!value || typeof value !== 'object') return;
  if (stack.has(value)) throw new Error('HTLC_PAYMENT_CONSENSUS_TX_CYCLE');
  stack.add(value);
  try {
    assertPrototypeChainNoSecret(value);
    if (value instanceof Map) {
      for (const [key, entry] of value.entries()) {
        if (key === 'secret') throw new Error('HTLC_PAYMENT_SECRET_CONSENSUS_FORBIDDEN');
        assertNoSecretFields(key, stack);
        assertNoSecretFields(entry, stack);
      }
    } else if (value instanceof Set) {
      for (const entry of value.values()) assertNoSecretFields(entry, stack);
    }
    assertOwnKeysNoSecret(value, stack);
  } finally {
    stack.delete(value);
  }
};

const assertTxBatch = (value: unknown, stack: Set<unknown>): void => {
  if (!Array.isArray(value)) return;
  if (stack.has(value)) throw new Error('HTLC_PAYMENT_CONSENSUS_TX_CYCLE');
  stack.add(value);
  try {
    for (const candidate of value) {
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
      const tx = candidate as EntityTx;
      const data = tx.data as unknown;
      if (tx.type === 'htlcPayment') {
        assertNoSecretFields(data, stack);
        continue;
      }
      if (!data || typeof data !== 'object') continue;
      if (tx.type === 'entityCommand') {
        assertTxBatch((data as { txs?: unknown }).txs, stack);
        continue;
      }
      if (tx.type === 'propose') {
        const action = (data as { action?: unknown }).action;
        if (action && typeof action === 'object' && (action as { type?: unknown }).type === 'entity_transaction') {
          const actionData = (action as { data?: unknown }).data;
          if (actionData && typeof actionData === 'object') {
            assertTxBatch((actionData as { txs?: unknown }).txs, stack);
          }
        }
      }
    }
  } finally {
    stack.delete(value);
  }
};

/**
 * The proposer alone knows the preimage before delivery. Consensus commits the
 * public hashlock and exact opaque ciphertext. Plaintext first enters the
 * bilateral Account transaction authored by the final recipient.
 */
export const assertNoConsensusVisibleHtlcPaymentSecrets = (
  txs: readonly EntityTx[],
): void => assertTxBatch(txs, new Set());
