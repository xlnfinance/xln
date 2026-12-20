import { incomingStream } from '../stream/incoming';
import { applyJournalPage } from '../journal';
import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CustodyStore } from '../store';
import { verifyReserveAttribution } from './attribution';
import { reserveDepositFixture } from './attribution.fixture';
import { attributeRecordedReservePayment, recordReserveTransfer, assignSignedReserve } from './ledger';

for (const kind of ['r2r', 'r2c'] as const) {
  test(kind + ' preserves the entire pending operation on restart and pays only the signed user once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'custody-reserve-'));
    const path = join(dir, 'ledger.db');
    let store = new CustodyStore(path);
    try {
      const one = store.openWalletSession('0x' + '51'.repeat(20), 'one').userId;
      const two = store.openWalletSession('0x' + '52'.repeat(20), 'two').userId;
      const { transfer, deposit, sign, context } = await reserveDepositFixture(one, kind);
      expect(() => recordReserveTransfer(store, { ...transfer })).toThrow('UNVERIFIED');
      expect(() => assignSignedReserve(store, deposit)).toThrow('NOT_RECORDED');
      expect(recordReserveTransfer(store, transfer)).toBe(true);
      store.close();
      store = new CustodyStore(path);
      expect(store.getBalanceAmount(one, 2)).toBe(0n);
      const event = store.unassignedDeposits()[0]!;
      expect(JSON.parse(event.event).reserve).toMatchObject({
        kind,
        encodedBatch: transfer.encodedBatch,
        payer: transfer.payer,
        batchHash: transfer.batchHash,
      });
      expect(recordReserveTransfer(store, transfer)).toBe(false);
      expect(assignSignedReserve(store, deposit)).toBe(true);
      expect(assignSignedReserve(store, deposit)).toBe(false);
      const other = await verifyReserveAttribution(transfer, await sign('uid:' + two), context);
      expect(() => assignSignedReserve(store, other)).toThrow('ALREADY_ASSIGNED');
      expect(store.getBalanceAmount(one, 2)).toBe(transfer.amountMinor);
      expect(store.getBalanceAmount(two, 2)).toBe(0n);
      expect(store.getRecentActivity(one)[0]).toMatchObject({ hashlock: null, credited: true });
      expect(store.unassignedDeposits()).toEqual([]);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('one owner stream resumes across delayed tags, replays, concurrent owners and manual assignment', async () => {
  const store = new CustodyStore(':memory:');
  try {
    const one = store.openWalletSession('0x' + '51'.repeat(20), 'one');
    const two = store.openWalletSession('0x' + '52'.repeat(20), 'two');
    const a = await reserveDepositFixture(one.userId, 'r2r', 7n);
    const b = await reserveDepositFixture(one.userId, 'r2c', 8n);
    for (const { transfer } of [a, b]) recordReserveTransfer(store, transfer);
    expect(store.incoming(one.userId, 0)).toEqual([]);
    const empty = { fromHeight: 1, toHeight: 0, returned: 0, receipts: [] };
    expect(() => applyJournalPage(store, '0x' + '11'.repeat(32), empty)).toThrow('LEDGER_BOUND_ELSEWHERE');
    applyJournalPage(store, a.transfer.receivingEntity, empty);
    for (const { userId } of [two, one])
      store.creditDeposit({
        eventKey: 'deposit:' + userId,
        userId,
        tokenId: 1,
        amountMinor: 1_000_000n,
        description: 'paid',
        fromEntityId: a.transfer.payer,
        hashlock: '0xaa',
        frameHeight: 900,
        createdAt: Date.now(),
      });
    expect(store.incoming(one.userId, 0)).toMatchObject([{ rail: 'account', creditSeq: 1 }]);
    store.assignDeposit(b.transfer.eventKey, one.userId);
    assignSignedReserve(store, a.deposit);
    expect(assignSignedReserve(store, a.deposit)).toBe(false);
    expect(store.incoming(one.userId, 1)).toMatchObject([
      { rail: 'r2c', creditSeq: 2 },
      { rail: 'r2r', creditSeq: 3 },
    ]);
    expect(store.incoming(two.userId, 1)).toEqual([]);
    const url = 'http://localhost/api/incoming?after=0';
    const req = (id: string) => new Request(url, { headers: { 'Last-Event-ID': id } });
    for (const invalid of ['-1', '0.1', '9007199254740992'])
      expect(incomingStream(req(invalid), store, one).status).toBe(400);
    const stream = incomingStream(req('2'), store, one);
    const reader = stream.body!.getReader();
    const event = new TextDecoder().decode((await reader.read()).value);
    expect(event).toStartWith('id: 3\nevent: deposit\n');
    expect(event).toContain(a.transfer.amountMinor.toString());
    expect(event).not.toContain(a.transfer.encodedBatch);
    expect(event).not.toContain(one.userId);
    await reader.cancel();
    store.db.run("DELETE FROM sessions WHERE token='one'");
    expect(await incomingStream(req('0'), store, one).text()).toBe('');
  } finally {
    store.close();
  }
});

test('assignSignedReserve persists a verified tag for an unknown user before crediting later', async () => {
  const store = new CustodyStore(':memory:');
  try {
    const unknownUser = 'usr_pending_signup';
    const { transfer, deposit, sign, context } = await reserveDepositFixture(unknownUser, 'r2r', 11n);
    recordReserveTransfer(store, transfer);
    expect(assignSignedReserve(store, deposit)).toBe(false);
    expect(store.getBalanceAmount(unknownUser, 2)).toBe(0n);
    const [pending] = store.unassignedDeposits();
    expect(JSON.parse(pending!.event)).toMatchObject({
      description: deposit.description,
      attributionHanko: deposit.hanko,
    });
    const conflicting = await verifyReserveAttribution(transfer, await sign(`other | uid:${unknownUser}`), context);
    expect(() => assignSignedReserve(store, conflicting)).toThrow('ALREADY_ASSIGNED');
    expect(assignSignedReserve(store, deposit)).toBe(false);

    store.createSession('late-signup', unknownUser);
    expect(store.getBalanceAmount(unknownUser, 2)).toBe(transfer.amountMinor);
    expect(store.unassignedDeposits()).toEqual([]);
    expect(assignSignedReserve(store, deposit)).toBe(false);
    expect(store.getBalanceAmount(unknownUser, 2)).toBe(transfer.amountMinor);
  } finally {
    store.close();
  }
});

test('10.2 attributeRecordedReservePayment attributes stored r2r and r2c deposits without re-proving historical receipts', async () => {
  for (const kind of ['r2r', 'r2c'] as const) {
    const store = new CustodyStore(':memory:');
    try {
      const owner = store.openWalletSession('0x' + '61'.repeat(20), 'late-owner').userId;
      const other = store.openWalletSession('0x' + '62'.repeat(20), 'late-other').userId;
      const { transfer, sign, context } = await reserveDepositFixture(owner, kind, 19n);
      expect(recordReserveTransfer(store, transfer)).toBe(true);
      const lateTag = await sign(`late-tag | uid:${owner}`);
      expect(await attributeRecordedReservePayment(store, context, transfer.eventKey, lateTag)).toBe(true);
      expect(store.getBalanceAmount(owner, 2)).toBe(transfer.amountMinor);
      // Idempotent replay for the same owner/description returns false.
      expect(await attributeRecordedReservePayment(store, context, transfer.eventKey, lateTag)).toBe(false);
      // Conflicting late tag for another owner is rejected.
      const conflictingTag = await sign(`late-tag | uid:${other}`);
      await expect(
        attributeRecordedReservePayment(store, context, transfer.eventKey, conflictingTag),
      ).rejects.toThrow('CUSTODY_RESERVE_ALREADY_ASSIGNED');
      expect(store.getBalanceAmount(other, 2)).toBe(0n);
    } finally {
      store.close();
    }
  }
});

test('openWalletSession notifies sessionLogoutListeners for evicted tokens and attributeRecordedReservePayment rejects non-decimal nonce records', async () => {
  const store = new CustodyStore(':memory:');
  try {
    const runtimeAddr = '0x' + '63'.repeat(20);
    const first = store.openWalletSession(runtimeAddr, 'tok-first');
    let evictedCount = 0;
    store.onSessionDeleted(first.token, () => {
      evictedCount += 1;
    });
    store.openWalletSession(runtimeAddr, 'tok-second');
    expect(evictedCount).toBe(1);

    const { transfer, sign, context } = await reserveDepositFixture(first.userId, 'r2r', 23n);
    expect(recordReserveTransfer(store, transfer)).toBe(true);
    const row = store.db
      .query<{ reserve_transfer: string }, [string]>('SELECT reserve_transfer FROM deposits WHERE event_key=?')
      .get(transfer.eventKey);
    const corrupted = JSON.stringify({ ...JSON.parse(row!.reserve_transfer), nonce: '' });
    store.db.run('UPDATE deposits SET reserve_transfer=? WHERE event_key=?', [corrupted, transfer.eventKey]);
    const lateTag = await sign(`late-tag | uid:${first.userId}`);
    await expect(
      attributeRecordedReservePayment(store, context, transfer.eventKey, lateTag),
    ).rejects.toThrow('CUSTODY_RESERVE_RECORD_INVALID');
  } finally {
    store.close();
  }
});
