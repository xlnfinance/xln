import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { safeStringify } from '../../protocol/serialization';

// Sanitized evidence of the native TVM watchtower drill (`native-stand.ts --watchtower` and
// `--watchtower-restore`). A whitelist builder makes the files carry no secret, path or free text; the strict
// validator is what the preflight manifest trusts, so a hand-edited or foreign file cannot be sealed.
export const NATIVE_WATCHTOWER_SCHEMA = 'xln-native-tvm-watchtower-v1';
export const NATIVE_WATCHTOWER_FILES = { drill: 'watchtower/evidence.json', restore: 'watchtower/restore.json' } as const;

export type WatchtowerPhase = keyof typeof NATIVE_WATCHTOWER_FILES;
export type WatchtowerReceipt = Readonly<{ txid: string; blockNumber: number; energyUsageTotal: number }>;
export type WatchtowerFinalState = Readonly<{
  nonce: string;
  disputeHash: string;
  watchedReserve: string;
  counterpartyReserve: string;
  collateral: string;
}>;
export type WatchtowerEvidence = Readonly<{
  schema: typeof NATIVE_WATCHTOWER_SCHEMA;
  phase: WatchtowerPhase;
  gitHead: string;
  chainId: number;
  accountKey: string;
  lookupKey: string;
  submitted: readonly WatchtowerReceipt[];
  finalState: WatchtowerFinalState;
  towerRestartedBetweenSubmissions: boolean;
  resubmissionsAfterRestore: number;
}>;

type EvidenceInput = Readonly<{
  phase: WatchtowerPhase;
  gitHead: string;
  chainId: number;
  accountKey: string;
  lookupKey: string;
  receipts: readonly Readonly<{ txid: string; blockNumber: number; energyUsageTotal: number }>[];
  state: Readonly<{ nonce: bigint; disputeHash: string; watchedReserve: bigint; counterpartyReserve: bigint; collateral: bigint }>;
}>;

const SHA = /^[0-9a-f]{40}$/;
const HEX32 = /^0x[0-9a-f]{64}$/;
const TXID = /^[0-9a-f]{64}$/;
const DECIMAL = /^(0|[1-9][0-9]*)$/;
const KEYS = [
  'schema', 'phase', 'gitHead', 'chainId', 'accountKey', 'lookupKey', 'submitted', 'finalState',
  'towerRestartedBetweenSubmissions', 'resubmissionsAfterRestore',
].sort();
const STATE_KEYS = ['collateral', 'counterpartyReserve', 'disputeHash', 'nonce', 'watchedReserve'];
const RECEIPT_KEYS = ['blockNumber', 'energyUsageTotal', 'txid'];

export const buildWatchtowerEvidence = (input: EvidenceInput): WatchtowerEvidence => ({
  schema: NATIVE_WATCHTOWER_SCHEMA,
  phase: input.phase,
  gitHead: input.gitHead,
  chainId: input.chainId,
  accountKey: input.accountKey.toLowerCase(),
  lookupKey: input.lookupKey.toLowerCase(),
  submitted: input.receipts.map(({ txid, blockNumber, energyUsageTotal }) => ({ txid: txid.replace(/^0x/, '').toLowerCase(), blockNumber, energyUsageTotal })),
  finalState: {
    nonce: input.state.nonce.toString(),
    disputeHash: input.state.disputeHash.toLowerCase(),
    watchedReserve: input.state.watchedReserve.toString(),
    counterpartyReserve: input.state.counterpartyReserve.toString(),
    collateral: input.state.collateral.toString(),
  },
  towerRestartedBetweenSubmissions: input.phase === 'drill',
  resubmissionsAfterRestore: 0,
});

const exactKeys = (value: Record<string, unknown>, expected: readonly string[], label: string): void => {
  if (Object.keys(value).sort().join() !== expected.join()) throw new Error(`NATIVE_WATCHTOWER_EVIDENCE_KEYS:${label}`);
};

const object = (value: unknown, label: string): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`NATIVE_WATCHTOWER_EVIDENCE_INVALID:${label}`);
  return value as Record<string, unknown>;
};

