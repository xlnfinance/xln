import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  getSwapPairPolicyForDimensions,
  getTokenInfo,
  hasSwapPairPolicyForDimensions,
} from '../../../account/utils';
import { CATALOG_TOKENS, defaultTokensForJurisdiction } from '../../../jurisdiction/machine/config/default-tokens';
import { getBootstrapCreditAmount } from '../../../node/orchestrator/mesh/mesh-common';

describe('supported-token metadata boundary', () => {
  test('Base USDC financial amounts use its canonical six decimals', () => {
    const usdc = defaultTokensForJurisdiction({ chainId: 8_453 })
      .find((token) => token.symbol === 'USDC');
    expect(usdc).toBeDefined();
    expect(usdc?.decimals).toBe(6);

    const getCredit = getBootstrapCreditAmount as unknown as (
      tokenId: number,
      decimals: number,
    ) => bigint;
    expect(getCredit(1, usdc!.decimals)).toBe(2_000_000n * 10n ** 6n);
  });

  test('unknown compact token IDs never invent 18-decimal metadata', () => {
    expect(() => getTokenInfo(999_999)).toThrow('TOKEN_METADATA_UNAVAILABLE');
  });

  test('jurisdiction-local token IDs cannot inherit another asset policy', () => {
    expect(hasSwapPairPolicyForDimensions(4, 3, 6, 6)).toBeTrue();
    expect(getSwapPairPolicyForDimensions(4, 3, 6, 6).mmMidPriceTicks).toBe(1_200n);

    // Depository slot 4 can be an ERC1155 company share with zero decimals,
    // not the six-decimal built-in TRX asset from another jurisdiction.
    expect(hasSwapPairPolicyForDimensions(4, 3, 0, 6)).toBeFalse();
    expect(getSwapPairPolicyForDimensions(4, 3, 0, 6).mmMidPriceTicks).toBe(10_000n);
  });

  // Both engines price every protocol USD amount through their own copy of the
  // catalog rate; any drift would split base fee, credit cap and MM mid.
  test('Rust token catalog carries the same decimals, symbol and USD reference rate', () => {
    const source = readFileSync(
      join(import.meta.dir, '../../../../rscore/crates/protocol/src/tokens.rs'),
      'utf8',
    );
    const rows = [...source.matchAll(/(\d+) => Some\(\((\d+), "([A-Z]+)", ([\d_]+)\)\)/g)].map(match => ({
      tokenId: Number(match[1]),
      decimals: Number(match[2]),
      symbol: match[3],
      usdMicros: BigInt(match[4]!.replaceAll('_', '')),
    }));
    expect(rows).toEqual(
      CATALOG_TOKENS.map((token, index) => ({
        tokenId: index + 1,
        decimals: token.decimals,
        symbol: token.symbol,
        usdMicros: token.usdMicros,
      })),
    );
  });
});
