import type { ConsensusConfig } from '@xln/core/entity/types';

type Props = {
  /** The board of the Entity that this wallet acts for. */
  board: Pick<ConsensusConfig, 'threshold' | 'shares'> | undefined;
  signerId: string;
};

/** A company answers a dispute only with enough signatures, and one director may be offline. */
export function DisputeInProgress({ board, signerId }: Props) {
  const needsOthers = board !== undefined && (board.shares[signerId] ?? 0n) < board.threshold;
  return (
    <p role="status" className="state st-dispute" style={{ marginBottom: 14 }} data-testid="account-dispute-state">
      Dispute in progress in the Jurisdiction. Sending and receiving are paused.
      {needsOthers ? ' Your signature alone is not enough for the company to act on it. Ask the other directors to open their wallets before the deadline.' : null}
    </p>
  );
}
