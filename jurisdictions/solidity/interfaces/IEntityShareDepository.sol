// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

interface IEntityShareDepository {
  function entityRegistry() external view returns (address);
  function registerExternalToken(uint8 tokenType, address contractAddress, uint256 externalTokenId)
    external returns (uint256 tokenId);
  function setBatchFee(uint16 tokenId, uint88 amount) external;
  function _reserves(bytes32 entityId, uint256 tokenId) external view returns (uint256);
  function reserveBalanceAt(bytes32 entityId, uint256 tokenId, uint48 timestamp) external view returns (uint256);
  function collateralBalanceAt(bytes32 a, bytes32 b, uint256 tokenId, uint48 timestamp) external view returns (uint256);
  function _status() external view returns (uint256);
}
