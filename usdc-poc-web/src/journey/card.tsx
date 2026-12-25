import { formatEther, formatUnits } from 'ethers';
import type { JourneyProgress } from './status';
import type { FeeEstimate, Offer } from './terms';
import type { useJourney } from './use-journey';

function usdc(value: bigint) {
  return `${formatUnits(value, 6)} USDC`;
}

const nextLabels = {
  cover: 'Hub cover',
  withdrawal: 'Withdraw to MetaMask',
  'certify-source': 'Certify source evidence',
  'certify-target': 'Certify target evidence',
  'publish-source-route': 'Publish source route',
  'publish-target-route': 'Publish target route',
  'authorize-payout': 'Authorize remaining spending',
  wait: 'Wait for hosted Runtime',
  complete: 'Payout complete',
} as const;

function PayoutStatus({ snapshot }: { snapshot: JourneyProgress }) {
  const { receipts, payout } = snapshot;
  return (
    <dl aria-label="Target settlement">
      {(['cover', 'withdrawal'] as const).map(step => {
        const receipt = receipts[step];
        if (!receipt) return null;
        const label = step === 'cover' ? 'Hub cover' : 'Withdrawal';
        const status =
          receipt.status !== 1
            ? 'Reverted'
            : receipt.certified
              ? 'Runtime certified'
              : 'Waiting for Runtime certification';
        return (
          <div key={step}>
            <dt>{label} transaction</dt>
            <dd className="mono" data-testid={`${step}-hash`}>
              {receipt.hash}
            </dd>
            <dd data-testid={`${step}-mined`}>Mined at block {receipt.blockNumber}</dd>
            <dd data-testid={`${step}-status`}>{status}</dd>
          </div>
        );
      })}
      {payout && (
        <>
          <div>
            <dt>Verified payout</dt>
            <dd data-testid="payout-amount">{usdc(payout.amount)}</dd>
          </div>
          <div>
            <dt>Recipient</dt>
            <dd className="mono">{payout.recipient}</dd>
          </div>
          <div>
            <dt>External balance increase</dt>
            <dd data-testid="payout-balance-increase">{usdc(payout.balanceIncrease)}</dd>
          </div>
        </>
      )}
    </dl>
  );
}

function GasLimits({
  label,
  maximum,
  limits,
  estimate,
  paidByHub = false,
}: {
  label: string;
  maximum: bigint;
  limits: FeeEstimate;
  estimate: FeeEstimate | undefined;
  paidByHub?: boolean;
}) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        Authorization maximum {formatEther(maximum)} ETH{paidByHub && ', paid by Hub'}
      </dd>
      <dd>
        Authorization caps {limits.maxFeePerGas.toString()} wei/gas max and {limits.maxPriorityFeePerGas.toString()}{' '}
        wei/gas tip
      </dd>
      {estimate && (
        <dd>
          Live estimate {estimate.maxFeePerGas.toString()} wei/gas max and {estimate.maxPriorityFeePerGas.toString()}{' '}
          wei/gas tip
        </dd>
      )}
    </div>
  );
}

function TermsCard({ terms, feeEstimates }: Pick<Offer, 'terms' | 'feeEstimates'>) {
  const sourceMax = (terms.sourceGas.approvalGasLimit + 2n * terms.sourceGas.gasLimit) * terms.sourceGas.maxFeePerGas;
  const targetMax = terms.targetGas.gasLimit * terms.targetGas.maxFeePerGas;
  const coverMax = terms.coverGas.gasLimit * terms.coverGas.maxFeePerGas;
  return (
    <dl aria-label="Run terms" data-testid="journey-terms">
      <div>
        <dt>Source amount</dt>
        <dd>{usdc(terms.amount)}</dd>
      </div>
      <div>
        <dt>Target recipient</dt>
        <dd className="mono">{terms.recipient}</dd>
      </div>
      <div>
        <dt>Hub fee</dt>
        <dd>{usdc(terms.hubFee)}</dd>
      </div>
      <GasLimits label="Source gas limit" maximum={sourceMax} limits={terms.sourceGas} estimate={feeEstimates.source} />
      <GasLimits
        label="Target withdrawal gas limit"
        maximum={targetMax}
        limits={terms.targetGas}
        estimate={feeEstimates.target}
      />
      <GasLimits
        label="Hub cover gas limit"
        maximum={coverMax}
        limits={terms.coverGas}
        estimate={feeEstimates.cover}
        paidByHub
      />
      <div>
        <dt>Expires</dt>
        <dd>
          <time dateTime={new Date(terms.expiresAt).toISOString()}>{new Date(terms.expiresAt).toLocaleString()}</time>
        </dd>
      </div>
      <div>
        <dt>Expected payout</dt>
        <dd>{usdc(terms.expectedPayout)}</dd>
      </div>
      <div>
        <dt>Minimum payout</dt>
        <dd>{usdc(terms.minimumPayout)}</dd>
      </div>
    </dl>
  );
}

export function JourneyCard({
  journey,
  busy,
  onAdvance,
  onSwitch,
}: {
  journey: ReturnType<typeof useJourney>;
  busy: boolean;
  onAdvance: () => void;
  onSwitch: (chainId: number) => void;
}) {
  const { snapshot, offer, closed, action, r2cHash } = journey;
  return (
    <section className="card" aria-labelledby="journey-title">
      <h2 id="journey-title">Cross-J transfer</h2>
      {journey.preparing && <p role="status" data-testid="market-pending">Waiting for the Hub and market maker to get ready.</p>}
      {offer && <TermsCard terms={offer.terms} feeEstimates={offer.feeEstimates} />}
      {r2cHash && (
        <dl>
          <div>
            <dt>R2C transaction</dt>
            <dd className="mono" data-testid="r2c-hash">
              {r2cHash}
            </dd>
          </div>
          <div>
            <dt>R2C status</dt>
            <dd data-testid="r2c-status">{snapshot?.r2c.status}</dd>
          </div>
        </dl>
      )}
      {snapshot && (
        <dl>
          <div>
            <dt>Saved step</dt>
            <dd data-testid="saved-step">{snapshot.savedStep}</dd>
          </div>
        </dl>
      )}
      {snapshot?.cross.accountPairExpired && (
        <p role="alert" data-testid="cross-j-expired">
          The Cross-J route expired. This Account pair can no longer be opened.
        </p>
      )}
      {snapshot && closed && <PayoutStatus snapshot={snapshot} />}
      {snapshot && closed && (
        <p role="status" data-testid="next-step">
          {snapshot.nextAction === 'complete' ? nextLabels.complete : `Next step: ${nextLabels[snapshot.nextAction]}`}
        </p>
      )}
      {snapshot && closed && snapshot.nextAction !== 'complete' && snapshot.authorization.status !== 'authorized' && (
        <p>Further spending requires authorization. Available certification signatures can still be submitted.</p>
      )}
      {snapshot && snapshot.nextAction !== 'complete' && journey.selectChain && (
        <div>
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => onSwitch(snapshot.targets.source.chainId)}
          >
            Use source network
          </button>
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => onSwitch(snapshot.targets.target.chainId)}
          >
            Use target network
          </button>
        </div>
      )}
      {action && (
        <button
          key={action.label}
          type="button"
          data-testid="journey-action"
          data-request-digest={action.requestDigest}
          disabled={busy}
          onClick={onAdvance}
        >
          {action.label}
        </button>
      )}
      {journey.statusError && <p role="alert">{journey.statusError}</p>}
    </section>
  );
}
