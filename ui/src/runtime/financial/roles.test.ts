import { expect, test } from 'bun:test';
import type { RuntimeAdapterEntitySummary } from '@xln/core/node/api/public/runtime-module';
import { knownHubRole } from './roles';

const hub = `0x${'ab'.repeat(32)}`;
const summary = (isHub: boolean | undefined, signerId?: string) =>
  ({ entityId: hub, isHub, signerId }) as unknown as RuntimeAdapterEntitySummary;

test('a committed role outranks an advertised one and silence is not a role', () => {
  expect(knownHubRole(hub, [])).toBeNull();
  expect(knownHubRole(hub, [summary(undefined)])).toBeNull();
  expect(knownHubRole(hub.toUpperCase(), [summary(true)])).toBe(true);
  expect(knownHubRole(hub, [summary(true), summary(false, '0x1')])).toBe(false);
});
