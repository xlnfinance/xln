import { describe, expect, test } from 'bun:test';
import { Wallet } from 'ethers';
import { buildWatchtowerReceiptMessage } from '@xln/core/node/storage/recovery/bundle/crypto';
import type { TowerReceiptV1, XLNModule } from '@xln/core/node/api/public/runtime-module';
import type { LastResortTowerAppointmentUpload } from '@xln/core/node/watchtower/last-resort-appointment';
import { verifyTowerReceipt } from '@xln/core/node/watchtower/client';
import {
  acceptProtectionReceipt, appointProtection, defendedReceipts, mergeProtection, protectionAccounts, protectionAuthority,
  protectionUpdates, REAPPOINT, resolveProtectedEntities, type ProtectionReceipt,
} from './protection';
import type { RuntimeReplica } from '@xln/core/node/api/public/runtime-module';

describe('acceptProtectionReceipt cryptographic signature binding', () => {
  test('accepts valid tower-signed receipt and rejects wrong signer or tampered appointmentSequence', async () => {
    const towerWallet = Wallet.createRandom();
    const attackerWallet = Wallet.createRandom();
    const lookupKey = `0x${'11'.repeat(32)}`;
    const bundleHash = `0x${'22'.repeat(32)}`;
    const runtimeId = `0x${'33'.repeat(20)}`;
    const appointment = {
      lookupKey,
      bundle: { runtimeId, bundleHash, height: 7 },
      lastResortPayload: { appointmentSequence: 14 },
    } as unknown as LastResortTowerAppointmentUpload['appointment'];

    const unsignedReceipt: TowerReceiptV1 = {
      type: 'tower_receipt',
      version: 1,
      towerId: 'xln-official-tower',
      lookupKey,
      runtimeId,
      height: 7,
      bundleHash,
      towerMode: 'delayed_last_resort',
      slot: 0,
      storedAt: Date.now(),
      receivedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      sequence: 1,
      retainedSlots: 1,
      storedBytes: 512,
      maxStoredBytes: 4_194_304,
      quotaOk: true,
      appointmentSequence: 14,
    };

    const validReceipt: TowerReceiptV1 = {
      ...unsignedReceipt,
      towerSignature: await towerWallet.signMessage(buildWatchtowerReceiptMessage(unsignedReceipt)),
    };
    expect(acceptProtectionReceipt(validReceipt, appointment, towerWallet.address)).toEqual(validReceipt);

    const backup = { lookupKey, bundle: appointment.bundle, slot: 1 };
    const unsignedBackup: TowerReceiptV1 = {
      ...unsignedReceipt, towerMode: 'blind_backup', slot: 1, appointmentSequence: null,
    };
    const signedBackup = {
      ...unsignedBackup, towerSignature: await towerWallet.signMessage(buildWatchtowerReceiptMessage(unsignedBackup)),
    };
    expect(verifyTowerReceipt(signedBackup, backup, towerWallet.address)).toEqual(signedBackup);
    for (const signer of [undefined, attackerWallet.address]) {
      expect(() => verifyTowerReceipt(signedBackup, backup, signer)).toThrow('TOWER_PROTECTION_RECEIPT_SIGNATURE_INVALID');
    }
    for (const change of [{ slot: 0 }, { quotaOk: false }, { expiresAt: 1 }, { appointmentSequence: 1 }]) {
      expect(() => verifyTowerReceipt({ ...signedBackup, ...change }, backup, towerWallet.address))
        .toThrow('TOWER_PROTECTION_RECEIPT_MISMATCH_OR_EXPIRED');
    }

    // Receipt signed by a different key MUST fail closed.
    const forgedReceipt: TowerReceiptV1 = {
      ...unsignedReceipt,
      towerSignature: await attackerWallet.signMessage(buildWatchtowerReceiptMessage(unsignedReceipt)),
    };
    expect(() => acceptProtectionReceipt(forgedReceipt, appointment, towerWallet.address)).toThrow(
      'TOWER_PROTECTION_RECEIPT_SIGNATURE_INVALID',
    );

    // Unsigned receipt MUST fail closed when tower signer address is enforced.
    expect(() => acceptProtectionReceipt(unsignedReceipt, appointment, towerWallet.address)).toThrow(
      'TOWER_PROTECTION_RECEIPT_SIGNATURE_INVALID',
    );
  });

  test('React resolveProtectedEntities and Svelte collectWatchedEntities fail closed on watchtowerMinSequence RPC errors', async () => {
    const mnemonic = 'test test test test test test test test test test test junk';
    const seed = mnemonic;
    const signer = Wallet.fromPhrase(mnemonic);
    const signerAddress = signer.address.toLowerCase();
    const entityId = `0x${'aa'.repeat(32)}`;
    const registryAddress = `0x${'22'.repeat(20)}`;
    const depositoryAddress = `0x${'11'.repeat(20)}`;
    const env = {
      state: {
        jReplicas: new Map([
          [
            'primary',
            {
              name: 'primary',
              chainId: 31337,
              rpcs: ['http://127.0.0.1:8545'],
              entityRegistryAddress: registryAddress,
              depositoryAddress,
              contracts: { depository: depositoryAddress, entityRegistry: registryAddress },
            },
          ],
        ]),
        eReplicas: new Map([
          [
            entityId,
            {
              entityId,
              signerId: signerAddress,
              state: {
                entityId,
                accounts: new Map(),
                config: {
                  validators: [signerAddress],
                  jurisdiction: { name: 'primary', address: 'jreplica://primary', chainId: 31337 },
                },
              },
            },
          ],
        ]),
      },
    } as unknown as RuntimeReplica;
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = { location: { origin: 'http://127.0.0.1:8080' } };
    try {
      const failingFetch = (async () => new Response('down', { status: 503 })) as unknown as typeof fetch;
      const reactRes = await resolveProtectedEntities(env, seed, failingFetch);
      expect(reactRes.entities).toEqual([]);
      expect(reactRes.errors.length).toBe(1);
      expect(reactRes.errors[0]).toContain('WATCHTOWER_MIN_SEQUENCE_HTTP_FAILED:503');

      const seq5Fetch = (async () =>
        new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: `0x${(5n).toString(16).padStart(64, '0')}` }), {
          status: 200,
        })) as unknown as typeof fetch;
      const reactOk = await resolveProtectedEntities(env, seed, seq5Fetch);
      expect(reactOk.errors).toEqual([]);
      expect(reactOk.entities[0]?.watchtowerMinSequence).toBe(5);
      expect(reactOk.entities[0]?.boardEpoch).toBe(5);

      // Truncated non-32-byte ABI return ('0x00') must fail closed instead of coercing to 0n.
      const truncatedFetch = (async () =>
        new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x00' }), { status: 200 })) as unknown as typeof fetch;
      const reactTruncated = await resolveProtectedEntities(env, seed, truncatedFetch);
      expect(reactTruncated.entities).toEqual([]);
      expect(reactTruncated.errors[0]).toContain('WATCHTOWER_MIN_SEQUENCE_RESULT_INVALID');

      // Missing EntityRegistry address must fail closed rather than defaulting sequence to 0.
      const envNoRegistry = {
        state: {
          jReplicas: new Map([[
            'primary',
            { name: 'primary', chainId: 31337, rpcs: ['http://127.0.0.1:8545'], depositoryAddress, contracts: { depository: depositoryAddress } },
          ]]),
          eReplicas: env.state.eReplicas,
        },
      } as unknown as RuntimeReplica;
      const reactMissingReg = await resolveProtectedEntities(envNoRegistry, seed, seq5Fetch);
      expect(reactMissingReg.entities).toEqual([]);
      expect(reactMissingReg.errors[0]).toContain('WATCHTOWER_MIN_SEQUENCE_REGISTRY_MISSING');

      // Malformed/non-object JSON RPC payloads and primitive receipts must fail closed.
      for (const badBody of ['{broken', 'null', JSON.stringify({ jsonrpc: '2.0', id: 1, result: 123 })]) {
        const badJsonFetch = (async () => new Response(badBody, { status: 200 })) as unknown as typeof fetch;
        const badRes = await resolveProtectedEntities(env, seed, badJsonFetch);
        expect(badRes.entities).toEqual([]);
        expect(badRes.errors.length).toBe(1);
      }
      const dummyAppointment = {
        lookupKey: `0x${'11'.repeat(32)}`,
        bundle: { runtimeId: `0x${'33'.repeat(20)}`, bundleHash: `0x${'22'.repeat(32)}`, height: 1 },
        lastResortPayload: { appointmentSequence: 1 },
      } as unknown as LastResortTowerAppointmentUpload['appointment'];
      expect(() => acceptProtectionReceipt(null, dummyAppointment)).toThrow('TOWER_RECEIPT_MISSING');
      expect(() => acceptProtectionReceipt('bad', dummyAppointment)).toThrow('TOWER_RECEIPT_MISSING');
      expect(() => acceptProtectionReceipt([], dummyAppointment)).toThrow('TOWER_PROTECTION_RECEIPT_MISMATCH_OR_EXPIRED');

      // Non-Map accounts surface must fail closed instead of silently skipping pair floors.
      const envBadAccounts = {
        state: {
          jReplicas: env.state.jReplicas,
          eReplicas: new Map([
            [
              entityId,
              {
                entityId,
                signerId: signerAddress,
                state: {
                  entityId,
                  accounts: {},
                  config: {
                    validators: [signerAddress],
                    jurisdiction: { name: 'primary', address: 'jreplica://primary', chainId: 31337 },
                  },
                },
              },
            ],
          ]),
        },
      } as unknown as RuntimeReplica;
      const badAccountsRes = await resolveProtectedEntities(envBadAccounts, seed, seq5Fetch);
      expect(badAccountsRes.entities).toEqual([]);
      expect(badAccountsRes.errors).toContain(`${entityId}:WATCHTOWER_ACCOUNTS_INVALID`);

      // Any pair-floor RPC failure must exclude the entity (fail-closed).
      const counterpartyId = `0x${'bb'.repeat(32)}`;
      const envWithPair = {
        state: {
          jReplicas: env.state.jReplicas,
          eReplicas: new Map([
            [
              entityId,
              {
                entityId,
                signerId: signerAddress,
                state: {
                  entityId,
                  accounts: new Map([[counterpartyId, {}]]),
                  config: {
                    validators: [signerAddress],
                    jurisdiction: { name: 'primary', address: 'jreplica://primary', chainId: 31337 },
                  },
                },
              },
            ],
          ]),
        },
      } as unknown as RuntimeReplica;
      let callCount = 0;
      const pairFailFetch = (async () => {
        callCount += 1;
        if (callCount === 1) {
          return new Response(
            JSON.stringify({ jsonrpc: '2.0', id: 1, result: `0x${(5n).toString(16).padStart(64, '0')}` }),
            { status: 200 },
          );
        }
        return new Response('pair floor unavailable', { status: 503 });
      }) as unknown as typeof fetch;
      const pairFailRes = await resolveProtectedEntities(envWithPair, seed, pairFailFetch);
      expect(pairFailRes.entities).toEqual([]);
      expect(pairFailRes.errors.length).toBe(1);
      expect(pairFailRes.errors[0]).toContain(`${entityId}:${counterpartyId}:WATCHTOWER_PAIR_MIN_SEQUENCE_HTTP_FAILED:503`);
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });
});

