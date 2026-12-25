// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import "../Types.sol";

/// @notice Single-slot packed governance reserve checkpoint (`uint48 ts` + `uint208 value` = 256 bits).
struct GovCheckpoint {
  uint48 ts;
  uint208 value;
}

/// @notice Historical CONTROL and DIVIDEND reserves in Depository storage.
/// @dev Depository and Court share this fixed slot. Ordinary token movements
/// skip checkpoint writes. Voting reads the last checkpoint before the vote.
struct GovReserveCheckpointStore {
  // Fast 256-bit presence mask for tokenId < 256: avoids keccak256 + mapping
  // SLOAD on every non-governance reserve mutation (USDC/USDT/WETH/etc.),
  // preserving the 15M-gas BatchBounds liveness envelope on 256-pair R2C batches.
  uint256 govShareMask;
  mapping(uint256 => bool) isGovShareToken;
  mapping(bytes32 => mapping(uint256 => GovCheckpoint[])) traces;
  // Appended inside the namespaced slot (zero impact on DEPOSITORY_SLOTS 0..16):
  // historical bilateral Account collateral keyed by keccak256(orderedAccountKey(a, b)).
  mapping(bytes32 => mapping(uint256 => GovCheckpoint[])) collateralTraces;
}

bytes32 constant GOV_RESERVE_CHECKPOINTS_SLOT =
  0x6b2f6c786e2e6465706f7369746f72792e676f762e636865636b706f696e7473;

library GovReserveCheckpoints {
  function _store() private pure returns (GovReserveCheckpointStore storage s) {
    bytes32 slot = GOV_RESERVE_CHECKPOINTS_SLOT;
    assembly ("memory-safe") {
      s.slot := slot
    }
  }

  /// @notice Mark an internal Depository tokenId as a checkpointed CONTROL or DIVIDEND share.
  function markGovShareToken(uint256 tokenId) internal {
    GovReserveCheckpointStore storage s = _store();
    if (tokenId < 256) {
      s.govShareMask |= (uint256(1) << tokenId);
    } else {
      s.isGovShareToken[tokenId] = true;
    }
  }

  /// @notice True when `tokenId` is a checkpointed CONTROL or DIVIDEND share token.
  function isGovShareToken(uint256 tokenId) internal view returns (bool) {
    GovReserveCheckpointStore storage s = _store();
    if (tokenId < 256) {
      return (s.govShareMask & (uint256(1) << tokenId)) != 0;
    }
    return s.isGovShareToken[tokenId];
  }

  function _recordCheckpoint(GovCheckpoint[] storage arr, uint256 newBalance) private {
    if (newBalance > type(uint208).max) revert E3();
    uint256 len = arr.length;
    uint48 nowTs = uint48(block.timestamp);
    if (len > 0 && arr[len - 1].ts == nowTs) {
      arr[len - 1].value = uint208(newBalance);
    } else {
      arr.push(GovCheckpoint({ts: nowTs, value: uint208(newBalance)}));
    }
  }

  function _lookupCheckpoint(GovCheckpoint[] storage arr, uint48 timestamp) private view returns (uint256) {
    uint256 len = arr.length;
    if (len == 0 || arr[0].ts > timestamp) return 0;
    if (arr[len - 1].ts <= timestamp) return arr[len - 1].value;
    uint256 lo = 0;
    uint256 hi = len - 1;
    while (lo < hi) {
      uint256 mid = (lo + hi + 1) >> 1;
      if (arr[mid].ts <= timestamp) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return arr[lo].value;
  }

  /// @notice Append or overwrite-in-place the checkpoint at `block.timestamp` when
  ///         `tokenId` is a CONTROL or DIVIDEND share.
  /// @dev No-op for all non-governance tokens (single warm bitmask SLOAD, zero SSTORE).
  function record(bytes32 entity, uint256 tokenId, uint256 newBalance) internal {
    if (!isGovShareToken(tokenId)) return;
    _recordCheckpoint(_store().traces[entity][tokenId], newBalance);
  }

  /// @notice Historical settled reserve of `entity` for `tokenId` as of `timestamp`.
  function balanceAt(bytes32 entity, uint256 tokenId, uint48 timestamp) internal view returns (uint256) {
    if (!isGovShareToken(tokenId)) return 0;
    return _lookupCheckpoint(_store().traces[entity][tokenId], timestamp);
  }

  /// @notice Checkpoint bilateral Account collateral for CONTROL/DIVIDEND share tokens.
  /// @dev Must be called at ALL 4 collateral mutation sites (processR2C, processC2R,
  ///      _settleDiffs, and DepositoryOps.applyAccountDelta). No-op for non-gov tokens.
  function recordCollateral(bytes memory acctKey, uint256 tokenId, uint256 newBalance) internal {
    if (!isGovShareToken(tokenId)) return;
    _recordCheckpoint(_store().collateralTraces[keccak256(acctKey)][tokenId], newBalance);
  }

  /// @notice Historical bilateral Account collateral of ordered pair `(a, b)` at `timestamp`.
  function collateralBalanceAt(bytes32 a, bytes32 b, uint256 tokenId, uint48 timestamp) internal view returns (uint256) {
    if (!isGovShareToken(tokenId)) return 0;
    bytes32 keyHash = keccak256(orderedAccountKey(a, b));
    return _lookupCheckpoint(_store().collateralTraces[keyHash][tokenId], timestamp);
  }
}
