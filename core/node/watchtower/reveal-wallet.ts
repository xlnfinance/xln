import { ethers, Wallet, type BaseWallet } from 'ethers';

/**
 * The wallet that pays for reveals. Anybody can send orders for free, so they may touch neither the money nor the nonces
 * of the tower wallet, which answers stale proofs. It follows from the tower key: an operator keeps one secret and funds
 * two addresses on every chain.
 */
export const revealWalletOf = (tower: BaseWallet): Wallet =>
  new Wallet(ethers.id(`xln:watchtower:reveal-wallet:${tower.privateKey}`));
