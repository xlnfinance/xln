import { isLeftEntity } from '../../../../account/utils';
import { buildCollectiveEntityProposalTx } from '../../../../entity/auth/authorization';
import { buildUnsignedEntityCommand } from '../../../../entity/command';
import { hashEntityCommand } from '../../../../entity/command/command-codec';
import { prepareEntityTransactionForSigning } from '../../../../entity/consensus/input/consensus';
import { getOpenOutgoingDebtTotals } from '../../../../jurisdiction/machine/batch';
import { requireExactBoundaryKeys } from '../../../../protocol/boundary-validation';
import type { RuntimeReplica } from '../../../../runtime/types';
import { isPocCrossJClose } from '../../../../scenarios/usdc-poc/evidence';
import { buildCoverRequest } from '../../../../scenarios/usdc-poc/journey/cover';
import { readPocPayoutTimestamp, requirePayoutTerms } from '../../../../scenarios/usdc-poc/journey/payout-terms';
import { buildExternalPayoutSettlement } from '../../../../scenarios/usdc-poc/journey/withdrawal-command';
import { hostedCommandTypedData, requireHostedCommandProof } from '../command';
import { withSignedBasePrefix } from '../e2r';
import { prepareBaseJPrefix } from '../j-prefix/prepare';
import { holdJourney, type HostedJourneyOperator, readHostedJourneyHubCommits } from '../journey/market';
import { journeyTermsDigest, type HostedJourneyTerms } from '../journey/authorization';
import { buildHostedFrameManifest } from '../manifest';
import { HostedWalletRequestError, type Session } from '../session';
import { payoutPosition, type PayoutContext } from './context';

export type PayoutCommand = 'cover' | 'withdrawal';
export const liveCoverTerms = (env: RuntimeReplica, context: PayoutContext, expiresAt: number) => {
  const { target, route } = context;
  return requirePayoutTerms(payoutPosition(target).account, isLeftEntity(target.entityId, target.hubEntityId),
    route.target.amount, readPocPayoutTimestamp(env.state.timestamp), expiresAt);
};

const buildPayoutCommand = async (
  env: RuntimeReplica, context: PayoutContext, terms: HostedJourneyTerms, step: PayoutCommand, operator: HostedJourneyOperator,
) => {
  const { source, target } = context;
  const position = payoutPosition(target);
  const sourcePosition = payoutPosition(source);
  if (!position.drained || !sourcePosition.drained) return holdJourney('HOSTED_PAYOUT_ACCOUNT_BUSY');
  const commits = await readHostedJourneyHubCommits(operator, [
    { ...source, account: sourcePosition.account }, { ...target, account: position.account },
  ]);
  if (!commits) return holdJourney('HOSTED_PAYOUT_ACCOUNT_NOT_BILATERALLY_COMMITTED');
  if (step === 'cover') {
    const { route } = context;
    if (!route.sourcePull || !route.targetPull ||
        !isPocCrossJClose(sourcePosition.account.currentFrame, route, route.sourcePull.pullId) ||
        !isPocCrossJClose(position.account.currentFrame, route, route.targetPull.pullId))
      return holdJourney('HOSTED_PAYOUT_CROSS_J_CLOSE_NOT_COMMITTED');
    return buildCoverRequest(target.hubEntityId, terms.targetGross, liveCoverTerms(env, context, terms.expiresAt));
  }
  if ((getOpenOutgoingDebtTotals(target.replica.state.outDebtsByToken).get(1) ?? 0n) !== 0n)
    return holdJourney('USDC_POC_RESERVE_DEBT_BLOCKS_WITHDRAWAL');
  return buildExternalPayoutSettlement(target.entityId, terms.recipient, target.hubEntityId, terms.expectedPayout);
};

export const preparePayoutCommand = async (
  env: RuntimeReplica, session: Session, body: Record<string, unknown>, context: PayoutContext, terms: HostedJourneyTerms,
  step: PayoutCommand, signed: boolean, operator: HostedJourneyOperator,
) => {
  try {
    requireExactBoundaryKeys(body, signed ? ['digest', 'signature'] : [], signed ? ['jPrefixSignature'] : [], 'HOSTED_PAYOUT_FIELDS_INVALID');
  } catch {
    throw new HostedWalletRequestError(400, 'HOSTED_PAYOUT_FIELDS_INVALID');
  }
  const { target } = context;
  const { replica } = target;
  const tx = await buildPayoutCommand(env, context, terms, step, operator);
  const command = buildUnsignedEntityCommand(env, replica.state, replica.signerId, [buildCollectiveEntityProposalTx(replica.signerId, [tx])]);
  const digest = hashEntityCommand(command);
  const drafts = session.preparedCommands;
  if (!signed) {
    drafts.set(target.entityId, { digest });
    return { command, digest, typedData: hostedCommandTypedData(command), jPrefix: prepareBaseJPrefix(replica, target) };
  }
  const entry = drafts.get(target.entityId);
  if (entry?.digest !== body['digest'] || !entry) return holdJourney('HOSTED_COMMAND_NOT_PREPARED');
  const proof = requireHostedCommandProof(env, { replica, command, digest }, body);
  const candidate = await prepareEntityTransactionForSigning(env, withSignedBasePrefix(env, terms.recipient, replica, body['jPrefixSignature']), proof);
  if (candidate.kind !== 'prepared') return holdJourney(candidate.reason);
  const manifest = buildHostedFrameManifest(replica, target.hubEntityId, candidate);
  if (manifest.status === 'awaitingFrameSignatures') entry.draft = {
    frame: manifest.frame, afterRuntimeHeight: env.state.height, targetEntityId: target.hubEntityId, payout: { step, termsDigest: journeyTermsDigest(terms) },
  };
  return { ...manifest, command: proof, digest };
};
