import { expiredPayoutRead, needsBatchReview } from './signing/payout-deadline';
import { useState } from 'react';
import { HostedError } from '../hosted';
import type { HostedSession } from '../hosted';
import type { Wallet } from '../metamask';
import { commitAccountFrame, prepareAccountAck, publishAccountRoute, signFrame } from './account';
import type { AccountFrameDraft } from './account';
import { baseAction, frameActionLabel } from './actions';
import type { JourneyAction } from './actions';
import { sendWithdrawal, signPayoutCommand, verifyPayoutCommand, withdrawalProof } from './payout';
import type { PayoutStep } from './payout';
import type { JourneyProgress } from './status';
import { authorizeJourney, readOffer } from './terms';
import type { Offer } from './terms';

type TargetDraft = { runId: string; lane: 'command' | 'ack'; step: PayoutStep; frame: AccountFrameDraft };

export function usePayout(
  session: HostedSession | null,
  wallet: Wallet | null,
  active: JourneyProgress | null,
  offer: Offer | null,
  setOffer: (offer: Offer) => void,
) {
  const [draft, setDraft] = useState<TargetDraft | null>(null);

  function getAction(): JourneyAction | null {
    if (!session || !wallet || wallet.address !== session.walletAddress || !active) return null;
    const { targets, nextAction, withdrawalAction, prefixes, payoutPlan } = active;
    const target = targets.target;
    const targetPrefix = prefixes[1];
    if (nextAction === 'publish-source-route' || nextAction === 'publish-target-route') {
      const role = nextAction === 'publish-source-route' ? 'source' : 'target';
      return { label: `Publish ${role} route`, run: () => publishAccountRoute(session, wallet, targets[role]) };
    }
    const recovering = nextAction === 'certify-source' ? 'source' : nextAction === 'certify-target' ? 'target' : null;
    const recoveryPrefix = recovering && prefixes[recovering === 'source' ? 0 : 1];
    if ((recoveryPrefix && (recoveryPrefix.pending || recoveryPrefix.pendingJEvent)) || nextAction === 'complete')
      return null;
    const frame = draft?.runId === session.runId ? draft : null;
    if (frame && (frame.lane === 'ack' || nextAction === frame.step)) {
      const role = frame.frame.binding.entityId === target.entityId ? 'target' : 'source';
      const proof = frame.frame.proofs[frame.frame.submission.signatures.length]?.typedData.primaryType;
      const review = () => needsBatchReview(proof, active.authorization, Date.now());
      if (review()) {
        if (role !== 'target' || !payoutPlan || active.receipts.withdrawal || active.savedStep !== 'withdrawal-prepared')
          return null;
        return authorizationAction(session, wallet, active, offer, setOffer);
      }
      return {
        label: frameActionLabel(frame.frame, `${role} ${frame.lane === 'ack' ? 'Account ACK' : frame.step}`),
        run: async () => {
          if (frame.frame.submission.signatures.length < frame.frame.proofs.length) {
            const signed = await signFrame(wallet, frame.frame, () => {
              if (review()) throw new Error('Review the payout terms again before signing the withdrawal batch.');
            });
            setDraft({ ...frame, frame: signed });
          } else {
            await commitAccountFrame(frame.lane, frame.frame);
            setDraft(null);
          }
        },
      };
    }
    if (recovering && recoveryPrefix && targets.accounts[recovering].ackPending) {
      const binding = targets[recovering];
      return (
        baseAction(wallet, recoveryPrefix, recovering) ?? {
          label: `Prepare ${recovering} Account ACK`,
          run: async () =>
            setDraft({
              runId: session.runId,
              lane: 'ack',
              step: 'withdrawal',
              frame: await prepareAccountAck(
                binding,
                recovering === 'target' ? withdrawalProof(target, payoutPlan) : undefined,
              ),
            }),
        }
      );
    }
    if (nextAction === 'authorize-payout') return authorizationAction(session, wallet, active, offer, setOffer);
    if (nextAction !== 'cover' && nextAction !== 'withdrawal') return null;
    if (nextAction === 'withdrawal' && !withdrawalAction) return null;
    const sending = nextAction === 'withdrawal' && withdrawalAction === 'transaction';
    return {
      label: sending ? 'Withdraw to MetaMask' : nextAction === 'cover' ? 'Fund Hub cover' : 'Prepare target withdrawal',
      run: async () => {
        const terms = await readOffer(session, targets);
        const now = Date.now();
        if (expiredPayoutRead(nextAction, active.authorization, terms, now)) {
          throw new HostedError(409, 'The payout grant expired.', 'HOSTED_JOURNEY_AUTHORITY_EXPIRED');
        }
        if (terms.status !== 'authorized' || terms.stage !== nextAction || terms.terms.expiresAt <= now) {
          throw new HostedError(409, 'Review and authorize the updated payout terms.');
        }
        setOffer(terms);
        if (sending) return sendWithdrawal(wallet, target, terms);
        const proof = await signPayoutCommand(wallet, target, nextAction, terms);
        const frame = await verifyPayoutCommand(wallet, target, targetPrefix, nextAction, proof, payoutPlan);
        setDraft({ runId: session.runId, lane: 'command', step: nextAction, frame });
      },
    };
  }

  return { action: getAction(), clearDraft: () => setDraft(null) };
}

function authorizationAction(
  session: HostedSession,
  wallet: Wallet,
  active: JourneyProgress,
  offer: Offer | null,
  setOffer: (offer: Offer) => void,
): JourneyAction {
  const { targets } = active;
  if (offer?.status === 'awaitingAuthorization' && offer.terms.expiresAt > Date.now()) {
    return {
      label: 'Authorize payout',
      run: async () => {
        const accepted = await authorizeJourney(wallet, targets, offer);
        if (accepted.status !== 'authorized' || accepted.digest !== offer.digest)
          throw new Error('The Runtime did not accept the displayed payout terms.');
        setOffer(accepted);
      },
    };
  }
  return { label: 'Review payout terms', run: async () => setOffer(await readOffer(session, targets)) };
}
