import { Database } from 'bun:sqlite';
import { expect, setSystemTime, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dbRootPath } from '../../../runtime/replica/platform';
import { closeInfraDb, closeRuntimeDb, enqueueRuntimeInput, loadEntityAccountDocFromStorageDb, loadEntityStateFromStorageDb, processRuntime, readPersistedAccountFrameHistory, validateRuntimeInputAdmission } from '../../../runtime';
import { transitionRuntimeLifecycle } from '../../../runtime/replica/lifecycle';
import { converge } from '../../../scenarios/harness/helpers';
import { RemoteRuntimeAdapter } from '../../../node/api/runtime-adapter/remote';
import { decodeRuntimeAdapterRequest } from '../../../node/api/runtime-adapter/codec';
import { forgetRuntimeAdapterClient, handleRuntimeAdapterMessage } from '../../../node/api/runtime-adapter/server';
import { deriveRuntimeAdapterCapabilityToken } from '../../../node/api/runtime-adapter/security/auth';
import { CreditLedger } from '../../../node/orchestrator/credit-officer/ledger';
import { creditOfficerHttp } from '../../../node/orchestrator/credit-officer/http';
import { CreditOfficer } from '../../../node/orchestrator/credit-officer/officer';
import { creditDifficulty, creditUsd } from '../../../node/orchestrator/credit-officer/policy';
import { creditDay, validCreditProof, type CreditRequest } from '../../../node/orchestrator/credit-officer/proof';
import { bank, command, fundedLoan, jurisdiction, saver } from '../../fixtures/storage/lending-runtime';
import { safeStringify } from '../../../protocol/serialization';

function mine(amount: string, now = Date.now(), nonceOffset = 0): CreditRequest {
  const request: CreditRequest = {
    hubEntityId: bank.entityId,
    borrowerEntityId: saver.entityId,
    tokenId: 1,
    amount,
    termId: '1h',
    day: creditDay(now),
    nonce: '0',
  };
  const bits = creditDifficulty(creditUsd(1, BigInt(amount)));
  for (let n = nonceOffset; n < nonceOffset + 10_000_000; n += 1) {
    request.nonce = n.toString(16);
    if (validCreditProof(request, bank.entityId, now, bits)) return request;
  }
  throw new Error('TEST_PROOF_EXHAUSTED');
}

