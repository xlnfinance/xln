import type {
  AccountDisputeHanko,
  AccountAckFrame,
  AccountFrameProposal,
} from '../../../types/account';
import type { HankoString } from '../../../types/hanko';
import { hasNonEmptyString } from '../../../support/boundary-guards';

type CertifiedDisputeHanko = AccountDisputeHanko & { hanko: HankoString };

export type CertifiedAccountFrameProposal = AccountFrameProposal & {
  frameHanko: HankoString;
  disputeHanko?: CertifiedDisputeHanko;
};

export type CertifiedAccountAckFrame = AccountAckFrame & {
  frameHanko: HankoString;
  disputeHanko?: CertifiedDisputeHanko;
};

const hasCertifiedOptionalDisputeHanko = (disputeHanko: AccountDisputeHanko | undefined): boolean =>
  disputeHanko === undefined || hasNonEmptyString(disputeHanko.hanko);

export const isCertifiedAccountFrameProposal = (
  proposal: AccountFrameProposal,
): proposal is CertifiedAccountFrameProposal => hasNonEmptyString(proposal.frameHanko)
  && hasCertifiedOptionalDisputeHanko(proposal.disputeHanko);

export const isCertifiedAccountAckFrame = (
  ack: AccountAckFrame,
): ack is CertifiedAccountAckFrame => hasNonEmptyString(ack.frameHanko)
  && hasCertifiedOptionalDisputeHanko(ack.disputeHanko);

export const requireCertifiedAccountFrameProposal = (
  proposal: AccountFrameProposal,
): CertifiedAccountFrameProposal => {
  if (!isCertifiedAccountFrameProposal(proposal)) {
    throw new Error(`ACCOUNT_FRAME_PROPOSAL_CERTIFICATION_INCOMPLETE:${proposal.frame.stateHash}`);
  }
  return proposal;
};

export const requireCertifiedAccountAckFrame = (
  ack: AccountAckFrame,
): CertifiedAccountAckFrame => {
  if (!isCertifiedAccountAckFrame(ack)) {
    throw new Error(`ACCOUNT_ACK_FRAME_CERTIFICATION_INCOMPLETE:${ack.frameHash}`);
  }
  return ack;
};
