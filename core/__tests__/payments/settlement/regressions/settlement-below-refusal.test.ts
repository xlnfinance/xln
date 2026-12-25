/**
 * RIGHT signs the first step of a settlement and then refuses a payment of LEFT above it. LEFT drops the payment
 * for good and nobody gives it more work. The step of RIGHT must still commit. Two real Runtimes, no added wake.
 */
import { afterEach, expect, test } from 'bun:test';
import { closeDevices } from '../../../helpers/consensus/board-devices';
import {
  approve, holdMessages, link, loseMessages, openPair, pay, pendingKinds, propose, reconnect, restart, settle, submit,
} from '../../../helpers/consensus/settlement-race';

afterEach(closeDevices);

const deliveries = ['live', 'every message lost, then a reconnect', 'the answer of LEFT lost, then a reconnect', 'RIGHT restarts with unread messages'] as const;

test.each([false, true].flatMap(rightIsHub => deliveries.map(delivery => ({ rightIsHub, delivery }))))(
  'a first step below its own refusal does not stand still when LEFT is silent: %o', async ({ rightIsHub, delivery }) => {
    const pair = await openPair();
    const { left, right, devices } = pair;
    if (rightIsHub) await submit(right, { type: 'setHubConfig', data: { rebalanceLiquidityFeeBps: 1n } });
    await submit(right, { type: 'setAccountCreditPolicy', data: { counterpartyEntityId: left.personal, usdCreditLimitMinor: null, tokenHardLimits: { 1: 0n } } });
    await settle(devices);
    await propose(pair, 4n, true);
    const again = delivery.includes('every message') ? loseMessages(devices) : undefined;
    const release = again ? undefined : holdMessages(devices);
    await approve(right, left);
    await pay(left, right, 5n);
    expect(pendingKinds(pair)).toEqual([['direct_payment'], ['hanko']]);
    const first = pair.accounts()[1].pendingFrame!.stateHash;
    // From here nobody submits anything. Runtime only delivers and runs its own wakes.
    release?.();
    const leftLoses = delivery.startsWith('the answer') ? loseMessages([left]) : undefined;
    if (delivery.startsWith('RIGHT restarts')) {
      await restart(right);
      await link(devices);
    }
    await settle(devices);
    // Without a loss nobody has to reconnect: LEFT refuses the step that RIGHT sends behind its refusal, and only
    // that Hanko of LEFT frees RIGHT to sign the step again above both.
    if (delivery !== 'live') {
      again?.();
      leftLoses?.();
      await reconnect(devices);
    }
    expect(pendingKinds(pair)).toEqual([undefined, undefined]);
    for (const account of pair.accounts()) {
      expect([account.status, account.mempool.length]).toEqual(['active', 0]);
      expect(account.currentFrame.accountTxs.map(tx => tx.type === 'settle_transition' ? tx.data.kind : tx.type)).toEqual(['hanko']);
      expect(account.currentFrame.stateHash).not.toBe(first);
    }
    // LEFT answers with its half by itself, and the settlement is ready for the chain.
    for (const account of pair.accounts()) expect(account.state.settlementWorkspace?.status).toBe('ready_to_submit');
  }, 60_000);
