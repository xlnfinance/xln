// SPDX-License-Identifier: AGPL-3.0
pragma solidity ^0.8.24;

interface IEntityRegistry {
  function verifyHankoSignature(bytes calldata hankoData, bytes32 hash)
    external
    view
    returns (bytes32 entityId, bool success);

  function verifyCounterDisputeHanko(bytes calldata hankoData, bytes32 hash)
    external
    view
    returns (bytes32 entityId, bool success);

  function verifyCurrentHankoSignature(bytes calldata hankoData, bytes32 hash)
    external
    view
    returns (bytes32 entityId, bool success);

  /// @notice Minimum watchtower appointment sequence an entity still honours.
  function watchtowerMinSequence(bytes32 entityId) external view returns (uint256);

  /// @notice Per-counterparty watchtower appointment sequence fence.
  function watchtowerPairMinSequence(bytes32 entityId, bytes32 counterentity) external view returns (uint256);

  /// @notice Historical Class A CONTROL ERC-1155 custody balance of an approved Depository at `timestamp`.
  function depositoryControlBalanceAt(uint256 controlTokenId, address depository, uint48 timestamp)
    external
    view
    returns (uint256);

  /// @notice Fixed Class A CONTROL total supply for every registered entity.
  function TOTAL_CONTROL_SUPPLY() external view returns (uint256);

  /// @notice True when at least 1 Class A CONTROL share circulates outside both
  ///         `entityTreasury(entityNumber)` and the issuer's own Depository reserves
  ///         either now or at the prior-second checkpoint.
  function hasExternalCirculatingControl(uint256 entityNumber) external view returns (bool);

  /// @notice True when at least 1 Class B DIVIDEND share circulates outside both
  ///         `entityTreasury(entityNumber)` and the issuer's own Depository reserves
  ///         either now or at the prior-second checkpoint.
  function hasExternalCirculatingDividend(uint256 entityNumber) external view returns (bool);
}