test('manual appointment is bound to the displayed wallet accounts', () => {
  const accounts = new Map([['PeerB', {}], ['PeerA', {}]]);
  const env = { state: { eReplicas: new Map([['id', { entityId: 'Owner', state: { accounts } }]]) } } as unknown as RuntimeReplica;
  const shown = protectionAccounts(env);
  expect(shown).toEqual(['owner ↔ peera', 'owner ↔ peerb']);
  accounts.delete('PeerB');
  accounts.set('PeerB', {});
  expect(protectionAccounts(env, shown)).toEqual(shown);
  accounts.set('PeerC', {});
  expect(() => protectionAccounts(env, shown)).toThrow(REAPPOINT);
  accounts.delete('PeerA');
  expect(() => protectionAccounts(env, shown)).toThrow(REAPPOINT);
  accounts.clear();
  expect(() => protectionAccounts(env, [])).toThrow(REAPPOINT);
});

test('refresh selects changed proofs for accepted pairs on the same tower only', () => {
  const peer = 'alice';
  const url = 'https://appointed.example';
  const signer = 'tower-signer';
  const account = {
    state: { disputeConfig: { leftResponseSeconds: 30, rightResponseSeconds: 40 } },
    counterpartyDisputeProofNonce: 6, counterpartyDisputeProofBodyHash: 'hash',
    counterpartyDisputeProofHanko: 'proof', counterpartyDisputeProofProposerIsLeft: true,
  };
  const entity = {
    entityId: 'owner', chainId: 31337, registry: 'registry', rpcUrl: 'https://rpc.example',
    depositoryAddress: 'depository', boardEpoch: 3, signerDerivationIndex: 1,
    watchtowerMinSequence: 1, watchtowerPairMinSequences: { [peer]: 4 },
    allowedCounterparties: new Set([peer, 'unapproved']),
    entityState: {
      accounts: new Map([[peer, account], ['unapproved', { ...account }]]),
      config: { validators: ['owner'], threshold: 1n, shares: { owner: 1n } },
    },
  } as unknown as Parameters<typeof protectionAuthority>[0];
  const accepted = {
    url, entityId: 'owner', counterparty: peer, proofHash: 'hash', proofNonce: 6, proposerIsLeft: true,
    authority: protectionAuthority(entity, peer, signer), receipt: { expiresAt: Date.now() + 60_000 }, ended: false,
  } as ProtectionReceipt;
  const updates = (change = {}, address = signer) =>
    protectionUpdates([{ ...entity, ...change }], url, address, [accepted]);
  const nothing = { selected: [], ended: [] };
  const ended = { selected: [], ended: [accepted] };
  const selected = () => [...updates().selected[0]!.allowedCounterparties!];
  expect(updates()).toEqual(nothing);
  account.counterpartyDisputeProofNonce = 7;
  expect(protectionUpdates([entity], url, signer, [])).toEqual(nothing);
  expect(protectionUpdates([entity], url, signer, [{ ...accepted, ended: true }])).toEqual(nothing);
  expect(protectionUpdates([entity], 'https://different.example', signer, [accepted])).toEqual(nothing);
  expect(selected()).toEqual([peer]);
  account.counterpartyDisputeProofNonce = 6;
  account.counterpartyDisputeProofBodyHash = 'replacement';
  expect(selected()).toEqual([peer]);
  // Both floors are below the proof nonce. Comparing only their maximum would miss a revocation.
  for (const change of [
    { watchtowerMinSequence: 2 }, { watchtowerPairMinSequences: { [peer]: 5 } },
    { boardEpoch: 4 }, { chainId: 1 }, { registry: 'other' }, { depositoryAddress: 'other' },
    { rpcUrl: 'https://other.example' }, { signerDerivationIndex: 2 }, { allowedCounterparties: new Set() },
  ]) expect(updates(change)).toEqual(ended);
  expect(updates({}, 'replacement-tower')).toEqual(ended);
  account.state.disputeConfig.rightResponseSeconds++;
  expect(updates()).toEqual(ended);
});

