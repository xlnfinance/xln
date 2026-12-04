// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import "../Types.sol";

/// @notice Single-slot packed governance reserve checkpoint (`uint48 ts` + `uint208 value` = 256 bits).
struct GovCheckpoint {
  uint48 ts;
  uint208 value;
}

/// @notice Namespaced storage for historical settled reserves of Class A CONTROL shares.
/// @dev ARCHITECTURAL INVARIANT (Zero-Tax Anti-Flash-Loan Checkpointing):
///      1. Lives at a fixed EIP-7201-style slot inside Depository storage, reachable
///         from both Depository and the linked Account library (DELEGATECALL) without
///         shifting any earlier Depository storage slot (`DEPOSITORY_SLOTS` 0..13 stay
///         byte-for-byte intact for `eth_getProof` state anchors).
///      2. Populated EXCLUSIVELY for EntityRegistry Class A CONTROL share tokens
///         (`isGovShareToken[tokenId] == true`). Ordinary settlement assets (USDC,
///         USDT, WETH, ERC721, DIVIDEND) incur ZERO extra SSTORE writes.
///      3. Because every reserve mutation in XLN (E2R, R2E, R2R, R2C, C2R,
///         settlements, FIFO debt enforcement, mint, onERC1155Received, and dispute
///         finalization) funnels through `Account._increaseReserve` and
///         `Account._decreaseReserve`, no reserve transition can ever bypass the
///         checkpoint trace.
///      4. Querying `balanceAt(entity, tokenId, snapshotTs)` with `snapshotTs < block.timestamp`
///         makes same-block or single-transaction flash-loan CONTROL capture
///         mathematically impossible (voting power = 0).
struct GovReserveCheckpointStore {
  // Fast 256-bit presence mask for tokenId < 256: avoids keccak256 + mapping
  // SLOAD on every non-governance reserve mutation (USDC/USDT/WETH/etc.),
  // preserving the 15M-gas BatchBounds liveness envelope on 256-pair R2C batches.
  uint256 govShareMask;
  mapping(uint256 => bool) isGovShareToken;
  mapping(bytes32 => mapping(uint256 => GovCheckpoint[])) traces;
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

  /// @notice Mark an internal Depository tokenId as a checkpointed Class A CONTROL share.
  function markGovShareToken(uint256 tokenId) internal {
    GovReserveCheckpointStore storage s = _store();
    if (tokenId < 256) {
      s.govShareMask |= (uint256(1) << tokenId);
    }
    s.isGovShareToken[tokenId] = true;
  }

  /// @notice True when `tokenId` is a checkpointed Class A CONTROL share token.
  function isGovShareToken(uint256 tokenId) internal view returns (bool) {
    GovReserveCheckpointStore storage s = _store();
    if (tokenId < 256) {
      return (s.govShareMask & (uint256(1) << tokenId)) != 0;
    }
    return s.isGovShareToken[tokenId];
  }

  /// @notice Append or overwrite-in-place the checkpoint at `block.timestamp` when
  ///         `tokenId` is a Class A CONTROL share.
  /// @dev No-op for all non-governance tokens (single warm bitmask SLOAD, zero SSTORE).
  function record(bytes32 entity, uint256 tokenId, uint256 newBalance) internal {
    GovReserveCheckpointStore storage s = _store();
    if (tokenId < 256) {
      if ((s.govShareMask & (uint256(1) << tokenId)) == 0) return;
    } else if (!s.isGovShareToken[tokenId]) {
      return;
    }
    if (newBalance > type(uint208).max) revert E3();
    GovCheckpoint[] storage arr = s.traces[entity][tokenId];
    uint256 len = arr.length;
    uint48 nowTs = uint48(block.timestamp);
    if (len > 0 && arr[len - 1].ts == nowTs) {
      arr[len - 1].value = uint208(newBalance);
    } else {
      arr.push(GovCheckpoint({ts: nowTs, value: uint208(newBalance)}));
    }
  }

  /// @notice Historical settled reserve of `entity` for `tokenId` as of `timestamp`.
  /// @dev Returns 0 for non-governance tokens or before the first checkpoint.
  ///      Uses exact upper-bound binary search over monotonically non-decreasing `ts`.
  function balanceAt(bytes32 entity, uint256 tokenId, uint48 timestamp) internal view returns (uint256) {
    if (!isGovShareToken(tokenId)) return 0;
    GovCheckpoint[] storage arr = _store().traces[entity][tokenId];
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
}
