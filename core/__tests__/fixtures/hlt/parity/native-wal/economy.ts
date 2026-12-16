/** Independent audit of the full-fill, uniform-price same-J peer workload. */
import { accountInputProposal } from '../../../../../account/consensus/flush';
import { assertAccountFrameHash } from '../../../../../account/consensus/frame/hash';
import { deriveDelta } from '../../../../../account/utils';
import { MAX_SWAP_FILL_RATIO } from '../../../../../books/swap/swap-execution';
import { isLeftEntity } from '../../../../../protocol/identity/entity-id';
import { deriveTransferOffdeltaChange } from '../../../../../protocol/transform/delta-movement';
import type { AccountFrame, AccountReplica, AccountTx, Delta } from '../../../../../types/account';
import type { EntityTx } from '../../../../../types/entity-tx';

type Offer = Extract<AccountTx, { type: 'swap_offer' }>['data'];
type Fill = Extract<AccountTx, { type: 'swap_resolve' }>['data'];
type Balances = Map<number, Delta>;
type Proposal = Readonly<{ frame: AccountFrame; origin: 'hub' | 'trader' }>;
type Point = Readonly<{ hash: string; height: number; balances: Balances }>;
type Cohort = Readonly<{
  plan: Readonly<{ hubEntityId: string; counterpartyEntityIds: readonly string[] }>;
  baseline: Readonly<{ height: number }>;
  endpoint: Readonly<{ height: number }>;
  rounds: number;
  submitted: number;
}>;

function checkpoint(account: AccountReplica | undefined, hub: string, trader: string): Point {
  const left = isLeftEntity(trader, hub);
  if (!account || account.state.leftEntity !== (left ? trader : hub) ||
      account.state.rightEntity !== (left ? hub : trader) ||
      account.currentHeight !== account.currentFrame.height || account.state.swapOffers.size !== 0) {
    throw new Error('NATIVE_WAL_TRADER_CHECKPOINT');
  }
  const balances: Balances = new Map();
  for (const [id, delta] of account.state.deltas) balances.set(id, { ...delta });
  return { height: account.currentHeight, hash: account.currentFrame.stateHash, balances };
}

function add(map: Map<number, bigint>, id: number, amount: bigint) {
  map.set(id, (map.get(id) ?? 0n) + amount);
}

function checkFill(offer: Offer, fill: Fill): bigint {
  const fee = fill.feeAmount ?? 0n;
  if (offer.crossJurisdiction || offer.giveTokenId === offer.wantTokenId ||
      offer.giveAmount <= 0n || offer.wantAmount <= 0n ||
      fill.restingGiveTokenId !== offer.giveTokenId || fill.restingWantTokenId !== offer.wantTokenId ||
      fill.fillRatio !== MAX_SWAP_FILL_RATIO || !fill.cancelRemainder ||
      fill.fillNumerator === undefined || fill.fillNumerator <= 0n || fill.fillDenominator !== fill.fillNumerator ||
      fill.executionGiveAmount !== offer.giveAmount || fill.executionWantAmount !== offer.wantAmount ||
      fee < 0n || fee > offer.maxFee || offer.wantAmount - fee < offer.minNetReceive ||
      (fee > 0n && fill.feeTokenId !== offer.wantTokenId)) {
    throw new Error('NATIVE_WAL_FULL_FILL');
  }
  return fee;
}

// Read backwards from the actual bilateral endpoint. A superseded proposal
// at the same height cannot contribute any amounts or admission evidence.
function committedFrames(before: Point, after: Point, candidates: ReadonlyMap<string, Proposal>) {
  const selected: Proposal[] = [];
  let hash = after.hash;
  for (let height = after.height; height > before.height; height--) {
    const proposal = candidates.get(hash);
    if (!proposal || proposal.frame.height !== height || proposal.frame.stateHash !== hash) {
      throw new Error('NATIVE_WAL_ACCOUNT_CHAIN');
    }
    selected.push(proposal);
    hash = proposal.frame.prevFrameHash;
  }
  if (after.height < before.height || hash !== before.hash) throw new Error('NATIVE_WAL_ACCOUNT_PARENT');
  return selected.reverse();
}

function checkBalances(before: Balances, after: Balances, changes: Map<number, bigint>, traderLeft: boolean) {
  for (const token of new Set([...before.keys(), ...after.keys(), ...changes.keys()])) {
    const start = before.get(token);
    const end = after.get(token);
    if (!start || !end || start.collateral !== end.collateral || start.ondelta !== end.ondelta ||
        start.leftHold !== end.leftHold || start.rightHold !== end.rightHold ||
        deriveDelta(end, traderLeft).delta - deriveDelta(start, traderLeft).delta !== (changes.get(token) ?? 0n)) {
      throw new Error('NATIVE_WAL_ACCOUNT_BALANCE');
    }
  }
}

