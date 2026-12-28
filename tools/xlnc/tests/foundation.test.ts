import { expect, test } from 'bun:test';
import { id, keccak256, ZeroAddress, ZeroHash } from 'ethers';
import { encodeSingleSignerFoundationBoardPayload } from '../../../core/hanko/onchain-domain';
import { assertGenesisShares } from '../foundation';

test('Foundation #1 requires one matching bootstrap and exactly 100 billion of both share classes', () => {
  const recipient = '0x1111111111111111111111111111111111111111';
  const boardHash = keccak256(encodeSingleSignerFoundationBoardPayload(recipient));
  const args = { recipient, boardHash, controlTokenId: 1n, dividendTokenId: 2n ** 255n + 1n };
  const event = { args, transactionHash: id('foundation-deployment') };
  const supply = 100_000_000_000n;
  const balances = [supply, supply];
  expect(assertGenesisShares([event], balances, recipient, boardHash).bootstrapTx).toBe(event.transactionHash);
  for (const events of [[], [event, event]]) {
    expect(() => assertGenesisShares(events, balances, recipient, boardHash)).toThrow('BOOTSTRAP_MISMATCH');
  }
  expect(() => assertGenesisShares([event], balances, ZeroAddress, boardHash)).toThrow('BOOTSTRAP_MISMATCH');
  expect(() => assertGenesisShares([event], balances, recipient, ZeroHash)).toThrow('BOOTSTRAP_MISMATCH');
  const other = { ...event, args: { ...args, controlTokenId: 2n } };
  expect(() => assertGenesisShares([other], balances, recipient, boardHash)).toThrow('TOKEN_IDS');
  for (const amounts of [[supply - 1n, supply], [supply, supply + 1n], [supply]]) {
    expect(() => assertGenesisShares([event], amounts, recipient, boardHash)).toThrow('TREASURY_MISMATCH');
  }
});
