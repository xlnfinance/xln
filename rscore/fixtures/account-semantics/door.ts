import { decodeAccountInput } from '../../../core/account/validation/input-validation';
import { CROSS_J_OPENING_REFUSALS } from '../../../core/types/hash-coverage/cross-j-nested';
import type { AccountInput, AccountTx } from '../../../core/types/account';

const id = (byte: string): string => `0x${byte.repeat(32)}`;
const HUB = id('bb');
const PEER = id('aa');
const HASH = id('cd');
const HANKO = '0xabcd';
const lending = { hubEntityId: HUB, tokenId: 1, amount: 1n };
const ORDER = { offerId: 'offer', giveTokenId: 1, wantTokenId: 2, giveAmount: 5n, wantAmount: 7n };

/** One honest transaction with all its fields for every kind that a peer can send. */
const TXS: { [Type in AccountTx['type']]?: Extract<AccountTx, { type: Type }>['data'] | Extract<AccountTx, { type: Type }>['data'][] } = {
  direct_payment: {
    tokenId: 1, amount: 9n, forwardAmount: 8n, route: [HUB, id('ee')], description: 'note', fromEntityId: PEER, toEntityId: HUB,
    deliveryMode: 'trusted', trustedGatewayEntityId: HUB,
  },
  add_delta: { tokenId: 1 },
  set_credit_limit: { tokenId: 1, amount: 9n },
  request_collateral: { tokenId: 1, amount: 9n, feeTokenId: 1, feeAmount: 1n, policyVersion: 1 },
  rebalance_refund: { requestId: 'request', requestTokenId: 1, amount: 1n, reason: 'timeout' },
  rebalance_policy: { tokenId: 1, policyVersion: 1, baseFee: 1n, liquidityFeeBps: 1n, gasFee: 1n, noticePeriodSeconds: 60 },
  swap_offer: { ...ORDER, giveTokenDecimals: 6, wantTokenDecimals: 18, maxFee: 0n, minNetReceive: 7n, priceTicks: 1n, timeInForce: 0 },
  swap_cancel_request: { offerId: 'offer' },
  swap_resolve: { ...ORDER, expectedRestingGiveAmount: 5n, feeAmount: 0n, cancelRemainder: false, comment: 'filled' },
  lending_fund: { ...lending, positionId: 'position', lenderEntityId: PEER, termId: '1d', interestBps: 1 },
  lending_rate: { positionId: 'position', hubEntityId: HUB, lenderEntityId: PEER, tokenId: 1, claimHash: HASH, interestBps: 1 },
  lending_borrow_request: { ...lending, requestId: 'request', borrowerEntityId: PEER, termId: '1d', maxInterestBps: 1, maxLateMs: 1, expiresAt: 5 },
  lending_repay: { ...lending, loanId: 'loan', borrowerEntityId: PEER, claimHash: HASH },
  lending_disburse: {
    ...lending, loanId: 'loan', requestId: 'request', borrowerEntityId: PEER, termId: '1d', interestBps: 1, maxInterestBps: 1, maxLateMs: 1, lateMs: 1, expiresAt: 5,
  },
  lending_close_request: { positionId: 'position', hubEntityId: HUB, lenderEntityId: PEER },
  lending_close_payout: { ...lending, positionId: 'position', lenderEntityId: PEER },
  credit_request: { requestId: 'request', requesterEntityId: PEER, tokenId: 1, amount: 9n },
  htlc_lock: {
    lockId: HASH, hashlock: HASH, tokenId: 1, amount: 9n, timelock: 1_800_000_000_000n, revealBeforeHeight: 100, deliveryMode: 'instant',
    envelope: { version: 'xln:htlc-opaque:aes-gcm', ciphertext: 'A'.repeat(64) },
  },
  htlc_resolve: [{ lockId: HASH, outcome: 'secret', secret: id('ef') }, { lockId: HASH, outcome: 'error', reason: 'timeout' }],
  settle_transition: [
    { kind: 'upsert', revision: 1, executorIsLeft: true, previousWorkspaceHash: HASH, memo: 'note', ops: [
      { type: 'r2c', tokenId: 1, amount: 1n },
      { type: 'forgive', tokenId: 1, leftIsDebtor: true, debtIndex: 0, createdSeq: 1n },
      { type: 'rawDiff', tokenId: 1, leftDiff: 1n, rightDiff: -1n, collateralDiff: 0n, ondeltaDiff: 0n },
    ] },
    { kind: 'submit', revision: 1, workspaceHash: HASH },
    { kind: 'hanko', revision: 1, workspaceHash: HASH, settlementNonce: 1, settlementHash: HASH, settlementHanko: HANKO,
      postProof: { nonce: 2, proposerIsLeft: true, proofBodyHash: HASH, disputeHash: HASH, hanko: HANKO } },
  ],
  j_event_claim: { jHeight: 5, jBlockHash: HASH, events: [{
    type: 'AccountSettled', blockNumber: 5, blockHash: HASH, transactionHash: HASH, logIndex: 1, eventIndex: 1,
    data: { leftEntity: PEER, rightEntity: HUB, tokenId: 1, leftReserve: '1', rightReserve: '1', collateral: '1', ondelta: '-1', nonce: 1 },
  }] },
};