test('credit officer never burns quota or PoW nonce when commandReady drops or deadline/day/terms expire across read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xln-credit-hardening-'));
  const previousAuth = process.env['XLN_RADAPTER_AUTH_SEED'];
  process.env['XLN_RADAPTER_AUTH_SEED'] = 'credit-officer-hardening-auth-strong-seed';
  const namespace = `credit-officer-hardening-${crypto.randomUUID()}`;
  const env = await fundedLoan('1h', namespace);
  const adapter = new RemoteRuntimeAdapter();
  const ledger = new CreditLedger(join(dir, 'officer.sqlite'));
  const officer = new CreditOfficer(ledger, new Map([[bank.entityId, adapter]]));
  let onRead: (() => void) | undefined;
  const rpc = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request, server) {
      if (new URL(request.url).pathname === '/rpc' && server.upgrade(request)) return undefined;
      return new Response(null, { status: 404 });
    },
    websocket: {
      async message(ws, raw) {
        const request = decodeRuntimeAdapterRequest(raw);
        if (request.op === 'read' && request.path.endsWith('/frames')) {
          onRead?.();
          onRead = undefined;
        }
        await handleRuntimeAdapterMessage(ws, request, env, {
          enqueueRuntimeInput,
          validateRuntimeInputAdmission,
          loadEntityState: loadEntityStateFromStorageDb,
          loadEntityAccountDoc: loadEntityAccountDocFromStorageDb,
          readAccountFrameHistory: readPersistedAccountFrameHistory,
        });
      },
      close: ws => forgetRuntimeAdapterClient(ws),
    },
  });
  try {
    const baseNow = Date.now();
    env.state.timestamp = baseNow;
    await command(env, bank, {
      type: 'lendingSetTerms',
      data: {
        chainId: jurisdiction.chainId,
        depositoryAddress: jurisdiction.depositoryAddress,
        tokenId: 1,
        termId: '1h',
        savingsInterestBps: 100,
        loanInterestBps: 200,
        loanLateMs: 3_600_000,
        expiresAt: Date.parse(`${creditDay(baseNow)}T23:59:59.000Z`) + 3_600_000,
      },
    });
    if (!env.infrastructure || !env.runtimeId) throw new Error('TEST_ENV_INCOMPLETE');
    transitionRuntimeLifecycle(env.infrastructure, 'running');
    const authKey = deriveRuntimeAdapterCapabilityToken(
      process.env['XLN_RADAPTER_AUTH_SEED'],
      'full',
      Date.parse(`${creditDay(baseNow)}T23:59:59.000Z`) + 60_000,
      { audience: env.runtimeId, keyId: 'credit', tokenId: 'hardening' },
    );

    // 1. Disconnected hub (commandReady === false) fails before reading or burning nonce/quota.
    const proofPre = mine('1000', baseNow);
    await expect(officer.decide(proofPre)).rejects.toThrow('HUB_COMMAND_UNAVAILABLE');
    expect(ledger.spent(proofPre)).toBe(0n);

    // Connect adapter now.
    await adapter.connect({
      mode: 'remote',
      wsUrl: `ws://127.0.0.1:${rpc.port}/rpc`,
      runtimeId: env.runtimeId,
      authKey,
      requestTimeoutMs: 3_000,
    });
    expect(adapter.commandReady).toBe(true);

    // 2. Deadline expires during async readCreditEvidence -> OFFICER_BUSY, nonce & quota preserved.
    const proofDeadline = mine('1001', baseNow);
    // The officer counts its 15 s from the question, and a slow machine asks long after baseNow.
    onRead = () => setSystemTime(Date.now() + 16_000);
    await expect(officer.decide(proofDeadline)).rejects.toThrow('OFFICER_BUSY');
    setSystemTime();
    expect(ledger.spent(proofDeadline)).toBe(0n);

    // 3. UTC day rolls over during async readCreditEvidence -> OFFICER_BUSY, nonce & quota preserved.
    const lateUtcDay = Date.parse(`${creditDay(baseNow)}T23:59:59.000Z`);
    setSystemTime(lateUtcDay);
    const proofMidnight = mine('1002', lateUtcDay);
    onRead = () => setSystemTime(lateUtcDay + 2_000);
    await expect(officer.decide(proofMidnight)).rejects.toThrow('OFFICER_BUSY');
    setSystemTime();
    expect(ledger.spent(proofMidnight)).toBe(0n);

    // 4. Bank terms expire during async readCreditEvidence -> BANK_TERMS_UNAVAILABLE, nonce & quota preserved.
    const proofTerms = mine('1003', baseNow);
    const termsEnd = Date.now() + 10_000;
    await command(env, bank, {
      type: 'lendingSetTerms',
      data: {
        chainId: jurisdiction.chainId,
        depositoryAddress: jurisdiction.depositoryAddress,
        tokenId: 1,
        termId: '1h',
        savingsInterestBps: 100,
        loanInterestBps: 200,
        loanLateMs: 3_600_000,
        expiresAt: termsEnd,
      },
    });
    onRead = () => setSystemTime(termsEnd);
    await expect(officer.decide(proofTerms)).rejects.toThrow('BANK_TERMS_UNAVAILABLE');
    setSystemTime();
    expect(ledger.spent(proofTerms)).toBe(0n);

    // Restore valid terms; confirm the unburned nonce from case 1 still succeeds once Hub is ready.
    await command(env, bank, {
      type: 'lendingSetTerms',
      data: {
        chainId: jurisdiction.chainId,
        depositoryAddress: jurisdiction.depositoryAddress,
        tokenId: 1,
        termId: '1h',
        savingsInterestBps: 100,
        loanInterestBps: 200,
        loanLateMs: 3_600_000,
        expiresAt: Date.parse(`${creditDay(baseNow)}T23:59:59.000Z`) + 3_600_000,
      },
    });

    // 5. commandReady drops right after real readCreditEvidence resolves -> HUB_COMMAND_UNAVAILABLE, nonce & quota preserved.
    const proofDisconnect = mine('1004', baseNow);
    const realRead = adapter.read.bind(adapter);
    adapter.read = async <T>(path: string, params?: Record<string, unknown>): Promise<T> => {
      const value = await realRead<T>(path, params);
      if (path.endsWith('/frames')) {
        adapter.read = realRead;
        await adapter.disconnect();
      }
      return value;
    };
    await expect(officer.decide(proofDisconnect)).rejects.toThrow('HUB_COMMAND_UNAVAILABLE');
    adapter.read = realRead;
    expect(ledger.spent(proofDisconnect)).toBe(0n);

    // Reconnect and verify the unburned proofs from steps 1 and 2 are still accepted.
    await adapter.connect({
      mode: 'remote',
      wsUrl: `ws://127.0.0.1:${rpc.port}/rpc`,
      runtimeId: env.runtimeId,
      authKey,
      requestTimeoutMs: 3_000,
    });
    expect(await officer.decide(proofPre)).toMatchObject({ success: true, approved: true });
    await processRuntime(env);
    await converge(env, 40);
    expect(await officer.decide(proofDeadline)).toMatchObject({ success: true, approved: true });
    await processRuntime(env);
    await converge(env, 40);
    expect(ledger.spent(proofPre)).toBe(2001n);
    // Replaying an already-used proof with a stale spentUsd reports PROOF_REUSED, not OFFICER_BUSY.
    expect(() =>
      ledger.record(proofPre, { approved: true, usd: 1000n, facilityUsd: 1000n, spentUsd: 0n }, {}),
    ).toThrow('PROOF_REUSED');
  } finally {
    setSystemTime();
    await adapter.disconnect();
    await rpc.stop(true);
    ledger.close();
    await closeRuntimeDb(env);
    await closeInfraDb(env);
    if (previousAuth === undefined) delete process.env['XLN_RADAPTER_AUTH_SEED'];
    else process.env['XLN_RADAPTER_AUTH_SEED'] = previousAuth;
    for (const suffix of ['', '-storage-current', '-storage-previous', '-wal', '-history-views', '-infra']) {
      rmSync(join(dbRootPath, namespace + suffix), { recursive: true, force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test('a request without valid work leaves no stored row, a refused one with valid work leaves one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xln-credit-audit-'));
  const path = join(dir, 'officer.sqlite');
  const ledger = new CreditLedger(path);
  // Never connected, so a request with valid work is refused right after its proof.
  const officer = new CreditOfficer(ledger, new Map([[bank.entityId, new RemoteRuntimeAdapter()]]));
  const handle = creditOfficerHttp(officer, new Set([bank.entityId]));
  const post = async (body: string) => {
    const response = await handle(new Request('http://127.0.0.1/api/credit-officer/approve', { method: 'POST', body }));
    return { status: response.status, error: ((await response.json()) as { error?: string }).error };
  };
  const database = new Database(path, { readonly: true });
  const rows = () => database.query<{ evidence: string }, []>('SELECT evidence FROM audit').all();
  try {
    const proof = mine('1000');
    let nonce = 0;
    const bits = creditDifficulty(creditUsd(1, 1000n));
    while (validCreditProof({ ...proof, nonce: nonce.toString(16) }, bank.entityId, Date.now(), bits)) nonce += 1;
    expect(await post(safeStringify({ junk: 'x'.repeat(4000) }))).toEqual({ status: 400, error: 'INVALID_ENTITY' });
    expect(await post(safeStringify({ ...proof, hubEntityId: saver.entityId }))).toEqual({ status: 400, error: 'WRONG_HUB' });
    expect(await post(safeStringify({ ...proof, nonce: nonce.toString(16) }))).toEqual({ status: 400, error: 'INVALID_PROOF' });
    expect(rows()).toEqual([]);
    expect(await post(safeStringify(proof))).toEqual({ status: 400, error: 'HUB_COMMAND_UNAVAILABLE' });
    expect(rows()).toHaveLength(1);
    expect(rows()[0]?.evidence).toContain('HUB_COMMAND_UNAVAILABLE');
  } finally {
    database.close();
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
