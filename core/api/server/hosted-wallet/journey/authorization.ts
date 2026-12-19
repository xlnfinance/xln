import { TypedDataEncoder } from 'ethers';
import { encodeCanonicalConsensusBytes } from '../../../../protocol/serialization/binary-codec';
import { keccakBytesHash } from '../../../../protocol/crypto/keccak-text';
import type { HostedJourneyStep, JourneyCalls, JourneyGas } from './chain';
import type { JourneyFees } from './fees';
import type { journeyLegView } from './market';

type HostedJourneyLeg = ReturnType<typeof journeyLegView>;
export type HostedJourneyTerms = Readonly<{
  runId: string;
  runtimeId: string;
  recipient: string;
  source: HostedJourneyLeg;
  target: HostedJourneyLeg;
  amount: bigint;
  targetGross: bigint;
  expectedPayout: bigint;
  minimumPayout: bigint;
  hubFee: bigint;
  makerRouteHash: string;
  makerExpiresAt: number;
  priceTicks: bigint;
  expiresAt: number;
  policyVersion: number;
  hubTariffHash: string;
  sourceGas: JourneyGas & { approvalGasLimit: bigint };
  targetGas: JourneyGas;
  coverGas: JourneyGas;
  coverPayer: string;
  calls: JourneyCalls;
}>;

export const typedAuthorization = (terms: HostedJourneyTerms) => {
  const { runId, recipient, source, target, amount, hubFee, expectedPayout, minimumPayout, expiresAt } = terms;
  const domain = {
    name: 'XLN Hosted Journey',
    version: '1',
    chainId: source.chainId,
    verifyingContract: source.depositoryAddress,
  };
  const types = {
    HostedJourney: [
      { name: 'runId', type: 'string' },
      { name: 'recipient', type: 'address' },
      { name: 'sourceEntity', type: 'bytes32' },
      { name: 'targetEntity', type: 'bytes32' },
      { name: 'targetChainId', type: 'uint256' },
      { name: 'amount', type: 'uint256' },
      { name: 'hubFee', type: 'uint256' },
      { name: 'expectedPayout', type: 'uint256' },
      { name: 'minimumPayout', type: 'uint256' },
      { name: 'expiresAt', type: 'uint256' },
      { name: 'termsHash', type: 'bytes32' },
    ],
  };
  const message = {
    runId,
    recipient,
    sourceEntity: source.entityId,
    targetEntity: target.entityId,
    targetChainId: target.chainId,
    amount,
    hubFee,
    expectedPayout,
    minimumPayout,
    expiresAt,
    termsHash: keccakBytesHash(encodeCanonicalConsensusBytes(terms)),
  };
  return { domain, types, message };
};

export const journeyTermsDigest = (terms: HostedJourneyTerms): string => {
  const { domain, types, message } = typedAuthorization(terms);
  return TypedDataEncoder.hash(domain, types, message);
};

export const authorizationView = (
  terms: HostedJourneyTerms, stage: HostedJourneyStep, authorized: boolean, feeEstimates: Partial<JourneyFees>,
) => {
  const { domain, types, message } = typedAuthorization(terms);
  return {
    status: authorized ? 'authorized' : 'awaitingAuthorization',
    terms,
    feeEstimates,
    stage,
    digest: TypedDataEncoder.hash(domain, types, message),
    typedData: TypedDataEncoder.getPayload(domain, types, message),
  };
};