test('a silent tower or node keeps every appointment, and a changed rule ends only its own pair', async () => {
  const seed = 'test test test test test test test test test test test junk';
  const signerId = Wallet.fromPhrase(seed).address.toLowerCase();
  const signerAddress = Wallet.createRandom().address;
  const peer = `0x${'bb'.repeat(32)}`;
  const contracts = { depository: `0x${'11'.repeat(20)}`, entityRegistry: `0x${'22'.repeat(20)}` };
  const networks = [{ name: 'home', entityId: `0x${'aa'.repeat(32)}` }, { name: 'other', entityId: `0x${'cc'.repeat(32)}` }];
  const accounts = networks.map(() => ({
    status: 'active', state: { disputeConfig: { leftResponseSeconds: 30, rightResponseSeconds: 40 } },
    counterpartyDisputeProofNonce: 6, counterpartyDisputeProofBodyHash: 'hash',
    counterpartyDisputeProofHanko: 'proof', counterpartyDisputeProofProposerIsLeft: true,
  }));
  const env = {
    runtimeId: signerId,
    state: {
      height: 5,
      jReplicas: new Map(networks.map(({ name }) => [name, { name, chainId: 31337, rpcs: [`https://${name}.example`], contracts }])),
      eReplicas: new Map(networks.map(({ name, entityId }, index) => [entityId, {
        entityId, signerId,
        state: {
          accounts: new Map([[peer, accounts[index]!]]),
          config: { validators: [signerId], threshold: 1n, shares: { [signerId]: 1n }, jurisdiction: { name } },
        },
      }])),
    },
  } as unknown as RuntimeReplica;
  const silent = new Set<string>();
  let homeRule = 0n;
  const answer = async (url: string, init?: RequestInit): Promise<Response> => {
    const { hostname } = new URL(url);
    if (silent.has(hostname)) throw new TypeError('Failed to fetch');
    if (hostname.startsWith('tower')) return Response.json({ ok: true, service: 'xln-watchtower', signerAddress, sweep: { enabled: true } });
    const rule = hostname === 'home.example' ? homeRule : 0n;
    const result = String(init?.body).includes('eth_chainId') ? '0x7a69' : `0x${rule.toString(16).padStart(64, '0')}`;
    return Response.json({ jsonrpc: '2.0', id: 1, result });
  };
  const scope = globalThis as { window?: unknown; fetch: typeof fetch };
  const previous = { window: scope.window, fetch: scope.fetch };
  scope.window = { location: { origin: 'https://wallet.example', href: 'https://wallet.example/' } };
  scope.fetch = answer as unknown as typeof fetch;
  try {
    const towers = ['https://tower-one.example', 'https://tower-two.example'];
    const { entities } = await resolveProtectedEntities(env, seed);
    const rows = towers.flatMap(url => entities.map(entity => ({
      url, entityId: entity.entityId, counterparty: peer, proofHash: 'hash', proofNonce: 6, proposerIsLeft: true,
      authority: protectionAuthority(entity, peer, signerAddress), receipt: { expiresAt: Date.now() + 60_000 }, ended: false,
    }) as ProtectionReceipt));
    expect(rows).toHaveLength(4);
    const renew = () => appointProtection({} as XLNModule, env, seed, towers, () => true, { prior: rows });

    silent.add('other.example').add('tower-two.example');
    const partial = await renew();
    expect(partial.errors).toHaveLength(2);
    expect(mergeProtection(rows, partial)).toEqual(rows);

    homeRule = 1n;
    expect(mergeProtection(rows, await renew()).map(row => row.ended)).toEqual(
      rows.map(row => row.url === towers[0] && row.entityId === networks[0]!.entityId),
    );
    silent.clear();
    const changed = await renew();
    expect(changed.errors).toEqual([]);
    expect(mergeProtection(rows, changed).map(row => row.ended)).toEqual(
      rows.map(row => row.entityId === networks[0]!.entityId),
    );

    // The person appoints again: an Account that left the wallet no longer asks for it.
    const shown = [`${networks[1]!.entityId} ↔ ${peer}`];
    expect(mergeProtection(rows, changed, shown).map(row => row.entityId)).toEqual(towers.map(() => networks[1]!.entityId));
    accounts[1]!.status = 'disputed';
    expect(defendedReceipts(env, rows).map(row => row.entityId)).toEqual(towers.map(() => networks[0]!.entityId));
  } finally {
    Object.assign(scope, previous);
  }
});
