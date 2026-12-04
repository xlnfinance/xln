// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import "./GovReserveCheckpoints.sol";

interface ICustodyERC20 {
  function transfer(address to, uint256 value) external returns (bool);
  function transferFrom(address from, address to, uint256 value) external returns (bool);
  function balanceOf(address account) external view returns (uint256);
}

interface INftCustodyERC721 {
  function transferFrom(address from, address to, uint256 tokenId) external;
  function ownerOf(uint256 tokenId) external view returns (address);
}

interface INftCustodyERC1155 {
  function safeTransferFrom(address from, address to, uint256 id, uint256 value, bytes calldata data) external;
  function balanceOf(address account, uint256 id) external view returns (uint256);
}

/**
 * NFT custody product shared by every Depository entrypoint.
 *
 * External library calls execute by DELEGATECALL: address(this) remains the
 * Depository and msg.sender remains the signed batch caller. This preserves
 * custody/approval semantics while keeping the EIP-170 constrained court
 * contract small. A token call returning success is never sufficient: the
 * exact owner/balance transition is the accounting authority.
 */
library NftCustody {
  error E11();
  uint256 private constant TOKEN_SUPPLY_GAS_LIMIT = 30_000;

  /// @notice Verify that an external token exposes a valid positive supply without
  ///         letting a hostile token exhaust gas or return unbounded calldata.
  function isValidExternalToken(
    uint8 tokenType,
    address token,
    uint256 externalTokenId,
    address entityRegistry
  ) external view returns (bool) {
    if (tokenType > 2) return false;
    if (tokenType == 1) return true;
    if (tokenType == 2 && token == entityRegistry) {
      // EntityRegistry Class A CONTROL (bit 255 == 0) and Class B DIVIDEND (bit 255 == 1)
      // shares have immutable fixed supply of 100_000_000_000 for every registered entity
      // (`1 <= entityNum < nextNumber`), even after 100% of shares leave `entityTreasury(N)`.
      uint256 entityNum = externalTokenId & ~(uint256(1) << 255);
      if (entityNum == 0) return false;
      bytes memory nextNumCall = abi.encodeWithSelector(bytes4(keccak256("nextNumber()")));
      bool nextOk;
      uint256 nextRetSize;
      uint256 nextNum;
      uint256 nextGasLimit = TOKEN_SUPPLY_GAS_LIMIT;
      assembly ("memory-safe") {
        let data := add(nextNumCall, 0x20)
        nextOk := staticcall(nextGasLimit, token, data, mload(nextNumCall), data, 0x20)
        nextRetSize := returndatasize()
        nextNum := mload(data)
      }
      return nextOk && nextRetSize == 32 && entityNum < nextNum;
    }
    bytes4 selector = tokenType == 0
      ? bytes4(keccak256("totalSupply()"))
      : bytes4(keccak256("totalSupply(uint256)"));
    bytes memory callData = tokenType == 0
      ? abi.encodeWithSelector(selector)
      : abi.encodeWithSelector(selector, externalTokenId);
    bool success;
    uint256 returnSize;
    uint256 supply;
    uint256 gasLimit = TOKEN_SUPPLY_GAS_LIMIT;
    assembly ("memory-safe") {
      let data := add(callData, 0x20)
      success := staticcall(gasLimit, token, data, mload(callData), data, 0x20)
      returnSize := returndatasize()
      supply := mload(data)
    }
    return success && returnSize == 32 && supply > 0;
  }

  function _safeERC20Call(address token, bytes memory data) private {
    (bool success, bytes memory returndata) = token.call(data);
    if (!success) revert E3();
    // Old Tether deployments (including Nile USDT) may execute the transfer
    // while returning ABI `false` or empty returndata. Exact balance deltas
    // below are therefore the sole financial authority.
    if (returndata.length != 0 && returndata.length != 32) revert E3();
  }

  /// @notice Unified ERC20/ERC721/ERC1155 deposit dispatcher returning exact received delta.
  function depositToken(
    uint8 tokenType,
    address token,
    uint256 externalTokenId,
    uint256 amount
  ) external returns (uint256 received) {
    if (tokenType == 0) {
      uint256 beforeBalance = ICustodyERC20(token).balanceOf(address(this));
      _safeERC20Call(token, abi.encodeWithSelector(ICustodyERC20.transferFrom.selector, msg.sender, address(this), amount));
      uint256 afterBalance = ICustodyERC20(token).balanceOf(address(this));
      // Match withdrawToken's exact custody-delta invariant: reject fee-on-transfer
      // ERC-20 deposits at the gate so user funds can never become trapped in custody.
      if (afterBalance < beforeBalance || afterBalance - beforeBalance != amount) revert E3();
      return amount;
    }
    if (tokenType == 1) {
      INftCustodyERC721 nft = INftCustodyERC721(token);
      if (msg.sender == address(this) || nft.ownerOf(externalTokenId) != msg.sender) revert E11();
      nft.transferFrom(msg.sender, address(this), externalTokenId);
      if (nft.ownerOf(externalTokenId) != address(this)) revert E11();
      return 1;
    }
    if (tokenType == 2) {
      INftCustodyERC1155 nft = INftCustodyERC1155(token);
      uint256 beforeBalance = nft.balanceOf(address(this), externalTokenId);
      nft.safeTransferFrom(msg.sender, address(this), externalTokenId, amount, "");
      uint256 afterBalance = nft.balanceOf(address(this), externalTokenId);
      if (afterBalance < beforeBalance || afterBalance - beforeBalance != amount) revert E11();
      return amount;
    }
    revert E11();
  }

  /// @notice Unified ERC20/ERC721/ERC1155 withdrawal dispatcher asserting exact custody deltas.
  function withdrawToken(
    uint8 tokenType,
    address token,
    uint256 externalTokenId,
    uint256 amount,
    address recipient
  ) external {
    if (tokenType == 0) {
      uint256 senderBefore = ICustodyERC20(token).balanceOf(address(this));
      uint256 recipientBefore = ICustodyERC20(token).balanceOf(recipient);
      _safeERC20Call(token, abi.encodeWithSelector(ICustodyERC20.transfer.selector, recipient, amount));
      uint256 senderAfter = ICustodyERC20(token).balanceOf(address(this));
      uint256 recipientAfter = ICustodyERC20(token).balanceOf(recipient);
      if (
        senderBefore < amount ||
        senderAfter != senderBefore - amount ||
        recipientAfter < recipientBefore ||
        recipientAfter - recipientBefore != amount
      ) revert E11();
      return;
    }
    if (tokenType == 1) {
      if (recipient == address(this)) revert E11();
      INftCustodyERC721 nft = INftCustodyERC721(token);
      if (nft.ownerOf(externalTokenId) != address(this)) revert E11();
      nft.transferFrom(address(this), recipient, externalTokenId);
      if (nft.ownerOf(externalTokenId) != recipient) revert E11();
      return;
    }
    if (tokenType == 2) {
      INftCustodyERC1155 nft = INftCustodyERC1155(token);
      uint256 beforeSender = nft.balanceOf(address(this), externalTokenId);
      uint256 beforeRecipient = nft.balanceOf(recipient, externalTokenId);
      nft.safeTransferFrom(address(this), recipient, externalTokenId, amount, "");
      uint256 afterSender = nft.balanceOf(address(this), externalTokenId);
      uint256 afterRecipient = nft.balanceOf(recipient, externalTokenId);
      if (
        beforeSender < amount ||
        afterSender != beforeSender - amount ||
        afterRecipient < beforeRecipient ||
        afterRecipient - beforeRecipient != amount
      ) revert E11();
      return;
    }
    revert E11();
  }

  /// @notice Historical settled reserve balance of a Class A CONTROL share at `timestamp`.
  function govReserveBalanceAt(bytes32 entity, uint256 tokenId, uint48 timestamp) external view returns (uint256) {
    return GovReserveCheckpoints.balanceAt(entity, tokenId, timestamp);
  }
}
