/** Per-Account obligations from queue admission through a locally committed, signed full fill. */
import { MAX_SWAP_FILL_RATIO } from '../../../../books/swap/swap-execution';
import { LIMITS } from '../../../../config/constants';
import type { RuntimeInput } from '../../../../runtime/types';
import type { AccountAckFrame, AccountFrame, AccountTx } from '../../../../types/account';
import type { EntityTx } from '../../../../types/entity-tx';
import { BoundedPerfMetric } from '../../../../support/performance/profile';
import { getPerfMs } from '../../../../support/time';

type Offer = Extract<EntityTx, { type: 'placeSwapOffer' }>['data'];
type Fill = Extract<AccountTx, { type: 'swap_resolve' }>['data'];
type Point = Pick<AccountFrame, 'height' | 'stateHash'>;
type Ack = Readonly<{
  height: number;
  counterpartyEntityId: string;
  response: Readonly<{ fromEntityId: string; toEntityId: string; ack: AccountAckFrame }>;
}>;

function assertFullFill(offer: Offer | undefined, fill: Fill) {
  const fee = fill.feeAmount ?? 0n;
  if (!offer || fill.fillRatio !== MAX_SWAP_FILL_RATIO || !fill.cancelRemainder ||
      fill.fillNumerator === undefined || fill.fillNumerator <= 0n || fill.fillDenominator !== fill.fillNumerator ||
      fill.restingGiveTokenId !== offer.giveTokenId || fill.restingWantTokenId !== offer.wantTokenId ||
      fill.executionGiveAmount !== offer.giveAmount || fill.executionWantAmount !== offer.wantAmount ||
      fee < 0n || fee > offer.maxFee || offer.wantAmount - fee < offer.minNetReceive ||
      (fee > 0n && fill.feeTokenId !== offer.wantTokenId)) {
    throw new Error(`HLT_BOUNDED_SAME_FILL_INVALID:${fill.offerId}`);
  }
}

export class BoundedSameWindow {
  readonly #active = new Map<string, Offer>();
  #placed = new Set<string>();
  #reserved = 0;
  #head: Point;
  #pending: AccountFrame | undefined;

  constructor(
    private readonly trader: string,
    private readonly hub: string,
    private readonly ids: readonly string[],
    initial: Point,
    pending?: AccountFrame,
    private readonly timing?: SlotTiming,
  ) {
    if (!ids.length || ids.some(id => !id) || new Set(ids).size !== ids.length) {
      throw new Error('HLT_BOUNDED_SAME_PLAN_IDS');
    }
    this.#head = { height: initial.height, stateHash: initial.stateHash };
    this.#pending = pending;
  }

