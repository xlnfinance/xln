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

  function _safeERC20Call(address token, bytes memory data) private {
    (bool success, bytes memory returndata) = token.call(data);
    if (!success) revert E3();
    // Old Tether deployments (including Nile USDT) may execute the transfer
    // while returning ABI `false` or empty returndata. Exact balance deltas
    // below are therefore the sole financial authority.
    if (returndata.length != 0 && returndata.length != 32) revert E3();
  }

  /// @notice Pull ERC20 from `msg.sender` and return exact received delta.
  function depositERC20(address token, uint256 amount) external returns (uint256 received) {
    uint256 beforeBalance = ICustodyERC20(token).balanceOf(address(this));
    _safeERC20Call(token, abi.encodeWithSelector(ICustodyERC20.transferFrom.selector, msg.sender, address(this), amount));
    uint256 afterBalance = ICustodyERC20(token).balanceOf(address(this));
    if (afterBalance <= beforeBalance) revert E3();
    received = afterBalance - beforeBalance;
  }

  /// @notice Push ERC20 to `recipient` and assert exact sender debit and recipient credit.
  function withdrawERC20(address token, uint256 amount, address recipient) external {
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
  }

  function depositERC721(address token, uint256 externalTokenId) external {
    INftCustodyERC721 nft = INftCustodyERC721(token);
    nft.transferFrom(msg.sender, address(this), uint256(externalTokenId));
    if (nft.ownerOf(uint256(externalTokenId)) != address(this)) revert E11();
  }

  function depositERC1155(address token, uint256 externalTokenId, uint256 amount) external {
    INftCustodyERC1155 nft = INftCustodyERC1155(token);
    uint256 beforeBalance = nft.balanceOf(address(this), uint256(externalTokenId));
    nft.safeTransferFrom(msg.sender, address(this), uint256(externalTokenId), amount, "");
    uint256 afterBalance = nft.balanceOf(address(this), uint256(externalTokenId));
    if (afterBalance < beforeBalance || afterBalance - beforeBalance != amount) revert E11();
  }

  function withdrawERC721(address token, uint256 externalTokenId, address recipient) external {
    INftCustodyERC721 nft = INftCustodyERC721(token);
    if (nft.ownerOf(uint256(externalTokenId)) != address(this)) revert E11();
    nft.transferFrom(address(this), recipient, uint256(externalTokenId));
    if (nft.ownerOf(uint256(externalTokenId)) != recipient) revert E11();
  }

  function withdrawERC1155(address token, uint256 externalTokenId, uint256 amount, address recipient) external {
    INftCustodyERC1155 nft = INftCustodyERC1155(token);
    uint256 beforeSender = nft.balanceOf(address(this), uint256(externalTokenId));
    uint256 beforeRecipient = nft.balanceOf(recipient, uint256(externalTokenId));
    nft.safeTransferFrom(address(this), recipient, uint256(externalTokenId), amount, "");
    uint256 afterSender = nft.balanceOf(address(this), uint256(externalTokenId));
    uint256 afterRecipient = nft.balanceOf(recipient, uint256(externalTokenId));
    if (
      beforeSender < amount ||
      afterSender != beforeSender - amount ||
      afterRecipient < beforeRecipient ||
      afterRecipient - beforeRecipient != amount
    ) revert E11();
  }

  /// @notice Historical settled reserve balance of a Class A CONTROL share at `timestamp`.
  function govReserveBalanceAt(bytes32 entity, uint256 tokenId, uint48 timestamp) external view returns (uint256) {
    return GovReserveCheckpoints.balanceAt(entity, tokenId, timestamp);
  }
}
