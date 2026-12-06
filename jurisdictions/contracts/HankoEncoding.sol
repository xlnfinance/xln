// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import "./Types.sol";

library HankoEncoding {
  bytes32 private constant EIP712_DOMAIN_TYPEHASH =
    keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
  bytes32 private constant DEPOSITORY_BATCH_TYPEHASH =
    keccak256("DepositoryBatch(bytes32 entityId,uint256 nonce,bytes32 encodedBatchHash)");
  bytes32 private constant ACCOUNT_DISPUTE_PROOF_TYPEHASH =
    keccak256("AccountDisputeProof(bytes accountKey,uint256 nonce,bool proposerIsLeft,bytes32 proofBodyHash,bytes32 watchSeed)");

  function depositoryDomainSeparator(uint256 chainId, address contractAddress) internal pure returns (bytes32) {
    return keccak256(abi.encode(EIP712_DOMAIN_TYPEHASH, keccak256("XLN"), keccak256("1"), chainId, contractAddress));
  }

  function encodeBatch(
    bytes32 entityId,
    uint256 chainId,
    address contractAddress,
    bytes memory encodedBatch,
    uint256 nonce
  ) internal pure returns (bytes memory) {
    bytes32 structHash = keccak256(abi.encode(DEPOSITORY_BATCH_TYPEHASH, entityId, nonce, keccak256(encodedBatch)));
    return abi.encodePacked(hex"1901", depositoryDomainSeparator(chainId, contractAddress), structHash);
  }

  function encodeCooperativeUpdate(
    uint256 chainId,
    address contractAddress,
    bytes memory accountKey,
    uint256 nonce,
    SettlementDiff[] memory diffs,
    uint256[] memory forgiveDebtsInTokenIds
  ) internal pure returns (bytes memory) {
    return abi.encode(
      MessageType.CooperativeUpdate,
      chainId,
      contractAddress,
      accountKey,
      nonce,
      diffs,
      forgiveDebtsInTokenIds
    );
  }

  function encodeDisputeProof(
    uint256 chainId,
    address contractAddress,
    bytes memory accountKey,
    uint256 nonce,
    bool proposerIsLeft,
    bytes32 proofbodyHash,
    bytes32 watchSeed
  ) internal pure returns (bytes memory) {
    // Both sides share an account key. The role and nonce bind a proof to its
    // dispute transition, so a valid signature cannot certify the other side.
    bytes32 structHash = keccak256(abi.encode(
      ACCOUNT_DISPUTE_PROOF_TYPEHASH,
      keccak256(accountKey),
      nonce,
      proposerIsLeft,
      proofbodyHash,
      watchSeed
    ));
    return abi.encodePacked(hex"1901", depositoryDomainSeparator(chainId, contractAddress), structHash);
  }

  function encodeFinalDisputeProof(
    uint256 chainId,
    address contractAddress,
    bytes memory accountKey,
    uint256 finalNonce
  ) internal pure returns (bytes memory) {
    return abi.encode(
      MessageType.FinalDisputeProof,
      chainId,
      contractAddress,
      accountKey,
      finalNonce
    );
  }

  function encodeCooperativeDisputeProof(
    uint256 chainId,
    address contractAddress,
    bytes memory accountKey,
    uint256 nonce,
    bytes32 proofbodyHash,
    bytes32 starterInitialArgumentsHash
  ) internal pure returns (bytes memory) {
    return abi.encode(
      MessageType.CooperativeDisputeProof,
      chainId,
      contractAddress,
      accountKey,
      nonce,
      proofbodyHash,
      starterInitialArgumentsHash
    );
  }

  function encodeWatchtowerCounterDispute(
    bytes32 domainSeparator,
    uint256 chainId,
    address contractAddress,
    address tower,
    bytes32 entityId,
    bytes32 counterentity,
    uint256 finalNonce,
    bytes32 finalProofbodyHash,
    uint256 lastResortWindowSeconds,
    uint256 appointmentSequence
  ) internal pure returns (bytes memory) {
    return abi.encode(
      domainSeparator,
      chainId,
      contractAddress,
      tower,
      entityId,
      counterentity,
      finalNonce,
      finalProofbodyHash,
      lastResortWindowSeconds,
      appointmentSequence
    );
  }

  function encodeEntityTransfer(
    uint256 chainId,
    address contractAddress,
    uint256 entityNumber,
    uint256 boardEpoch,
    address to,
    uint256 tokenId,
    uint256 amount,
    uint256 actionNonce
  ) internal pure returns (bytes memory) {
    return abi.encodePacked(
      "ENTITY_TRANSFER",
      chainId,
      contractAddress,
      entityNumber,
      boardEpoch,
      to,
      tokenId,
      amount,
      actionNonce
    );
  }

  function encodeReleaseControlShares(
    uint256 chainId,
    address contractAddress,
    uint256 entityNumber,
    uint256 boardEpoch,
    address depository,
    uint256 controlAmount,
    uint256 dividendAmount,
    string memory purpose,
    uint256 actionNonce
  ) internal pure returns (bytes memory) {
    return abi.encodePacked(
      "RELEASE_CONTROL_SHARES",
      chainId,
      contractAddress,
      entityNumber,
      boardEpoch,
      depository,
      controlAmount,
      dividendAmount,
      keccak256(bytes(purpose)),
      actionNonce
    );
  }

  function encodeCancelEntityProviderAction(
    uint256 chainId,
    address contractAddress,
    uint256 entityNumber,
    uint256 boardEpoch,
    uint256 actionNonce,
    bytes32 cancelledActionHash,
    uint8 cancelledActionKind
  ) internal pure returns (bytes memory) {
    return abi.encodePacked(
      "CANCEL_ENTITY_PROVIDER_ACTION",
      chainId,
      contractAddress,
      entityNumber,
      boardEpoch,
      actionNonce,
      cancelledActionHash,
      cancelledActionKind
    );
  }

  function encodeBoardProposal(
    bytes32 domainSeparator,
    uint256 chainId,
    address contractAddress,
    bytes32 entityId,
    uint256 boardEpoch,
    bytes32 newBoardHash,
    uint8 authority,
    uint256 actionNonce
  ) internal pure returns (bytes memory) {
    return abi.encode(
      domainSeparator,
      chainId,
      contractAddress,
      entityId,
      boardEpoch,
      newBoardHash,
      authority,
      actionNonce
    );
  }

  function encodeBoardProposalCancel(
    bytes32 domainSeparator,
    uint256 chainId,
    address contractAddress,
    bytes32 entityId,
    uint256 boardEpoch,
    bytes32 proposedBoardHash,
    uint8 proposedBy,
    uint8 cancelledBy,
    uint256 actionNonce
  ) internal pure returns (bytes memory) {
    return abi.encode(
      domainSeparator,
      chainId,
      contractAddress,
      entityId,
      boardEpoch,
      proposedBoardHash,
      proposedBy,
      cancelledBy,
      actionNonce
    );
  }

  function encodeWatchtowerMinSequence(
    uint256 chainId,
    address contractAddress,
    uint256 entityNumber,
    uint256 boardEpoch,
    uint256 newMinimum,
    uint256 actionNonce
  ) internal pure returns (bytes memory) {
    return abi.encodePacked(
      "WATCHTOWER_MIN_SEQUENCE",
      chainId,
      contractAddress,
      entityNumber,
      boardEpoch,
      newMinimum,
      actionNonce
    );
  }
}
