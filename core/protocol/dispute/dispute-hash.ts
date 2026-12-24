import { ethers } from 'ethers';

/**
 * Court's account dispute hash (`Court._encodeDisputeHash` with
 * `Court._argumentCommitment`). The watchtower compares it with
 * `_accounts(key).disputeHash`; DisputeHashVector.test.ts pins it to storage.
 */
export const disputeArgumentCommitment = (
  value: string,
  startedByLeft: boolean,
  disputeStartTimestamp: bigint,
): string => ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
  ['bytes', 'bool', 'uint256'],
  [value, startedByLeft, disputeStartTimestamp],
));

/**
 * `Court._counterStarterArgumentsCommitment`: the only starter arguments that the chain takes with this final body.
 * The initial body takes the initial arguments, the named counter body takes the counter arguments, any other body
 * takes none.
 */
export const starterArgumentsFor = (
  dispute: Readonly<{
    initialProofbodyHash: string;
    starterInitialArguments: string;
    starterCounterArguments: string;
    starterCounterProofbodyHash: string;
  }>,
  finalProofbodyHash: string,
): string => {
  const body = finalProofbodyHash.toLowerCase();
  if (body === dispute.initialProofbodyHash.toLowerCase()) return dispute.starterInitialArguments;
  return body === dispute.starterCounterProofbodyHash.toLowerCase() ? dispute.starterCounterArguments : '0x';
};

export const encodeDisputeHash = (
  initialNonce: number,
  startedByLeft: boolean,
  initialProposerIsLeft: boolean,
  disputeTimeout: bigint,
  leftResponseSeconds: bigint,
  rightResponseSeconds: bigint,
  initialProofbodyHash: string,
  disputeStartTimestamp: bigint,
  starterInitialArgumentsCommitment: string,
  starterCounterArgumentsCommitment: string,
  starterCounterProofbodyHash: string,
  counterNonce: bigint,
  counterProofbodyHash: string,
  counterProposerIsLeft: boolean,
): string => ethers.keccak256(
  ethers.solidityPacked(
    ['uint256', 'bool', 'bool', 'uint256', 'uint32', 'uint32', 'bytes32', 'uint256', 'bytes32', 'bytes32', 'bytes32', 'uint256', 'bytes32', 'bool'],
    [
      BigInt(initialNonce),
      startedByLeft,
      initialProposerIsLeft,
      disputeTimeout,
      leftResponseSeconds,
      rightResponseSeconds,
      initialProofbodyHash,
      disputeStartTimestamp,
      starterInitialArgumentsCommitment,
      starterCounterArgumentsCommitment,
      starterCounterProofbodyHash,
      counterNonce,
      counterProofbodyHash,
      counterProposerIsLeft,
    ],
  ),
);
