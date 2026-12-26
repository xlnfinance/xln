import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  planReceiveCapacity,
  type AccountCapacitySource,
  type ReceiveCapacityPlanInput,
} from '@xln/core/account/capacity-plan';
import { ReceiveCapacity, planReceiveCapacityForIntent } from './ReceiveCapacity';

const ownerEntityId = `0x${'1'.repeat(64)}`;
const counterpartyEntityId = `0x${'2'.repeat(64)}`;

const account: AccountCapacitySource = {
  deltas: new Map(),
  leftEntity: ownerEntityId,
  rightEntity: counterpartyEntityId,
};

const baseInput: ReceiveCapacityPlanInput = {
  account,
  ownerEntityId,
  counterpartyEntityId,
  tokenId: 1,
  requiredInboundAmount: 100n,
  collateralPercent: 0,
  creditBufferBps: 1000,
  allowOpenAccount: false,
};

test('planReceiveCapacityForIntent guards invalid token IDs, empty amounts, and null module', () => {
  expect(() => planReceiveCapacity({ ...baseInput, tokenId: 0 })).toThrow('ACCOUNT_CAPACITY_TOKEN_INVALID');

  const xln = { planReceiveCapacity };
  expect(planReceiveCapacityForIntent(null, baseInput)).toBeNull();
  expect(planReceiveCapacityForIntent(xln, { ...baseInput, tokenId: 0 })).toBeNull();
  expect(planReceiveCapacityForIntent(xln, { ...baseInput, tokenId: -1 })).toBeNull();
  expect(planReceiveCapacityForIntent(xln, { ...baseInput, tokenId: Number.NaN })).toBeNull();
  expect(planReceiveCapacityForIntent(xln, { ...baseInput, tokenId: 1.5 })).toBeNull();
  expect(planReceiveCapacityForIntent(xln, { ...baseInput, requiredInboundAmount: 0n })).toBeNull();

  const valid = planReceiveCapacityForIntent(xln, baseInput);
  expect(valid).not.toBeNull();
  expect(valid?.shortfall).toBe(100n);
});

test('ReceiveCapacity renders nothing when tokenId is 0 instead of throwing ACCOUNT_CAPACITY_TOKEN_INVALID', () => {
  const html = renderToStaticMarkup(
    <ReceiveCapacity
      account={account}
      ownerEntityId={ownerEntityId}
      signerId={`0x${'4'.repeat(40)}`}
      counterpartyEntityId={counterpartyEntityId}
      accountLabel="H1"
      jurisdiction="Ethereum testnet"
      tokenId={0}
      requiredAmount={100n}
    />,
  );
  expect(html).toBe('');
});
