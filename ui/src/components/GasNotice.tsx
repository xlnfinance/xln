import { Link } from 'react-router-dom';
import type { JGasCheck } from '@xln/core/node/api/public/runtime-module';
import { switchActiveEntity } from '../runtime/entities';
import { nativeGasAsset } from '../runtime/financial/move';
import { formatAmount, formatFee, formatMoment } from '../runtime/format';
import { useChainRead, type ReadState } from '../runtime/hooks';
import { useAccountDoc, type WalletView } from '../runtime/views';
import { ErrorText } from './ErrorText';

type Props = {
  entityId: string;
  chainId: number | undefined;
  depository: string | undefined;
  network: string;
  /** On a shared board its leader pays for batches, on a local test network a test key. A direct transfer and a copied swap proof have no other payer. */
  paidBy: 'batch' | 'signer';
  why?: string;
  compact?: boolean;
  onLeave?: () => void;
};

const deadlineText = (deadline: number): string =>
  deadline > Date.now()
    ? `The answer or claim in this J-batch must reach the Jurisdiction before ${formatMoment(deadline)}. Later it does not count.`
    : `The time for the answer or claim in this J-batch ended at ${formatMoment(deadline)}.`;

/** What the signer still has to add for the network fee. Null when nothing is missing or the network did not say. */
export const missingGas = ({ native, needed, sponsored }: Pick<JGasCheck, 'native' | 'needed' | 'sponsored'>, paidBy: Props['paidBy']): bigint | null =>
  (paidBy === 'batch' && sponsored) || native === null || needed === null || native >= needed ? null : needed - native;

/** The coin is compared with the cost before a person signs, and what holds signed work back is named. It never blocks a signature. */
export function GasNoticeView({ read, entityId, chainId, depository, network, paidBy, why, compact, onLeave }: Props & {
  read: Pick<ReadState<JGasCheck>, 'data' | 'error'>;
}) {
  const { data, error } = read;
  if (!data && !error) return null;
  const gas = nativeGasAsset(chainId, depository);
  const place = network || 'this network';
  const native = data?.native ?? null;
  const needed = data?.needed ?? null;
  const failure = paidBy === 'batch' ? data?.failure : null;
  const sponsored = paidBy === 'batch' && data?.sponsored === true;
  const missing = data ? missingGas(data, paidBy) : null;
  const short = missing !== null;
  return (
    <>
      {short ? (
        <p className={compact ? 'note' : 'note issue'} role="alert" data-testid="gas-warning">
          {compact
            ? (native === 0n
              ? `No ${gas.symbol} for ${place} fees (need ~${formatFee(missing, gas)}).`
              : `Low ${gas.symbol} for ${place} fees (need ~${formatFee(missing, gas)} more).`)
            : native === 0n
              ? `You have no ${gas.symbol} on ${place}. Every transaction there costs a Jurisdiction fee in ${gas.symbol}, so yours will wait until you add about ${formatFee(missing, gas)}.`
              : `You have ${formatAmount(native ?? 0n, gas.decimals, 6)} ${gas.symbol} on ${place}. The Jurisdiction fee can take up to ${formatFee(needed ?? 0n, gas)}, so add at least ${formatFee(missing, gas)}.`}{' '}
          {why ? `${why} ` : null}
          <Link
            to="/assets"
            onClick={() => {
              switchActiveEntity(entityId);
              onLeave?.();
            }}
          >
            {compact ? `Add ${gas.symbol}` : `Open Assets to add ${gas.symbol}`}
          </Link>
        </p>
      ) : null}
      {!sponsored && (native === null || needed === null) ? (
        <div className="note" role="status" data-testid="gas-unknown">
          Your {gas.symbol} on {place} could not be compared with the Jurisdiction fee. Check it in Assets before you sign.
          <ErrorText message={error ?? data?.chainError ?? 'J_GAS_NETWORK_SILENT'} />
        </div>
      ) : null}
      {failure && awaitsOwnReveal(failure) ? (
        <div className="note" role="status" data-testid="batch-awaits-swap">
          The whole J-batch waits for the end of a dispute in it. If a step with a deadline waits behind it, sign again: that step then goes first.
          <ErrorText message={failure.message} />
        </div>
      ) : failure ? (
        <div className="note issue" role="alert" data-testid="batch-failure">
          {failure.final
            ? `The Jurisdiction refused this J-batch at ${formatMoment(failure.failedAt)}, so none of it was done. Nothing sends it again by itself.`
            : failure.refused
              ? `The Jurisdiction does not accept this J-batch, last at ${formatMoment(failure.failedAt)}, so none of it was done. Your wallet tries again while it is open. If it never passes, remove it: other operations wait behind it.`
              : `The last attempt at ${formatMoment(failure.failedAt)} did not go through. Your wallet tries again while it is open.`}
          <ErrorText message={failure.message} />
        </div>
      ) : null}
      {(short || failure) && data?.deadline ? (
        <p className="note issue" data-testid="gas-deadline">{deadlineText(data.deadline)}</p>
      ) : null}
    </>
  );
}

export function GasNotice(props: Props) {
  return <GasNoticeView {...props} read={useChainRead<JGasCheck>('j-gas', props.entityId)} />;
}

/** A person whose hub stops answering settles a swap between networks alone, so every network of it needs its own coin. */
export function CrossSwapGas({ wallet, entityIds }: { wallet: WalletView; entityIds: readonly string[] }) {
  return (
    <>
      {[...new Set(entityIds)].map(entityId => {
        const jurisdiction = wallet.summaries.find(summary => summary.entityId.toLowerCase() === entityId)?.jurisdiction;
        return (
          <GasNotice
            key={entityId}
            entityId={entityId}
            chainId={Number(jurisdiction?.chainId ?? 0)}
            depository={jurisdiction?.depositoryAddress}
            network={jurisdiction?.name ?? ''}
            paidBy="signer"
            compact
            why="Needed only to settle the swap there yourself if the hub stops answering."
          />
        );
      })}
    </>
  );
}

/** The end of a dispute in the J-batch waits for the result of a swap, so the network was not even asked. */
export const awaitsOwnReveal = (failure: JGasCheck['failure'] | undefined): boolean =>
  failure?.message.includes('DISPUTE_FINALIZATION_AWAITING_OWN_REVEAL') === true;

/** The proof that pays the person on the second network did not arrive there yet. It counts until the dispute there is ended, and it is shown only until then. */
export function FailedSwapClaimView({ claim, network }: { claim: JGasCheck['failedReveals'][number]; network: string }) {
  return (
    <div className="note issue" role="alert" data-testid="cross-claim-failed">
      Your wallet could not bring the result of this swap to {network} yet. It counts as long as the dispute there is open.
      The other side can end the dispute from {formatMoment(claim.deadline)} at the earliest, and what has not arrived by
      then is not paid. Keep the wallet open and online: it tries again by itself.
      <ErrorText message={claim.message} />
    </div>
  );
}

export function FailedSwapClaim({ entityId, hubId, orderId, network }: { entityId: string; hubId: string; orderId: string; network: string }) {
  // A claim is due only in a dispute there, so an order that just waits does not ask the network.
  const dispute = useAccountDoc(entityId, hubId)?.activeDispute;
  const { data } = useChainRead<JGasCheck>('j-gas', dispute ? entityId : null);
  const claim = data?.failedReveals.find(failed => failed.orderId === orderId);
  return claim ? <FailedSwapClaimView claim={claim} network={network} /> : null;
}
