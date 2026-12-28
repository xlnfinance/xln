import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { id, toBeHex, ZeroHash } from 'ethers';
import { deriveSignerAddressSync } from '../../../core/account/crypto';
import { signEntityHashes } from '../../../core/hanko/signing';
import { computeBatchHankoHash, encodeJBatch } from '../../../core/jurisdiction/machine/batch';
import {
  applyCertifiedBoardRegistryEvent, cacheCertifiedBoardNodes, getCertifiedBoardNodeStore,
  hashCertifiedBoardNode, verifyCertifiedBoardProof,
} from '../../../core/jurisdiction/machine/board-registry';
import { detachRuntimeAdapterPayload } from '../../../core/node/api/runtime-adapter/codec';
import { readReserveObserver } from '../../../core/node/api/runtime-adapter/read/reserve-observer';
import { createEmptyEnv } from '../../../core/runtime';
import { Listing } from '../../bridge/listing';
import { XLN_ASSETS } from '../../bridge/markets';
import { decodeVerifiedReserveTransfer, reserveAttributionDigest, verifyReserveAttribution } from '../../onchain/attribution';
import { fixture, reserveExample, single } from '../../onchain/attribution.fixture';
import { ingestReservePayment, receiveReservePayment } from '../../onchain/ledger';
import { verifyHankoBatchReceipt } from '../../onchain/receipt';
import { hankoReceiptFixture } from '../../onchain/receipt.fixture';
import { CustodyStore } from '../../store';
import { incomingStream } from '../../stream/incoming';
import {
  type ReserveSuite, seed, custodyEntityId, hubEntityId, chainId, depository, amount, hubB, hubC,
  peerNonHub, hubOtherJ, walletA, walletB, walletC, withHubAllowlist, encodedR2c, advanceTip,
} from './reserve-fixtures';

