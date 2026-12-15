import assert from 'node:assert/strict';
import type { Approve } from './gateway';
import type { Chain } from './rpc';
import type { Checkpoint, Scanner } from './scanners';

// One disposable chain, one recipient, one withdrawal. The browser can only
// request the fixed transfer after its own deposit has been observed.
export function browserPayout(
  scanner: Scanner,
  symbol: Chain,
  destination: string,
  amount: string,
  send: (amount: string) => Promise<string>,
) {
  let owner: string | undefined;
  let acceptedId: string | undefined;
  let submission: Promise<{ start: Checkpoint; txId: string }> | undefined;
  let submissions = 0;

  async function broadcast() {
    const start = await scanner.head();
    ++submissions;
    const txId = await send(amount);
    return { start, txId };
  }

  // Re-read the recipient's chain history, independent of the sender's RPC
  // result and of the gateway's own deposit journal and withdrawal cache.
  async function received() {
    assert.ok(submission, 'No browser withdrawal submitted');
    const { start, txId } = await submission;
    const { events } = await scanner.scan(destination, start, await scanner.head());
    if (!events.length) return null;
    assert.equal(events.length, 1);
    const event = events[0]!;
    assert.equal(event.symbol, symbol);
    assert.equal(event.txId, txId);
    assert.equal(event.address, destination);
    assert.equal(event.amount, amount);
    assert.equal(event.finalized, true);
    assert.ok(event.confirmations >= scanner.confirmations);
    assert.equal(submissions, 1);
    return {
      stage: 'receipt',
      txId,
      destination,
      amount: event.amount,
      confirmations: event.confirmations,
      submissions,
    };
  }

  const approve: Approve = async (intent, release) => {
    const { id } = intent;
    if (
      intent.owner !== owner ||
      intent.symbol !== symbol ||
      intent.network !== scanner.network ||
      intent.address !== destination ||
      intent.amount !== amount ||
      intent.memo !== '' ||
      (acceptedId && acceptedId !== id)
    )
      return { id, status: 'rejected' };
    if (!submission && !release) return { id, status: 'pending' };
    // Retain even a timed-out attempt. A poll must never resubmit the payment.
    const first = !submission;
    acceptedId = id;
    submission ??= broadcast();
    const { txId } = await submission;
    return { id, txId, status: !first && (await received()) ? 'finalized' : 'sent' };
  };

  return {
    destination,
    approve,
    bind(depositor: string) {
      assert.equal(owner, undefined);
      owner = depositor;
    },
    async receipt() {
      const result = await received();
      assert.ok(result, 'Browser withdrawal not finalized');
      return result;
    },
  };
}

export type BrowserPayout = ReturnType<typeof browserPayout>;
