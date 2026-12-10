import { describe, expect, it } from 'vitest';
import { ethers } from 'ethers';
import {
  authorizedEvmFeeLimits,
  initialEvmFeeLimits,
  signedEvmFeeLimits,
} from '../../../../runtime/j-submit/evm/evm-fee-authorization';

const makeSignedTx = async (maxFeePerGas: bigint, maxPriorityFeePerGas: bigint): Promise<string> => {
  const wallet = new ethers.Wallet('0x' + '11'.repeat(32));
  return wallet.signTransaction({
    type: 2,
    chainId: 1,
    nonce: 0,
    to: wallet.address,
    value: 0n,
    gasLimit: 21000n,
    maxFeePerGas,
    maxPriorityFeePerGas,
  });
};

describe('evm-fee-authorization runtime guards', () => {
  it('throws EVM_FEE_LIMIT_WIRE for non-string or malformed raw tx', () => {
    expect(() => signedEvmFeeLimits(null as unknown as string)).toThrow('EVM_FEE_LIMIT_WIRE');
    expect(() => signedEvmFeeLimits('not-hex')).toThrow('EVM_FEE_LIMIT_WIRE');
    expect(() => signedEvmFeeLimits('0x123')).toThrow('EVM_FEE_LIMIT_WIRE');
  });

  it('rejects falsy non-undefined auth instead of silently falling back to signed limits', async () => {
    const raw = await makeSignedTx(100n, 10n);
    expect(() =>
      authorizedEvmFeeLimits('eth', 'att-1', raw, null as unknown as never),
    ).toThrow();
    expect(() =>
      authorizedEvmFeeLimits('eth', 'att-1', raw, '' as unknown as never),
    ).toThrow();
  });

  it('throws EVM_FEE_AUTHORIZATION_PAYER on malformed zero-r/s signature instead of raw ethers error', async () => {
    const raw = await makeSignedTx(100n, 10n);
    const badSig = '0x' + '00'.repeat(64) + '1b';
    expect(() =>
      authorizedEvmFeeLimits('eth', 'att-1', raw, {
        maxFeePerGasWei: '200',
        maxPriorityFeePerGasWei: '20',
        signature: badSig,
      }),
    ).toThrow('EVM_FEE_AUTHORIZATION_PAYER');
  });

  it('clamps default 4x ceiling in initialEvmFeeLimits to uint256 max instead of throwing', async () => {
    const hugeFee = (1n << 255n) + 1n;
    const raw = await makeSignedTx(hugeFee, 1n);
    const limits = initialEvmFeeLimits(raw);
    expect(limits.maxFeePerGasWei).toBe(String((1n << 256n) - 1n));
  });
});
