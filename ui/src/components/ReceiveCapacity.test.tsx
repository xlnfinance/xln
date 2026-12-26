import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AccountCapacityViewInput } from '@xln/core/account/capacity-plan';
import { ReceiveCapacity } from './ReceiveCapacity';

test('ReceiveCapacity renders nothing when tokenId is 0 instead of throwing ACCOUNT_CAPACITY_TOKEN_INVALID', () => {
  const account = {
    deltas: new Map(),
    leftEntity: `0x${'1'.repeat(64)}`,
    rightEntity: `0x${'2'.repeat(64)}`,
    domain: { chainId: 31337, depositoryAddress: `0x${'3'.repeat(40)}` },
  } as unknown as NonNullable<AccountCapacityViewInput['account']>;

  const html = renderToStaticMarkup(
    <ReceiveCapacity
      account={account}
      ownerEntityId={`0x${'1'.repeat(64)}`}
      signerId={`0x${'4'.repeat(40)}`}
      counterpartyEntityId={`0x${'2'.repeat(64)}`}
      accountLabel="H1"
      jurisdiction="Ethereum testnet"
      tokenId={0}
      requiredAmount={100n}
    />,
  );
  expect(html).toBe('');
});
