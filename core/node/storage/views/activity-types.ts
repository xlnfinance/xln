import type { EntityTx } from '../../../types/entity-tx';
import type { FrameLogEntry } from '../../../types/logging';
import type { JInput } from '../../../jurisdiction/machine/input';
import type { RuntimeTx } from '../../../runtime/types';

export type ActivityKind = 'onchain' | 'offchain';
export type ActivityType =
  | 'payment'
  | 'swap'
  | 'cross_swap'
  | 'htlc'
  | 'settlement'
  | 'account'
  | 'lending'
  | 'j_event'
  | 'j_batch'
  | 'system'
  | 'error';
export type ActivityDirection = 'in' | 'out' | 'neutral';
type ActivitySource = 'runtime_input' | 'runtime_log' | 'j_input';

export type RuntimeActivityFilters = {
  entityId?: string | undefined;
  kind?: ActivityKind | 'all' | undefined;
  types?: string[] | undefined;
  query?: string | undefined;
  fromTimestamp?: number | undefined;
  toTimestamp?: number | undefined;
};

export type RuntimeActivityEvent = {
  id: string;
  runtimeId?: string | undefined;
  height: number;
  timestamp: number;
  kind: ActivityKind;
  type: ActivityType;
  source: ActivitySource;
  direction: ActivityDirection;
  title: string;
  subtitle: string;
  status: string;
  entityId?: string | undefined;
  counterpartyId?: string | undefined;
  /** Whom a payment command of this Entity names as the final recipient; the counterparty is only its first hop. */
  recipientId?: string | undefined;
  tokenId?: number | undefined;
  amount?: string | undefined;
  quoteTokenId?: number | undefined;
  quoteAmount?: string | undefined;
  /** Stacks of the two tokens of an order across networks; each token id counts only inside its own stack. */
  network?: string | undefined;
  quoteNetwork?: string | undefined;
  orderId?: string | undefined;
  hash?: string | undefined;
  /** What the owner paid for this action, only where the committed record names it. */
  feeTokenId?: number | undefined;
  feeAmount?: string | undefined;
  /** The payer's own words for a payment. */
  note?: string | undefined;
  /** Why a command was refused or an order was closed, as the engine wrote it. */
  reason?: string | undefined;
  /** Chain transaction that carried the observed event. */
  txHash?: string | undefined;
  rawType: string;
};

/**
 * Minimal persisted facts needed to rebuild the disposable Activity view.
 * This is projection input, not canonical machine State.
 */
export type PersistedActivityJournal = {
  height: number;
  timestamp: number;
  runtimeInput?: {
    runtimeTxs?: RuntimeTx[];
    entityInputs: Array<{ entityId: string; entityTxs?: EntityTx[] }>;
    jInputs?: JInput[];
  };
  logs?: FrameLogEntry[];
};
