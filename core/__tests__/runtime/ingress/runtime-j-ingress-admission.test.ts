import { describe, expect, test } from 'bun:test';

import { createEmptyEnv, validateRuntimeInputAdmission } from '../../../runtime';
import { MAX_RUNTIME_J_INPUT_BYTES, MAX_RUNTIME_J_TXS_PER_JURISDICTION } from '../../../runtime/mempool/input-validation';
import type { JTx } from '../../../types/jurisdiction-runtime';
import type { RuntimeInput } from '../../../runtime/types';
import { MAX_ENTITY_FRAME_J_RANGE_BYTES } from '../../../jurisdiction/machine/range-budget';

const jurisdiction = 'Testnet';
const tx = (): JTx => ({
  type: 'debtEnforcement',
  entityId: `0x${'11'.repeat(32)}`,
  data: { tokenId: 1, maxIterations: 1n },
  timestamp: 1,
});

const env = () => {
  const value = createEmptyEnv('j-ingress-admission');
  value.infrastructure = { lifecyclePhase: 'running', loopActive: true };
  value.state.jReplicas.set(jurisdiction, {} as never);
  value.state.jReplicas.set('Testnet2', {} as never);
  value.state.jReplicas.set('Testnet3', {} as never);
  return value;
};

const input = (jInputs: RuntimeInput['jInputs']): RuntimeInput => ({
  runtimeTxs: [],
  entityInputs: [],
  jInputs,
});

describe('runtime J ingress admission', () => {
  test('bounds total and per-jurisdiction J transactions before apply', () => {
    expect(() => validateRuntimeInputAdmission(env(), input([
      { jurisdictionName: jurisdiction, jTxs: Array.from({ length: MAX_RUNTIME_J_TXS_PER_JURISDICTION }, tx) },
      { jurisdictionName: 'Testnet2', jTxs: Array.from({ length: MAX_RUNTIME_J_TXS_PER_JURISDICTION }, tx) },
      { jurisdictionName: 'Testnet3', jTxs: [tx()] },
    ]))).toThrow('Too many J transactions');

    expect(() => validateRuntimeInputAdmission(env(), input([{
      jurisdictionName: jurisdiction,
      jTxs: Array.from({ length: MAX_RUNTIME_J_TXS_PER_JURISDICTION + 1 }, tx),
    }]))).toThrow(`Too many J transactions for ${jurisdiction}`);
  });

  test('bounds encoded J bytes and rejects unknown jurisdiction', () => {
    const oversized = tx() as JTx & { padding: string };
    oversized.padding = 'x'.repeat(MAX_RUNTIME_J_INPUT_BYTES + 1);
    expect(() => validateRuntimeInputAdmission(env(), input([{
      jurisdictionName: jurisdiction,
      jTxs: [oversized],
    }]))).toThrow('J payload too large');

    expect(() => validateRuntimeInputAdmission(env(), input([{
      jurisdictionName: 'missing',
      jTxs: [tx()],
    }]))).toThrow('Unknown J jurisdiction');
  });

  test('refuses local Runtime text that the WAL cannot read back', () => {
    const named = (profileName: string): RuntimeInput => ({
      runtimeTxs: [{ type: 'importReplica', entityId: `0x${'11'.repeat(32)}`, signerId: 's', data: { profileName } } as never],
      entityInputs: [],
    });
    expect(() => validateRuntimeInputAdmission(env(), named('\uD800'))).toThrow('RUNTIME_TX_0');
    expect(() => validateRuntimeInputAdmission(env(), named('\u{1F600}'))).not.toThrow('RUNTIME_TX_0');
  });

  test('admits one maximum canonical Entity J-range plus its Runtime envelope', () => {
    expect(MAX_RUNTIME_J_INPUT_BYTES).toBeGreaterThan(MAX_ENTITY_FRAME_J_RANGE_BYTES);
    const atomicRange = tx() as JTx & { padding: string };
    atomicRange.padding = 'x'.repeat(MAX_ENTITY_FRAME_J_RANGE_BYTES);
    expect(() => validateRuntimeInputAdmission(env(), input([{
      jurisdictionName: jurisdiction,
      jTxs: [atomicRange],
    }]))).not.toThrow();
  });
});
