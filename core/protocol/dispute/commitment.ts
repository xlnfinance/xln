import { ethers } from 'ethers';

const ABI_CODER = ethers.AbiCoder.defaultAbiCoder();

// Account.sol binds the start time and both response windows. Use the same
// preimage for a wallet timeout exit and a watchtower counter-dispute.
export const disputeArgumentCommitment = (
  value: string,
  startedByLeft: boolean,
  disputeStartTimestamp: bigint,
): string =>
  ethers.keccak256(ABI_CODER.encode(['bytes', 'bool', 'uint256'], [value, startedByLeft, disputeStartTimestamp]));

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
): string =>
  ethers.keccak256(
    ethers.solidityPacked(
      [
        'uint256',
        'bool',
        'bool',
        'uint256',
        'uint32',
        'uint32',
        'bytes32',
        'uint256',
        'bytes32',
        'bytes32',
        'bytes32',
        'uint256',
        'bytes32',
        'bool',
      ],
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