export function proveAccountExecution(
  before: Point, after: Point, candidates: ReadonlyMap<string, Proposal>, traderLeft: boolean,
) {
  const placed = new Set<string>();
  const open = new Map<string, Offer>();
  const changes = new Map<number, bigint>();
  const gross = new Map<number, bigint>();
  const fees = new Map<number, bigint>();
  for (const { frame, origin } of committedFrames(before, after, candidates)) {
    for (const tx of frame.accountTxs) {
      if (tx.type === 'swap_offer') {
        const offer = tx.data;
        if (origin !== 'trader' || placed.has(offer.offerId)) throw new Error('NATIVE_WAL_DUPLICATE_OFFER');
        placed.add(offer.offerId);
        open.set(offer.offerId, offer);
      } else if (tx.type === 'swap_resolve') {
        const offer = open.get(tx.data.offerId);
        if (origin !== 'hub' || !offer) throw new Error('NATIVE_WAL_UNPAIRED_RESOLVE');
        const fee = checkFill(offer, tx.data);
        open.delete(offer.offerId);
        add(changes, offer.giveTokenId, deriveTransferOffdeltaChange(traderLeft, offer.giveAmount));
        add(changes, offer.wantTokenId, deriveTransferOffdeltaChange(!traderLeft, offer.wantAmount - fee));
        add(gross, offer.giveTokenId, offer.giveAmount);
        add(gross, offer.wantTokenId, -offer.wantAmount);
        add(fees, offer.wantTokenId, fee);
      } else if (tx.type === 'swap_cancel_request') {
        throw new Error('NATIVE_WAL_UNEXPECTED_CANCEL');
      }
    }
  }
  if (open.size) throw new Error('NATIVE_WAL_UNFILLED_OFFER');
  checkBalances(before.balances, after.balances, changes, traderLeft);
  return { placed, gross, fees };
}

export function observeTrades(proof: Cohort) {
  const { hubEntityId: hub, counterpartyEntityIds: traders } = proof.plan;
  const candidates = new Map<string, Map<string, Proposal>>();
  const starts = new Map<string, Point>();
  const offers = new Map<string, ReadonlySet<string>>();
  const all = new Set<string>();
  const gross = new Map<number, bigint>();
  const fees = new Map<number, bigint>();
  let duplicateDeliveries = 0;
  for (const trader of traders) candidates.set(trader, new Map());

  function record(height: number, txs: readonly EntityTx[], origin: Proposal['origin']) {
    for (const tx of txs) {
      if (tx.type !== 'accountInput') continue;
      const input = tx.data;
      const trader = origin === 'hub' ? input.toEntityId : input.fromEntityId;
      const frames = candidates.get(trader);
      const frame = accountInputProposal(input)?.frame;
      if (!frames || !frame) continue;
      if ((origin === 'hub' ? input.fromEntityId : input.toEntityId) !== hub) {
        throw new Error('NATIVE_WAL_ACCOUNT_ROUTE');
      }
      const outside = height <= proof.baseline.height || height > proof.endpoint.height;
      if (outside && !frame.accountTxs.some(row => row.type === 'swap_offer' || row.type === 'swap_resolve')) continue;
      assertAccountFrameHash(frame, 'NATIVE_WAL_ACCOUNT_HASH');
      const previous = frames.get(frame.stateHash);
      if (previous) {
        if (previous.origin !== origin) throw new Error('NATIVE_WAL_ACCOUNT_DIRECTION');
        duplicateDeliveries++;
        continue;
      }
      if (outside) throw new Error('NATIVE_WAL_TRADE_OUTSIDE_WINDOW');
      frames.set(frame.stateHash, { frame, origin });
    }
  }

  function atHeight(height: number, accounts: ReadonlyMap<string, AccountReplica>) {
    if (height !== proof.baseline.height && height !== proof.endpoint.height) return;
    for (const trader of traders) {
      const point = checkpoint(accounts.get(trader), hub, trader);
      if (height === proof.baseline.height) {
        starts.set(trader, point);
        continue;
      }
      const start = starts.get(trader);
      const frames = candidates.get(trader);
      if (!start || !frames) throw new Error('NATIVE_WAL_TRADER_BASELINE');
      const result = proveAccountExecution(start, point, frames, isLeftEntity(trader, hub));
      if (result.placed.size !== proof.rounds) throw new Error('NATIVE_WAL_TRADER_COVERAGE');
      for (const id of result.placed) {
        if (all.has(id)) throw new Error('NATIVE_WAL_DUPLICATE_OFFER');
        all.add(id);
      }
      offers.set(trader, result.placed);
      for (const [token, total] of result.gross) add(gross, token, total);
      for (const [token, total] of result.fees) add(fees, token, total);
    }
  }

  function summary() {
    if (offers.size !== traders.length || all.size !== proof.submitted) throw new Error('NATIVE_WAL_OFFER_COVERAGE');
    if ([...gross.values()].some(value => value !== 0n)) throw new Error('NATIVE_WAL_TOKEN_CONSERVATION');
    return {
      submitted: all.size, executedOffers: all.size, duplicateDeliveries,
      tradingFees: Object.fromEntries([...fees].map(([id, amount]) => [id, amount.toString()])),
    };
  }
  return { record, atHeight, offers, summary };
}