const envelope = {
  fromEntityId: PEER, toEntityId: HUB, watchSeed: id('ab'), domain: { chainId: 1, depositoryAddress: `0x${'ab'.repeat(20)}` },
  disputeConfig: { leftResponseSeconds: 86_400, rightResponseSeconds: 86_400 },
};
const disputeHanko = { hash: HASH, proofBodyHash: HASH, proofNonce: 1, proposerIsLeft: true, hanko: HANKO };
const ack = { height: 1, frameHash: HASH, frameHanko: HANKO, disputeHanko };
const carrying = (...accountTxs: AccountTx[]): AccountInput => ({ ...envelope, kind: 'ack_frame', ack, openingRefusal: CROSS_J_OPENING_REFUSALS[0]!, proposal: {
  frameHanko: HANKO, disputeHanko,
  frame: { height: 2, timestamp: 5, jHeight: 1, prevFrameHash: HASH, accountStateRoot: HASH, stateHash: HASH, accountTxs },
} });

type Path = readonly (string | number)[];
type Sample = Readonly<{ name: string; input: unknown; under: Path }>;
const FRAME = ['proposal', 'frame', 'accountTxs', 0, 'data'] as const;
const SAMPLES: readonly Sample[] = [
  { name: 'ack', input: { ...envelope, kind: 'ack', ack }, under: [] },
  { name: 'ack_frame', input: carrying({ type: 'add_delta', data: { tokenId: 1 } }), under: [] },
  { name: 'dispute', input: { ...envelope, kind: 'dispute', disputeHanko }, under: [] },
  { name: 'board_hanko_refresh', input: { ...envelope, kind: 'board_hanko_refresh', boardHankoRefresh: { ...ack, boardEpoch: 1 } }, under: [] },
  ...Object.entries(TXS).flatMap(([type, data]) => [data].flat().map((entry): Sample => ({
    name: type, input: carrying({ type, data: entry } as AccountTx), under: FRAME,
  }))),
];

/** What can stand in the place of an honest value. `undefined` takes the field away. */
const junkFor = (value: unknown): unknown[] => {
  if (typeof value === 'number') return [undefined, -1, 0, 1.5, 2 ** 53, 2 ** 63, 2 ** 64, '1', 1n];
  if (typeof value === 'bigint') return [undefined, -1n, 0n, 2n ** 256n, -(2n ** 256n), 1, '1'];
  if (typeof value === 'boolean') return [undefined, 1, 'true'];
  if (typeof value === 'string') return [undefined, '', 'junk', 1, ...(value.startsWith('0x') ? [`0x${value.slice(2).toUpperCase()}`, `${value}ab`, value.slice(2)] : [])];
  if (Array.isArray(value)) return [undefined, [], 'junk'];
  return [undefined, 'junk', [], { ...(value as object), extra: 1 }];
};

const at = (value: unknown, path: Path): unknown => path.reduce<unknown>((parent, key) => (parent as Record<string | number, unknown>)[key], value);
const put = (value: unknown, path: Path, next: unknown): unknown => {
  const copy = structuredClone(value);
  const parent = at(copy, path.slice(0, -1)) as Record<string | number, unknown>;
  const key = path.at(-1)!;
  if (next !== undefined) parent[key] = next;
  else if (Array.isArray(parent)) parent.splice(Number(key), 1);
  else delete parent[key];
  return copy;
};
const pathsUnder = (value: unknown, path: Path): Path[] =>
  typeof value === 'object' && value !== null ? [path, ...Object.entries(value).flatMap(([key, entry]) => pathsUnder(entry, [...path, Array.isArray(value) ? Number(key) : key]))] : [path];

const accepts = (input: unknown): boolean => {
  try {
    decodeAccountInput(input, 'DOOR');
    return true;
  } catch {
    return false;
  }
};

/** Every field that a peer writes into an Account input, each with every kind of junk: what the door lets through. */
export const executeAccountDoorVector = () => ({
  version: 1,
  canonicalSource: 'TypeScript decodeAccountInput',
  samples: SAMPLES.map(({ name, input, under }) => {
    if (!accepts(input)) throw new Error(`DOOR_SAMPLE_REFUSED:${name}`);
    return { name, input, fields: pathsUnder(at(input, under), under).filter(path => path.length > 0).map(path => ({
      path, junk: junkFor(at(input, path)).map(value => ({ ...(value === undefined ? {} : { value }), accepted: accepts(put(input, path, value)) })),
    })) };
  }),
});

/** The junk that the door lets through, as whole inputs. */
export const acceptedJunk = () => SAMPLES.flatMap(({ name, input, under }) => pathsUnder(at(input, under), under)
  .filter(path => path.length > 0)
  .flatMap(path => junkFor(at(input, path)).map(value => ({ name: `${name}.${path.join('.')}=${String(value)}`, input: put(input, path, value) })))
  .filter(row => accepts(row.input)));