const assertReceipts = (value: unknown): void => {
  if (!Array.isArray(value) || value.length < 2) throw new Error('NATIVE_WATCHTOWER_EVIDENCE_SUBMISSIONS');
  const seen = new Set<string>();
  for (const entry of value) {
    const receipt = object(entry, 'receipt');
    exactKeys(receipt, RECEIPT_KEYS, 'receipt');
    const { txid, blockNumber, energyUsageTotal } = receipt;
    if (typeof txid !== 'string' || !TXID.test(txid) || seen.has(txid)) throw new Error('NATIVE_WATCHTOWER_EVIDENCE_TXID');
    if (!Number.isSafeInteger(blockNumber) || Number(blockNumber) <= 0) throw new Error('NATIVE_WATCHTOWER_EVIDENCE_BLOCK');
    if (!Number.isSafeInteger(energyUsageTotal) || Number(energyUsageTotal) < 0) throw new Error('NATIVE_WATCHTOWER_EVIDENCE_ENERGY');
    seen.add(txid);
  }
};

/** The owner is made whole and the attacker is not paid, on a finalized account. */
const assertFinalState = (value: unknown): void => {
  const state = object(value, 'finalState');
  exactKeys(state, STATE_KEYS, 'finalState');
  const decimals = ['nonce', 'watchedReserve', 'counterpartyReserve', 'collateral'].map(key => state[key]);
  if (!decimals.every(field => typeof field === 'string' && DECIMAL.test(field))) throw new Error('NATIVE_WATCHTOWER_EVIDENCE_STATE');
  if (state['nonce'] !== (1n << 40n).toString() || state['collateral'] !== '0' || state['counterpartyReserve'] !== '0' || state['watchedReserve'] !== '1000') {
    throw new Error('NATIVE_WATCHTOWER_EVIDENCE_NOT_MADE_WHOLE');
  }
  if (state['disputeHash'] !== `0x${'0'.repeat(64)}`) throw new Error('NATIVE_WATCHTOWER_EVIDENCE_DISPUTE_OPEN');
};

export const assertWatchtowerEvidence = (value: unknown, expected: Readonly<{ phase: WatchtowerPhase; gitHead: string }>): WatchtowerEvidence => {
  const evidence = object(value, expected.phase);
  exactKeys(evidence, KEYS, expected.phase);
  if (evidence['schema'] !== NATIVE_WATCHTOWER_SCHEMA) throw new Error(`NATIVE_WATCHTOWER_EVIDENCE_SCHEMA:${expected.phase}`);
  if (evidence['phase'] !== expected.phase) throw new Error(`NATIVE_WATCHTOWER_EVIDENCE_PHASE:${expected.phase}`);
  if (typeof evidence['gitHead'] !== 'string' || !SHA.test(evidence['gitHead']) || evidence['gitHead'] !== expected.gitHead) {
    throw new Error(`NATIVE_WATCHTOWER_EVIDENCE_SHA:${expected.phase}`);
  }
  if (!Number.isSafeInteger(evidence['chainId']) || Number(evidence['chainId']) <= 0) throw new Error('NATIVE_WATCHTOWER_EVIDENCE_CHAIN');
  for (const field of ['accountKey', 'lookupKey']) {
    const text = evidence[field];
    if (typeof text !== 'string' || !(field === 'lookupKey' ? HEX32 : /^0x[0-9a-f]{128}$/).test(text)) throw new Error(`NATIVE_WATCHTOWER_EVIDENCE_FIELD:${field}`);
  }
  assertReceipts(evidence['submitted']);
  assertFinalState(evidence['finalState']);
  if (evidence['resubmissionsAfterRestore'] !== 0) throw new Error('NATIVE_WATCHTOWER_EVIDENCE_RESUBMITTED');
  if (evidence['towerRestartedBetweenSubmissions'] !== (expected.phase === 'drill')) throw new Error('NATIVE_WATCHTOWER_EVIDENCE_RESTART_FLAG');
  return evidence as unknown as WatchtowerEvidence;
};

/** Both files, from one fresh stand and one SHA, describing the same defended account and transactions. */
export const assertNativeWatchtowerEvidence = (stand: string, gitHead: string): void => {
  const read = (phase: WatchtowerPhase) =>
    assertWatchtowerEvidence(JSON.parse(readFileSync(join(stand, NATIVE_WATCHTOWER_FILES[phase]), 'utf8')), { phase, gitHead });
  const drill = read('drill');
  const restore = read('restore');
  const same = (left: unknown, right: unknown): boolean => safeStringify(left) === safeStringify(right);
  if (
    drill.chainId !== restore.chainId || drill.accountKey !== restore.accountKey || drill.lookupKey !== restore.lookupKey ||
    !same(drill.submitted, restore.submitted) || !same(drill.finalState, restore.finalState)
  ) {
    throw new Error('NATIVE_WATCHTOWER_EVIDENCE_PAIR_MISMATCH');
  }
};
