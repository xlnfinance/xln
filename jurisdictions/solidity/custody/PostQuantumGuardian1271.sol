// SPDX-License-Identifier: AGPL-3.0-only
pragma solidity ^0.8.24;

/// @title PostQuantumGuardian1271
/// @notice Standalone ERC-1271 post-quantum signer for HankoVerifier boards.
///         Mode 0x01: pure-EVM XMSS-Keccak256 (w = 16, 67 chains, height 4..8).
///         Mode 0x02: EIP-8051 ML-DSA-65 precompile (when configured).
/// @dev Zero bytes added to Depository, Court, or EntityRegistry.
contract PostQuantumGuardian1271 {
  bytes4 internal constant ERC1271_MAGIC = 0x1626ba7e;
  bytes4 internal constant ERC1271_INVALID = 0xffffffff;

  uint8 internal constant MODE_XMSS_KECCAK256 = 0x01;
  uint8 internal constant MODE_ML_DSA_65 = 0x02;

  uint8 internal constant MIN_XMSS_HEIGHT = 4;
  uint8 internal constant MAX_XMSS_HEIGHT = 8;

  uint256 private constant WOTS_LEN = 67;
  uint256 private constant WOTS_MAX_STEP = 15;
  uint256 private constant WOTS_SIG_OFFSET = 5;
  uint256 private constant XMSS_PROOF_OFFSET = 5 + WOTS_LEN * 32; // 2149

  uint256 private constant ML_DSA_65_PUBKEY_LEN = 1952;
  uint256 private constant ML_DSA_65_SIG_LEN = 3309;
  uint256 private constant ML_DSA_65_TOTAL_LEN = 1 + ML_DSA_65_PUBKEY_LEN + ML_DSA_65_SIG_LEN;

  bytes32 internal constant ROTATE_TYPEHASH = keccak256("XLN_PQ_GUARDIAN_ROTATE");
  bytes32 internal constant ERC1271_TYPEHASH = keccak256("XLN_PQ_GUARDIAN_ERC1271");

  address public immutable eip8051Precompile;

  uint64 public constant ROTATION_GRACE_PERIOD = 7 days;

  // Packed into one storage slot to minimize bytecode and SLOAD/SSTORE cost.
  uint32 public epoch;
  uint8 public xmssHeight;
  uint32 public previousEpoch;
  uint8 public previousXmssHeight;
  uint64 public previousValidUntil;

  bytes32 public xmssRoot;
  bytes32 public pubSeed;
  bytes32 public mlDsa65PublicKeyHash;

  bytes32 public previousXmssRoot;
  bytes32 public previousPubSeed;
  bytes32 public previousMlDsa65PublicKeyHash;

  error InvalidXmssConfig();
  error InvalidXmssHeight();
  error InvalidNextEpoch();
  error InvalidRotationSignature();

  event EpochRotated(
    uint32 indexed previousEpoch,
    uint32 indexed newEpoch,
    bytes32 newXmssRoot,
    bytes32 newPubSeed,
    uint8 newXmssHeight,
    bytes32 newMlDsa65PublicKeyHash
  );

  constructor(
    uint32 initialEpoch,
    bytes32 initialXmssRoot,
    bytes32 initialPubSeed,
    uint8 initialXmssHeight,
    bytes32 initialMlDsa65PublicKeyHash,
    address initialEip8051Precompile
  ) {
    if (initialXmssRoot == bytes32(0) || initialPubSeed == bytes32(0)) revert InvalidXmssConfig();
    if (initialXmssHeight < MIN_XMSS_HEIGHT || initialXmssHeight > MAX_XMSS_HEIGHT) revert InvalidXmssHeight();
    epoch = initialEpoch;
    xmssRoot = initialXmssRoot;
    pubSeed = initialPubSeed;
    xmssHeight = initialXmssHeight;
    mlDsa65PublicKeyHash = initialMlDsa65PublicKeyHash;
    eip8051Precompile = initialEip8051Precompile;
  }

  /// @notice Domain-separated rotation digest bound to chainId, contract address, and epochs.
  function computeRotationDigest(
    uint32 currentEpoch,
    uint32 newEpoch,
    bytes32 newXmssRoot,
    bytes32 newPubSeed,
    uint8 newXmssHeight,
    bytes32 newMlDsa65PublicKeyHash
  ) public view returns (bytes32) {
    return keccak256(
      abi.encode(
        ROTATE_TYPEHASH,
        block.chainid,
        address(this),
        currentEpoch,
        newEpoch,
        newXmssRoot,
        newPubSeed,
        newXmssHeight,
        newMlDsa65PublicKeyHash
      )
    );
  }

  /// @notice Domain-separated ERC-1271 digest bound to chainId, contract address, and epoch.
  function computeErc1271Digest(bytes32 appHash) public view returns (bytes32) {
    return computeErc1271DigestForEpoch(epoch, appHash);
  }

  /// @notice Domain-separated ERC-1271 digest for an explicit epoch (current or grace-window previous).
  function computeErc1271DigestForEpoch(uint32 targetEpoch, bytes32 appHash) public view returns (bytes32) {
    return keccak256(abi.encode(ERC1271_TYPEHASH, block.chainid, address(this), targetEpoch, appHash));
  }

  /// @notice ERC-1271 signature verification. Accepts the current epoch, or the immediately
  ///         previous epoch during its 7-day grace window after rotation.
  function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
    if (_verifyCurrent(computeErc1271Digest(hash), signature)) return ERC1271_MAGIC;
    if (block.timestamp < previousValidUntil) {
      if (_verifyPrevious(computeErc1271DigestForEpoch(previousEpoch, hash), signature)) {
        return ERC1271_MAGIC;
      }
    }
    return ERC1271_INVALID;
  }

  /// @notice Rotate to the strictly next epoch using a valid current-epoch PQ signature.
  ///         Monotonic epoch (`newEpoch == epoch + 1`) prevents cross-epoch replay.
  function rotateEpoch(
    uint32 newEpoch,
    bytes32 newXmssRoot,
    bytes32 newPubSeed,
    uint8 newXmssHeight,
    bytes32 newMlDsa65PublicKeyHash,
    bytes calldata currentPqSignature
  ) external {
    uint32 currentEpoch = epoch;
    if (newEpoch != currentEpoch + 1) revert InvalidNextEpoch();
    if (newXmssRoot == bytes32(0) || newPubSeed == bytes32(0)) revert InvalidXmssConfig();
    if (newXmssHeight < MIN_XMSS_HEIGHT || newXmssHeight > MAX_XMSS_HEIGHT) revert InvalidXmssHeight();

    bytes32 digest = computeRotationDigest(
      currentEpoch,
      newEpoch,
      newXmssRoot,
      newPubSeed,
      newXmssHeight,
      newMlDsa65PublicKeyHash
    );
    if (!_verifyCurrent(digest, currentPqSignature)) revert InvalidRotationSignature();

    previousEpoch = currentEpoch;
    previousXmssHeight = xmssHeight;
    previousXmssRoot = xmssRoot;
    previousPubSeed = pubSeed;
    previousMlDsa65PublicKeyHash = mlDsa65PublicKeyHash;
    previousValidUntil = uint64(block.timestamp + ROTATION_GRACE_PERIOD);

    epoch = newEpoch;
    xmssRoot = newXmssRoot;
    pubSeed = newPubSeed;
    xmssHeight = newXmssHeight;
    mlDsa65PublicKeyHash = newMlDsa65PublicKeyHash;

    emit EpochRotated(
      currentEpoch,
      newEpoch,
      newXmssRoot,
      newPubSeed,
      newXmssHeight,
      newMlDsa65PublicKeyHash
    );
  }

  function _verifyCurrent(bytes32 hash, bytes calldata signature) internal view returns (bool) {
    return _verifyWithKeys(hash, signature, xmssHeight, xmssRoot, pubSeed, mlDsa65PublicKeyHash);
  }

  function _verifyPrevious(bytes32 hash, bytes calldata signature) internal view returns (bool) {
    return _verifyWithKeys(
      hash, signature, previousXmssHeight, previousXmssRoot, previousPubSeed, previousMlDsa65PublicKeyHash
    );
  }

  function _verifyWithKeys(
    bytes32 hash,
    bytes calldata signature,
    uint8 height,
    bytes32 root,
    bytes32 seed,
    bytes32 expectedPkHash
  ) internal view returns (bool) {
    if (signature.length == 0) return false;
    uint8 mode = uint8(signature[0]);
    if (mode == MODE_XMSS_KECCAK256) return _verifyXmss(hash, signature, height, root, seed);
    if (mode == MODE_ML_DSA_65) return _verifyMlDsa65(hash, signature, expectedPkHash);
    return false;
  }

  /// @dev Mode 0x01 layout:
  ///      0x01 || uint32BE(leafIndex) || bytes32[67] wotsSig || bytes32[H] merkleProof
  ///      Step hash: keccak256(pubSeed || uint32BE(leafIndex) || uint8(chain) || uint8(step) || node)
  ///      Leaf hash: keccak256(0x00 || pubSeed || uint32BE(leafIndex) || pk_0 || ... || pk_66)
  ///      Node hash: keccak256(0x01 || pubSeed || uint32BE(level) || uint32BE(parentIndex) || left || right)
  function _verifyXmss(
    bytes32 digest,
    bytes calldata signature,
    uint8 heightValue,
    bytes32 expectedRoot,
    bytes32 seed
  ) private pure returns (bool) {
    uint256 height = uint256(heightValue);
    if (signature.length != XMSS_PROOF_OFFSET + height * 32) return false;

    uint32 leafIndex = uint32(bytes4(signature[1:5]));
    if (leafIndex >= (uint32(1) << uint32(height))) return false;

    uint256 sigOffset;
    assembly ("memory-safe") {
      sigOffset := signature.offset
    }

    bytes32 leaf = _computeXmssLeaf(digest, seed, leafIndex, sigOffset);
    bytes32 computedRoot = _foldMerkleProof(leaf, seed, leafIndex, height, sigOffset + XMSS_PROOF_OFFSET);
    return computedRoot == expectedRoot;
  }

  function _computeXmssLeaf(
    bytes32 digest,
    bytes32 seed,
    uint32 leafIndex,
    uint256 sigOffset
  ) private pure returns (bytes32 leaf) {
    uint256 d = uint256(digest);
    assembly ("memory-safe") {
      let stepBuf := mload(0x40)
      let leafBuf := add(stepBuf, 96)
      mstore(0x40, add(leafBuf, 2208))

      // stepBuf[0..31] = pubSeed, stepBuf[32..35] = uint32BE(leafIndex)
      mstore(stepBuf, seed)
      mstore(add(stepBuf, 32), shl(224, leafIndex))

      // leafBuf[0] = 0x00, leafBuf[1..32] = pubSeed, leafBuf[33..36] = uint32BE(leafIndex)
      mstore8(leafBuf, 0x00)
      mstore(add(leafBuf, 1), seed)
      mstore(add(leafBuf, 33), shl(224, leafIndex))

      let checksum := 960
      for { let i := 0 } lt(i, 64) { i := add(i, 1) } {
        let nibble := and(shr(sub(252, mul(i, 4)), d), 0x0f)
        checksum := sub(checksum, nibble)
        let node := calldataload(add(sigOffset, add(WOTS_SIG_OFFSET, mul(i, 32))))
        mstore8(add(stepBuf, 36), i)
        for { let step := nibble } lt(step, WOTS_MAX_STEP) { step := add(step, 1) } {
          mstore8(add(stepBuf, 37), step)
          mstore(add(stepBuf, 38), node)
          node := keccak256(stepBuf, 70)
        }
        mstore(add(leafBuf, add(37, mul(i, 32))), node)
      }

      // Checksum nibbles: 3 big-endian base-16 digits of (960 - sum(m_i)).
      for { let c := 0 } lt(c, 3) { c := add(c, 1) } {
        let chain := add(64, c)
        let nibble := and(shr(sub(8, mul(c, 4)), checksum), 0x0f)
        let node := calldataload(add(sigOffset, add(WOTS_SIG_OFFSET, mul(chain, 32))))
        mstore8(add(stepBuf, 36), chain)
        for { let step := nibble } lt(step, WOTS_MAX_STEP) { step := add(step, 1) } {
          mstore8(add(stepBuf, 37), step)
          mstore(add(stepBuf, 38), node)
          node := keccak256(stepBuf, 70)
        }
        mstore(add(leafBuf, add(37, mul(chain, 32))), node)
      }

      leaf := keccak256(leafBuf, 2181)
    }
  }

  function _foldMerkleProof(
    bytes32 leaf,
    bytes32 seed,
    uint32 leafIndex,
    uint256 height,
    uint256 proofOffset
  ) private pure returns (bytes32 acc) {
    acc = leaf;
    assembly ("memory-safe") {
      let nodeBuf := mload(0x40)
      mstore(0x40, add(nodeBuf, 128))
      mstore8(nodeBuf, 0x01)
      mstore(add(nodeBuf, 1), seed)

      let idx := leafIndex
      for { let level := 0 } lt(level, height) { level := add(level, 1) } {
        let sibling := calldataload(add(proofOffset, mul(level, 32)))
        let parentIdx := shr(1, idx)
        mstore(add(nodeBuf, 33), shl(224, level))
        mstore(add(nodeBuf, 37), shl(224, parentIdx))
        switch and(idx, 1)
        case 0 {
          mstore(add(nodeBuf, 41), acc)
          mstore(add(nodeBuf, 73), sibling)
        }
        default {
          mstore(add(nodeBuf, 41), sibling)
          mstore(add(nodeBuf, 73), acc)
        }
        acc := keccak256(nodeBuf, 105)
        idx := parentIdx
      }
    }
  }

  /// @dev Mode 0x02 layout: 0x02 || pubKey (1952B) || mlDsa65Sig (3309B).
  ///      Requires non-zero `eip8051Precompile` and matching `mlDsa65PublicKeyHash`.
  function _verifyMlDsa65(bytes32 digest, bytes calldata signature, bytes32 expectedPkHash) private view returns (bool) {
    address precompile = eip8051Precompile;
    if (precompile == address(0) || expectedPkHash == bytes32(0)) return false;
    if (signature.length != ML_DSA_65_TOTAL_LEN) return false;

    bytes calldata pubKey = signature[1:1 + ML_DSA_65_PUBKEY_LEN];
    if (keccak256(pubKey) != expectedPkHash) return false;

    bytes calldata mlDsaSig = signature[1 + ML_DSA_65_PUBKEY_LEN:ML_DSA_65_TOTAL_LEN];
    (bool ok, bytes memory ret) = precompile.staticcall(bytes.concat(pubKey, digest, mlDsaSig));
    return ok && ret.length == 32 && abi.decode(ret, (uint256)) == 1;
  }
}