export function registerAttribution({ expect, test }: ReserveSuite): void {
  test('untagged r2r and multi-hub r2c survive restart as pending and ignore duplicate submission', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'custody-auto-1-'));
    const path = join(dir, 'ledger.db');
    let store = new CustodyStore(path);
    try {
      const user = store.openWalletSession(walletA, 'sess-a').userId;
      const r2rBatch = encodeJBatch(single('r2r'));
      const r2cBatch = encodedR2c(hubB);
      const r2r = await fixture(r2rBatch, 101n, 201);
      const r2c = await fixture(r2cBatch, 102n, 202);
      const multiHubObserver = withHubAllowlist(r2c.context, [hubEntityId, hubB]);

      expect(
        await ingestReservePayment(store, async () => r2r.context, { evidence: r2r.evidence, encodedBatch: r2rBatch }),
      ).toMatchObject({ ok: true, rail: 'r2r', status: 'pending', userId: null, credited: false });

      for (const badHubs of [[hubEntityId], [custodyEntityId], [ZeroHash]]) {
        await expect(
          ingestReservePayment(store, async () => withHubAllowlist(r2c.context, badHubs), {
            evidence: r2c.evidence,
            encodedBatch: r2cBatch,
          }),
        ).rejects.toThrow('CUSTODY_RESERVE_COLLATERAL_PAIR');
      }

      const r2cResult = await ingestReservePayment(store, async () => multiHubObserver, {
        evidence: r2c.evidence,
        encodedBatch: r2cBatch,
      });
      expect(r2cResult).toMatchObject({ ok: true, rail: 'r2c', status: 'pending', userId: null, credited: false });

      const transfer = decodeVerifiedReserveTransfer(r2c.receipt, r2cBatch, multiHubObserver);
      await expect(
        verifyReserveAttribution(transfer, await r2c.sign('uid:' + user), withHubAllowlist(r2c.context, [hubC])),
      ).rejects.toThrow('CUSTODY_RESERVE_OBSERVER');

      store.close();
      store = new CustodyStore(path);
      expect(store.getBalanceAmount(user, 2)).toBe(0n);
      expect(store.unassignedDeposits()).toHaveLength(2);
      const dup = await ingestReservePayment(store, async () => multiHubObserver, {
        evidence: r2c.evidence,
        encodedBatch: r2cBatch,
      });
      expect(dup).toMatchObject({ ok: true, eventKey: r2cResult.eventKey, rail: 'r2c', status: 'pending', credited: false });
      expect(store.unassignedDeposits()).toHaveLength(2);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('late signed tag after restart credits exact user once and emits SSE incoming event', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'custody-auto-2-'));
    const path = join(dir, 'ledger.db');
    let store = new CustodyStore(path);
    try {
      const session = store.openWalletSession(walletA, 'sess-sse');
      const encoded = encodedR2c(hubB);
      const fx = await fixture(encoded, 103n, 203);
      const observer = withHubAllowlist(fx.context, [hubEntityId, hubB]);
      const pending = await ingestReservePayment(store, async () => observer, { evidence: fx.evidence, encodedBatch: encoded });
      expect(pending.status).toBe('pending');
      store.close();
      store = new CustodyStore(path);
      expect(store.getBalanceAmount(session.userId, 2)).toBe(0n);

      const tag = await fx.sign('Order 42 | uid:' + session.userId);
      const credited = await ingestReservePayment(store, async () => observer, { evidence: fx.evidence, encodedBatch: encoded, tag });
      expect(credited).toMatchObject({ ok: true, eventKey: pending.eventKey, rail: 'r2c', status: 'credited', userId: session.userId, credited: true });
      expect(store.getBalanceAmount(session.userId, 2)).toBe(amount);

      const stream = incomingStream(new Request('http://localhost/api/incoming?after=0'), store, session);
      const reader = stream.body!.getReader();
      const chunk = new TextDecoder().decode((await reader.read()).value);
      expect(chunk).toStartWith('id: 1\nevent: deposit\n');
      expect(chunk).toContain(pending.eventKey);
      expect(chunk).toContain('"rail":"r2c"');
      await reader.cancel();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('pre-signup signed tag preserves I1 on reopen, auto-claims on openWalletSession, and respects pause/unpause', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'custody-auto-3-'));
    const path = join(dir, 'ledger.db');
    let store = new CustodyStore(path);
    try {
      const temp = store.openWalletSession(walletA, 'temp-a');
      const preUser = temp.userId;
      store.db.run('DELETE FROM sessions WHERE user_id=?', [preUser]);
      store.db.run('DELETE FROM wallet_owners WHERE user_id=?', [preUser]);
      const encoded = encodeJBatch(single('r2r'));
      const fx = await fixture(encoded, 104n, 204);
      const tag = await fx.sign('Prepaid | uid:' + preUser);
      const before = await ingestReservePayment(store, async () => fx.context, { evidence: fx.evidence, encodedBatch: encoded, tag });
      expect(before).toMatchObject({ ok: true, rail: 'r2r', status: 'pending', userId: null, credited: false });
      store.close();

      const bytesBefore = readFileSync(path);
      store = new CustodyStore(path);
      expect(readFileSync(path).equals(bytesBefore)).toBe(true);

      const assetSymbol = XLN_ASSETS.find(asset => asset.tokenId === 2)!.symbol;
      const listing = new Listing(store.db, false);
      listing.change(assetSymbol, { deposits: false }, { actor: 'ops', note: 'pause' });
      store.db.run('INSERT INTO wallet_owners(runtime_id,user_id) VALUES (?,?)', [walletA, preUser]);
      store.openWalletSession(walletA, 'sess-reopen');
      expect(store.unassignedDeposits()).toEqual([]);
      expect(store.getBalanceAmount(preUser, 2)).toBe(0n);
      expect(await ingestReservePayment(store, async () => fx.context, { evidence: fx.evidence, encodedBatch: encoded, tag })).toMatchObject({ status: 'held', userId: preUser, credited: false });
      listing.change(assetSymbol, { deposits: true }, { actor: 'ops', note: 'resume' });
      store.creditWaitingDeposits();
      expect(store.getBalanceAmount(preUser, 2)).toBe(amount);

      const encoded2 = encodeJBatch(single('r2r'));
      const fx2 = await fixture(encoded2, 105n, 205);
      const secondUser = 'usr_pre_signup_instant';
      await ingestReservePayment(store, async () => fx2.context, { evidence: fx2.evidence, encodedBatch: encoded2, tag: await fx2.sign('uid:' + secondUser) });
      store.db.run('INSERT INTO wallet_owners(runtime_id,user_id) VALUES (?,?)', [walletB, secondUser]);
      store.openWalletSession(walletB, 'sess-b');
      expect(store.getBalanceAmount(secondUser, 2)).toBe(amount);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('ingestReservePayment uses ONE atomic observer snapshot even if a newer block arrives mid-request', async () => {
    const store = new CustodyStore(':memory:');
    try {
      const user = store.openWalletSession(walletA, 'one').userId;
      const encoded = encodeJBatch(single('r2r'));
      const fx = await fixture(encoded, 109n, 209);
      const tag = await fx.sign('SingleSnap | uid:' + user);
      const seenHints: Array<string | undefined> = [];
      let calls = 0;
      const result = await ingestReservePayment(
        store,
        async payerHint => {
          seenHints.push(payerHint);
          calls += 1;
          if (calls === 1) return fx.context;
          const advanced = advanceTip(fx.context.observerState, fx.evidence.header['hash'] as string, 210, 210);
          return { ...fx.context, observerState: advanced.state };
        },
        { evidence: fx.evidence, encodedBatch: encoded, tag },
      );
      expect(calls).toBe(1);
      expect(seenHints).toEqual([reserveExample.issuer]);
      expect(result).toMatchObject({ ok: true, status: 'credited', userId: user, credited: true });
      expect(store.getBalanceAmount(user, 2)).toBe(amount);
    } finally {
      store.close();
    }
  });

  test('duplicate/re-signed tags are idempotent while conflicting or post-manual tags reject with ALREADY_ASSIGNED', async () => {
    const store = new CustodyStore(':memory:');
    try {
      const one = store.openWalletSession(walletA, 'one').userId;
      const two = store.openWalletSession(walletB, 'two').userId;
      const three = store.openWalletSession(walletC, 'three').userId;
      const encoded1 = encodeJBatch(single('r2r'));
      const fx1 = await fixture(encoded1, 106n, 206);
      const first = await ingestReservePayment(store, async () => fx1.context, { evidence: fx1.evidence, encodedBatch: encoded1, tag: await fx1.sign('INV-1 | uid:' + one) });
      const replay = await ingestReservePayment(store, async () => fx1.context, { evidence: fx1.evidence, encodedBatch: encoded1, tag: await fx1.sign('INV-1 | uid:' + one) });
      expect(replay).toMatchObject({ eventKey: first.eventKey, status: 'credited', userId: one, credited: true });
      expect(store.getBalanceAmount(one, 2)).toBe(amount);

      await expect(ingestReservePayment(store, async () => fx1.context, { evidence: fx1.evidence, encodedBatch: encoded1, tag: await fx1.sign('INV-1 | uid:' + two) })).rejects.toThrow('CUSTODY_RESERVE_ALREADY_ASSIGNED');
      await expect(ingestReservePayment(store, async () => fx1.context, { evidence: fx1.evidence, encodedBatch: encoded1, tag: await fx1.sign('INV-2 | uid:' + one) })).rejects.toThrow('CUSTODY_RESERVE_ALREADY_ASSIGNED');

      const encoded2 = encodeJBatch(single('r2r'));
      const fx2 = await fixture(encoded2, 107n, 207);
      const key2 = await receiveReservePayment(store, fx2.context, fx2.evidence, encoded2);
      store.assignDeposit(key2, two);
      await expect(ingestReservePayment(store, async () => fx2.context, { evidence: fx2.evidence, encodedBatch: encoded2, tag: await fx2.sign('uid:' + three) })).rejects.toThrow('CUSTODY_RESERVE_ALREADY_ASSIGNED');
    } finally {
      store.close();
    }
  });

  test('ingestReservePayment rejects malformed payloads at the boundary', async () => {
    const store = new CustodyStore(':memory:');
    try {
      const encoded = encodeJBatch(single('r2r'));
      const fx = await fixture(encoded, 108n, 208);
      let resolverCalls = 0;
      const resolver = async () => { resolverCalls += 1; return fx.context; };
      const invalidPayloads: unknown[] = [
        null, [], 'x', {},
        { evidence: fx.evidence, encodedBatch: '0x123' },
        { evidence: fx.evidence, encodedBatch: encoded, extra: true },
        { evidence: null, encodedBatch: encoded },
        { evidence: { ...fx.evidence, extra: 1 }, encodedBatch: encoded },
        { evidence: { ...fx.evidence, proof: { ...fx.evidence.proof, transactionIndex: -1 } }, encodedBatch: encoded },
        { evidence: { ...fx.evidence, proof: { ...fx.evidence.proof, proofNodes: [123] } }, encodedBatch: encoded },
        { evidence: { ...fx.evidence, descendants: Array.from({ length: 257 }, () => ({})) }, encodedBatch: encoded },
        { evidence: fx.evidence, encodedBatch: encoded, tag: null },
        { evidence: fx.evidence, encodedBatch: encoded, tag: { description: 'uid:u1' } },
        { evidence: fx.evidence, encodedBatch: encoded, tag: { description: 'uid:u1', hanko: '0x00', extra: 1 } },
      ];
      for (const payload of invalidPayloads) {
        await expect(ingestReservePayment(store, resolver, payload)).rejects.toThrow('CUSTODY_RESERVE_PAYLOAD_INVALID');
      }
      expect(resolverCalls).toBe(0);
    } finally {
      store.close();
    }
  });

  test('readReserveObserver authorizes remote hubs only via hubIds allowlist and never trusts gossiped isHub', async () => {
    const env = createEmptyEnv(seed);
    const encoded = encodeJBatch(single('r2r'));
    const payer = toBeHex(1n, 32);
    const batchHash = computeBatchHankoHash(BigInt(chainId), depository, payer, encoded, 1n);
    const [observerState, evidence] = await hankoReceiptFixture({ issuer: payer, batchHash, nonce: 1n, chainId, depository, height: 123, observerEntityId: custodyEntityId });
    const jurisdiction = observerState.config.jurisdiction!;
    const signer = deriveSignerAddressSync(seed, '1').toLowerCase();
    const nodes = getCertifiedBoardNodeStore(env);
    const genesis = applyCertifiedBoardRegistryEvent(undefined, nodes, jurisdiction, {
      type: 'FoundationBootstrapped',
      blockNumber: 1,
      blockHash: id('first'),
      transactionHash: id('deploy'),
      logIndex: 0,
      data: { recipient: signer, boardHash: reserveExample.issuer, controlTokenId: '1', dividendTokenId: '1' },
    });
    cacheCertifiedBoardNodes(env, genesis.newNodes);
    observerState.certifiedBoardState!.boardRegistryRoot = genesis.state.boardRegistryRoot;
    const sameDomain = { chainId, depositoryAddress: depository };
    const otherDomain = { chainId: chainId + 1, depositoryAddress: '0x' + 'ee'.repeat(20) };

    observerState.accounts = new Map([
      [hubEntityId, { state: { domain: sameDomain } }],
      [hubB, { state: { domain: sameDomain } }],
      [peerNonHub, { state: { domain: sameDomain } }],
      [hubOtherJ, { state: { domain: otherDomain } }],
    ]) as never;

    env.state.eReplicas.set(`${custodyEntityId}:1`, { entityId: custodyEntityId, signerId: signer, state: observerState } as never);
    env.state.eReplicas.set(`${hubEntityId}:1`, {
      entityId: hubEntityId,
      signerId: signer,
      state: { ...observerState, entityId: hubEntityId, profile: { ...observerState.profile, isHub: true } },
    } as never);
    env.state.eReplicas.set(`${peerNonHub}:1`, {
      entityId: peerNonHub,
      signerId: signer,
      state: { ...observerState, entityId: peerNonHub, profile: { ...observerState.profile, isHub: false } },
    } as never);
    env.gossip = {
      getProfile: (entity: string) => {
        if (entity === hubB) return { metadata: { isHub: true, jurisdiction } };
        if (entity === hubOtherJ) return { metadata: { isHub: true, jurisdiction: { ...jurisdiction, ...otherDomain } } };
        if (entity === peerNonHub) return { metadata: { isHub: true, jurisdiction } };
        return undefined;
      },
    } as never;

    // Without hubIds allowlist, remote hubB is REJECTED even when gossip claims isHub: true.
    const withoutAllowlist = detachRuntimeAdapterPayload(readReserveObserver({ env }, custodyEntityId, { q: payer }));
    expect(withoutAllowlist.hubEntityIds).toEqual([hubEntityId]);
    expect(withoutAllowlist.hubEntityIds).not.toContain(hubB);
    expect(withoutAllowlist.hubEntityIds).not.toContain(peerNonHub);
    expect(withoutAllowlist.hubEntityIds).not.toContain(hubOtherJ);

    // With hubIds allowlist, remote hubB is authorized while local non-hub and cross-J hub stay rejected.
    const snapshot = detachRuntimeAdapterPayload(
      readReserveObserver({ env }, custodyEntityId, {
        q: payer,
        hubIds: `${hubEntityId},${hubB},${peerNonHub},${hubOtherJ}`,
      }),
    );
    expect(snapshot.hubEntityIds.sort()).toEqual([hubB, hubEntityId].sort());
    expect(snapshot.hubEntityIds).not.toContain(peerNonHub);
    expect(snapshot.hubEntityIds).not.toContain(hubOtherJ);

    // When hubIds names only remote hubB, local hubEntityId is filtered out as well.
    const remoteOnly = detachRuntimeAdapterPayload(readReserveObserver({ env }, custodyEntityId, { q: payer, hubIds: hubB }));
    expect(remoteOnly.hubEntityIds).toEqual([hubB]);

    const verifiedRecord = verifyCertifiedBoardProof(snapshot.certifiedBoardState!.boardRegistryRoot, snapshot.certifiedBoardProof!);
    expect(verifiedRecord?.entityId).toBe(payer);

    const clientNodes = new Map(snapshot.certifiedBoardProof!.nodes.map(node => [hashCertifiedBoardNode(node), node]));
    const clientObserver = {
      env: { infrastructure: { certifiedBoardNodes: clientNodes } } as never,
      observerState: {
        entityId: snapshot.entityId, timestamp: snapshot.timestamp, config: { ...snapshot.config },
        lastFinalizedJHeight: snapshot.lastFinalizedJHeight, jHistoryFinality: snapshot.jHistoryFinality!, certifiedBoardState: snapshot.certifiedBoardState!,
      } as never,
      custodyEntityId: snapshot.entityId,
      hubEntityIds: snapshot.hubEntityIds,
    };
    const nonHubR2c = await fixture(encodedR2c(peerNonHub), 2n, 123);
    expect(() =>
      decodeVerifiedReserveTransfer(
        nonHubR2c.receipt,
        encodedR2c(peerNonHub),
        withHubAllowlist(nonHubR2c.context, clientObserver.hubEntityIds),
      ),
    ).toThrow('CUSTODY_RESERVE_COLLATERAL_PAIR');
    const otherJR2c = await fixture(encodedR2c(hubOtherJ), 3n, 123);
    expect(() =>
      decodeVerifiedReserveTransfer(
        otherJR2c.receipt,
        encodedR2c(hubOtherJ),
        withHubAllowlist(otherJR2c.context, clientObserver.hubEntityIds),
      ),
    ).toThrow('CUSTODY_RESERVE_COLLATERAL_PAIR');

    const receipt = await verifyHankoBatchReceipt(clientObserver.observerState, evidence);
    const transfer = decodeVerifiedReserveTransfer(receipt, encoded, clientObserver);
    const [hanko] = await signEntityHashes(env, payer, '1', [reserveAttributionDigest(receipt, 'uid:usr_proof')], {
      ...observerState, entityId: payer, config: { ...observerState.config, validators: [signer], shares: { [signer]: 1n } },
    });
    expect((await verifyReserveAttribution(transfer, { description: 'uid:usr_proof', hanko: hanko! }, clientObserver)).userId).toBe('usr_proof');
  });
}
