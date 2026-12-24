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

/** `Court._counterProofCommitment`: the one newer proof that the starter's counter arguments fit. */
export const counterProofCommitment = (
  nonce: number,
  proposerIsLeft: boolean,
  proofBodyHash: string,
): string => ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
  ['uint256', 'bool', 'bytes32'],
  [nonce, proposerIsLeft, proofBodyHash],
));

/** `Court._counterStarterArgumentsCommitment`: the only starter arguments that the chain takes with this final proof. */
export const starterArgumentsFor = (
  dispute: Readonly<{
    initialProofbodyHash: string;
    starterInitialArguments: string;
    starterCounterArguments: string;
    starterCounterProofCommitment: string;
  }>,
  final: Readonly<{ nonce: number; proposerIsLeft: boolean; proofBodyHash: string }>,
): string => {
  if (final.proofBodyHash.toLowerCase() === dispute.initialProofbodyHash.toLowerCase()) return dispute.starterInitialArguments;
  const commitment = counterProofCommitment(final.nonce, final.proposerIsLeft, final.proofBodyHash);
  return commitment === dispute.starterCounterProofCommitment.toLowerCase() ? dispute.starterCounterArguments : '0x';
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
  starterCounterProofCommitment: string,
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
      starterCounterProofCommitment,
      counterNonce,
      counterProofbodyHash,
      counterProposerIsLeft,
    ],
  ),
);