  /** Validate the entire shard wave before applying any of its reservations. */
  stage(input: RuntimeInput): () => void {
    const [entity] = input.entityInputs;
    const tx = entity?.entityTxs?.[0];
    if (input.runtimeTxs.length || input.jInputs?.length || input.entityInputs.length !== 1 ||
        !entity || entity.entityId !== this.trader || entity.entityTxs?.length !== 1 ||
        entity.proposedFrame || entity.hashPrecommitFrame || entity.hashPrecommits || entity.jPrefixAttestations ||
        entity.leaderTimeoutVote || entity.bftMessage || tx?.type !== 'placeSwapOffer' ||
        tx.data.counterpartyEntityId !== this.hub || tx.data.offerId !== this.ids[this.#reserved]) {
      throw new Error(`HLT_BOUNDED_SAME_ORDER_SEQUENCE:${this.trader}:${this.#reserved}`);
    }
    if (this.#active.size >= LIMITS.MAX_ACCOUNT_SAME_J_SWAP_OFFERS) {
      this.timing?.exhausted();
      throw new Error(`HLT_BOUNDED_SAME_EXHAUSTED:${this.trader}:round=${this.#reserved + 1}:open=${this.#active.size}`);
    }
    return () => {
      this.#active.set(tx.data.offerId, tx.data);
      this.#reserved++;
      this.timing?.admitted(tx.data.offerId);
    };
  }

  /** Only the post-publication Runtime callback may supply this Account snapshot.
   * A combined ACK + proposal can advance two heights in one commit. The Hub
   * cannot sign another successor until our ACK for its resolution leaves here.
   * A queue receipt, a removed offer or an ACK for our own proposal frees nothing. */
  committed(
    frame: AccountFrame, pending: AccountFrame | undefined, outbound: Ack | undefined, open: Iterable<string>,
  ): void {
    const before = this.#head;
    const step = frame.height - before.height;
    if ((step === 0 && frame.stateHash !== before.stateHash) ||
        (step === 1 && frame.prevFrameHash !== before.stateHash) ||
        (step === 2 && (this.#pending?.height !== before.height + 1 ||
          frame.prevFrameHash !== this.#pending.stateHash)) || step < 0 || step > 2) {
      throw new Error(`HLT_BOUNDED_SAME_ACCOUNT_CHAIN:${this.trader}:${before.height}:${frame.height}`);
    }
    if (step === 0) {
      this.#pending = pending;
      return;
    }
    const own = step === 2 || frame.stateHash === this.#pending?.stateHash ? this.#pending : undefined;
    const placed = new Set(this.#placed);
    if (own) {
      if (own.height !== before.height + 1 || own.prevFrameHash !== before.stateHash) {
        throw new Error('HLT_BOUNDED_SAME_PROPOSAL_PARENT');
      }
      for (const tx of own.accountTxs) {
        if (tx.type !== 'swap_offer') continue;
        const data = tx.data;
        const offer = this.#active.get(data.offerId);
        if (!offer || placed.has(data.offerId) || data.crossJurisdiction ||
            data.giveTokenId !== offer.giveTokenId || data.wantTokenId !== offer.wantTokenId ||
            data.giveAmount !== offer.giveAmount || data.wantAmount !== offer.wantAmount ||
            data.maxFee !== offer.maxFee || data.minNetReceive !== offer.minNetReceive) {
          throw new Error(`HLT_BOUNDED_SAME_PLACEMENT:${data.offerId}`);
        }
        placed.add(data.offerId);
      }
    }
    const filled = new Set<string>();
    for (const tx of frame.accountTxs) {
      if (tx.type === 'swap_cancel_request') throw new Error('HLT_BOUNDED_SAME_CANCEL');
      if (tx.type !== 'swap_resolve') continue;
      const id = tx.data.offerId;
      if (filled.has(id) || !placed.delete(id)) throw new Error('HLT_BOUNDED_SAME_UNPAIRED_FILL');
      assertFullFill(this.#active.get(id), tx.data);
      filled.add(id);
    }
    if (filled.size) {
      const reply = outbound?.response;
      if (!outbound || outbound.height !== frame.height || outbound.counterpartyEntityId !== this.hub ||
          !reply || reply.fromEntityId !== this.trader || reply.toEntityId !== this.hub ||
          !reply.ack.frameHanko || reply.ack.height !== frame.height || reply.ack.frameHash !== frame.stateHash) {
        throw new Error(`HLT_BOUNDED_SAME_ACK_INVALID:${this.trader}:${frame.height}`);
      }
    }
    let count = 0;
    for (const id of open) {
      if (!placed.has(id)) throw new Error(`HLT_BOUNDED_SAME_OPEN_INVALID:${id}`);
      count++;
    }
    if (count !== placed.size) throw new Error('HLT_BOUNDED_SAME_OPEN_MISSING');
    for (const id of filled) this.#active.delete(id);
    this.timing?.released(filled);
    this.#placed = placed;
    this.#pending = pending;
    this.#head = { height: frame.height, stateHash: frame.stateHash };
  }

  assertComplete(): void {
    if (this.#reserved !== this.ids.length || this.#active.size) {
      throw new Error(`HLT_BOUNDED_SAME_INCOMPLETE:${this.trader}:received=${this.#reserved}:open=${this.#active.size}`);
    }
  }
}

/** Per-worker diagnostics only. Reservations and releases belong to BoundedSameWindow. */
type SlotTiming = Readonly<{
  admitted(id: string): void;
  released(ids: ReadonlySet<string>): void;
  exhausted(): void;
}>;

export function createBoundedSameProfile(
  flag: string | undefined, users: number, rounds: number, clock = getPerfMs,
) {
  if (flag === undefined || flag === '0') return undefined;
  if (flag !== '1') throw new Error('HLT_BOUNDED_SAME_PROFILE_INVALID');
  // The validated plan bounds the sample count. Keep every completion, including
  // early waves that would fall out of the default rolling percentile window.
  const latency = new BoundedPerfMetric(users * rounds);
  let admitted = 0, peakPerTrader = 0, reachedLimit = 0;
  let maxOldestAtLimitMs: number | null = null;
  let oldestAtRejectionMs: number | null = null;
  let reported = false;

  function account(): SlotTiming {
    const starts = new Map<string, number>();
    // Called only on a full window. Map insertion order survives out-of-order fills.
    const age = (at: number, start: number | undefined) => {
      if (start === undefined) throw new Error('HLT_BOUNDED_SAME_PROFILE_START_MISSING');
      return Math.ceil(at - start);
    };
    const oldest = (at: number) => age(at, starts.values().next().value);
    return {
      admitted(id) {
        const at = clock();
        starts.set(id, at);
        admitted++;
        peakPerTrader = Math.max(peakPerTrader, starts.size);
        if (starts.size === LIMITS.MAX_ACCOUNT_SAME_J_SWAP_OFFERS) {
          reachedLimit++;
          maxOldestAtLimitMs = Math.max(maxOldestAtLimitMs ?? 0, oldest(at));
        }
      },
      released(ids) {
        if (!ids.size) return;
        const at = clock();
        for (const id of ids) {
          latency.observe(age(at, starts.get(id)));
          starts.delete(id);
        }
      },
      exhausted() {
        oldestAtRejectionMs = oldest(clock());
      },
    };
  }

  function finish(status: 'complete' | 'interrupted') {
    if (reported) return;
    reported = true;
    const { count, p50Ms, p95Ms, p99Ms, maxMs } = latency.summary();
    return {
      status, users, rounds, admitted, released: count, outstanding: admitted - count,
      peakPerTrader, reachedLimit, maxOldestAtLimitMs, oldestAtRejectionMs,
      admissionToRelease: count ? { p50Ms, p95Ms, p99Ms, maxMs } : null,
    };
  }

  return { account, finish };
}
