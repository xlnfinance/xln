/**
 * Real-production economy simulation harness backed by BrowserVM Solidity contracts
 * (`Depository.sol`, `EntityRegistry.sol`, `ClauseEvaluator.sol`) and genuine
 * `processRuntime` + Hanko + WAL transitions (zero mocks or stubs).
 */
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../account/crypto';
import { defaultAccountDisputeConfigForParties } from '../../../account/config/dispute-config';
import { deriveDelta, getTokenInfo, isLeftEntity } from '../../../account/utils';
import { deriveAccountWatchSeed } from '../../../protocol/identity/account-watch-seed';
import type { EntityInput } from '../../../entity/types';
import type { EntityTx } from '../../../types/entity-tx';
import { verifyHankoForHash } from '../../../hanko/signing';
import type { JAdapter } from '../../../jurisdiction/adapter/types';
import { RuntimeP2P } from '../../../node/network/p2p/p2p';
import { dbRootPath } from '../../../runtime/replica/platform';
import {
  closeInfraDb,
  closeRuntimeDb,
  createLazyEntity,
  enqueueRuntimeInput,
  generateLazyEntityId,
  handleInboundP2PEntityInputs,
  processRuntime,
} from '../../../runtime';
import { notifyRuntimeStateChanged } from '../../../runtime/frame/notifications';
import { signRuntimeEntityInputsEnvelope } from '../../../runtime/admit/entity-input-envelope-auth';
import { createDueScheduledWakeInputs } from '../../../runtime/mempool/scheduled-wake';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';
import type { RuntimeReplica } from '../../../runtime/types';
import {
  bootScenario,
  createJurisdictionConfig,
  fundEntities,
  registerEntities,
  type RegisteredEntity,
} from '../../../scenarios/harness/boot';
import {
  assertRuntimeIdle,
  converge,
  findReplica,
  processJEvents,
  readScenarioJurisdictionUnix,
} from '../../../scenarios/harness/helpers';
import {
  assertOnchainDepositoryParity,
  checkFullFinancialConservation,
  computeEntityNetEquityByToken,
} from '../../../scenarios/harness/solvency-check';

export const USDC = 1;
export const WETH = 2;
export const USDT = 3;

export const tokenUnits = (tokenId: number, whole: number | bigint): bigint =>
  BigInt(whole) * 10n ** BigInt(getTokenInfo(tokenId).decimals);

const cleanupRuntimeStorageNamespace = (runtimeId: string | undefined | null): void => {
  if (!runtimeId) return;
  const prefix = join(dbRootPath, runtimeId);
  for (const suffix of ['', '-storage-current', '-storage-previous', '-wal', '-history-views', '-events', '-infra']) {
    rmSync(`${prefix}${suffix}`, { recursive: true, force: true });
  }
};

export async function bootSimulationEconomy(options: {
  name: string;
  partyDefs: ReadonlyArray<{ name: string; signer: string; position?: { x: number; y: number; z: number } }>;
  reserves?: ReadonlyArray<{ partyIndex: number; tokenId: number; amount: bigint }>;
  storageEnabled?: boolean;
}) {
  const seed = `${options.name}-${process.pid}-${Date.now()}`;
  const signerIds = options.partyDefs.map(def => def.signer);
  const { env, jadapter, jurisdiction } = await bootScenario({
    name: options.name,
    seed,
    mode: 'browservm',
    signerIds,
    storageEnabled: options.storageEnabled ?? false,
  });
  env.quietRuntimeLogs = true;
  env.state.timestamp = (await readScenarioJurisdictionUnix(jadapter)) * 1000;
  if (env.infrastructure) {
    env.infrastructure.maxEntityInputsPerFrame = 8;
    env.infrastructure.observeOnlineEntityIds = entityIds => {
      const localEntityIds = new Set(
        Array.from(env.state.eReplicas.values(), replica => replica.entityId.toLowerCase()),
      );
      return new Set(entityIds.map(entityId => entityId.toLowerCase()).filter(entityId => localEntityIds.has(entityId)));
    };
  }

  const parties = await registerEntities(
    env,
    jadapter,
    options.partyDefs.map((def, idx) => ({
      name: def.name,
      signer: def.signer,
      position: def.position ?? { x: idx * 20, y: 0, z: 0 },
    })),
    jurisdiction,
  );

  const expectedByToken = new Map<number, bigint>();
  if (options.reserves && options.reserves.length > 0) {
    const reserveSpec = options.reserves.map(entry => {
      const party = parties[entry.partyIndex];
      if (!party) throw new Error(`SIM_RESERVE_PARTY_MISSING:${entry.partyIndex}`);
      expectedByToken.set(entry.tokenId, (expectedByToken.get(entry.tokenId) ?? 0n) + entry.amount);
      return { id: party.id, tokenId: entry.tokenId, amount: entry.amount };
    });
    await fundEntities(env, jadapter, reserveSpec);
  }

  const close = async () => {
    try {
      await closeRuntimeDb(env);
      await closeInfraDb(env);
    } finally {
      await jadapter.close();
      if (options.storageEnabled) cleanupRuntimeStorageNamespace(env.runtimeId);
    }
  };

  return { env, jadapter, jurisdiction, parties, expectedByToken, close };
}

export async function commitEntityTxs(
  env: RuntimeReplica,
  party: RegisteredEntity,
  entityTxs: EntityTx[],
  convergeRounds = 24,
): Promise<void> {
  await processRuntime(env, [{ entityId: party.id, signerId: party.signer, entityTxs }]);
  await converge(env, convergeRounds);
}

export async function openCreditAccount(
  env: RuntimeReplica,
  leftParty: RegisteredEntity,
  rightParty: RegisteredEntity,
  grants: ReadonlyArray<{ tokenId: number; leftToRight: bigint; rightToLeft: bigint }>,
): Promise<void> {
  const [first, ...rest] = grants;
  if (!first) throw new Error('SIM_OPEN_ACCOUNT_TOKEN_MISSING');
  if (!env.runtimeSeed || !env.runtimeId) throw new Error('SIM_RUNTIME_IDENTITY_MISSING');
  const watchSeed = deriveAccountWatchSeed({
    runtimeSeed: env.runtimeSeed,
    runtimeId: env.runtimeId,
    entityId: leftParty.id,
    counterpartyId: rightParty.id,
  });
  await processRuntime(env, [
    {
      entityId: leftParty.id,
      signerId: leftParty.signer,
      entityTxs: [{
        type: 'openAccount',
        data: {
          targetEntityId: rightParty.id,
          tokenId: first.tokenId,
          creditAmount: first.leftToRight,
          watchSeed,
          disputeConfig: defaultAccountDisputeConfigForParties(leftParty.id, false, rightParty.id, false),
        },
      }],
    },
    {
      entityId: rightParty.id,
      signerId: rightParty.signer,
      entityTxs: [{
        type: 'openAccount',
        data: {
          targetEntityId: leftParty.id,
          tokenId: first.tokenId,
          creditAmount: first.rightToLeft,
          watchSeed,
          disputeConfig: defaultAccountDisputeConfigForParties(rightParty.id, false, leftParty.id, false),
        },
      }],
    },
  ]);
  await converge(env, 24);
  for (const grant of [first, ...rest]) {
    if (grant.leftToRight > 0n) {
      await commitEntityTxs(env, leftParty, [{
        type: 'extendCredit',
        data: { counterpartyEntityId: rightParty.id, tokenId: grant.tokenId, amount: grant.leftToRight },
      }]);
    }
    if (grant.rightToLeft > 0n) {
      await commitEntityTxs(env, rightParty, [{
        type: 'extendCredit',
        data: { counterpartyEntityId: leftParty.id, tokenId: grant.tokenId, amount: grant.rightToLeft },
      }]);
    }
  }
}

export async function advanceClockWithWakes(
  env: RuntimeReplica,
  driver: RegisteredEntity,
  targetTimestamp: number,
): Promise<void> {
  assert(targetTimestamp - 100 >= env.state.timestamp, 'simulation clock must be monotonic');
  const wakes = createDueScheduledWakeInputs(env, targetTimestamp);
  env.state.timestamp = targetTimestamp - 100;
  const ping: EntityInput = {
    entityId: driver.id,
    signerId: driver.signer,
    entityTxs: [{ type: 'chat', data: { from: driver.signer, message: `tick ${targetTimestamp}` } }],
  };
  await processRuntime(env, wakes.some(input => input.entityId === driver.id) ? wakes : [...wakes, ping]);
  await converge(env, 24);
}

export async function syncWatchersAndConverge(env: RuntimeReplica, jadapter: JAdapter, rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    env.state.timestamp += 350;
    await jadapter.pollNow?.();
    await processJEvents(env);
    await processRuntime(env);
    await converge(env, 16);
  }
}

export function accountTokenEquity(
  env: RuntimeReplica,
  owner: RegisteredEntity,
  peer: RegisteredEntity,
  tokenId: number,
): bigint {
  const [, replica] = findReplica(env, owner.id);
  const delta = replica.state.accounts.get(peer.id)?.state.deltas.get(tokenId);
  if (!delta) return 0n;
  const view = deriveDelta(delta, isLeftEntity(owner.id, peer.id));
  return view.outCollateral + view.outPeerCredit - view.inOwnCredit;
}

export async function assertAllAccountsCertified(
  env: RuntimeReplica,
  label: string,
): Promise<void> {
  assertRuntimeIdle(env, label);
  for (const [, replica] of env.state.eReplicas) {
    for (const [counterpartyId, account] of replica.state.accounts) {
      assert.equal(account.pendingFrame, undefined, `${label}: pendingFrame remained on ${replica.entityId}`);
      assert.equal(account.mempool.length, 0, `${label}: mempool non-empty on ${replica.entityId}`);
      assert(account.currentFrameHanko && account.counterpartyFrameHanko, `${label}: missing bilateral Hanko`);
      const leftCheck = await verifyHankoForHash(
        account.currentFrameHanko,
        account.currentFrame.stateHash,
        replica.state.entityId,
        env,
        { observerState: replica.state },
      );
      const rightCheck = await verifyHankoForHash(
        account.counterpartyFrameHanko,
        account.currentFrame.stateHash,
        counterpartyId,
        env,
        { observerState: replica.state },
      );
      assert(leftCheck.valid && rightCheck.valid, `${label}: bilateral Hanko invalid on ${replica.entityId}`);
    }
  }
}

export {
  assertOnchainDepositoryParity,
  checkFullFinancialConservation,
  findReplica,
};

export async function createLazyEntityParty(
  env: RuntimeReplica,
  seedLabel: string,
  name: string,
  jurisdiction: ReturnType<typeof createJurisdictionConfig>,
  position: { x: number; y: number; z: number },
): Promise<RegisteredEntity> {
  const seedBytes = new TextEncoder().encode(env.runtimeSeed ?? 'sim-lazy-seed');
  const privateKey = deriveSignerKeySync(seedBytes, seedLabel);
  const signer = deriveSignerAddressSync(seedBytes, seedLabel).toLowerCase();
  registerSignerKey(env, signer, privateKey);
  const { config } = createLazyEntity(name, [signer], 1n, jurisdiction, env);
  const id = generateLazyEntityId([signer], 1n, env).toLowerCase();
  enqueueRuntimeInput(env, {
    runtimeTxs: [createTestEntityImportRuntimeTx(env, {
      entityId: id,
      signerId: signer,
      data: { config, isProposer: true, profileName: name, position },
    })],
    entityInputs: [],
  });
  await processRuntime(env);
  return { id, signer, name };
}

export async function shareCertifiedProfilesAcrossRuntimes(
  fromEnv: RuntimeReplica,
  toEnv: RuntimeReplica,
): Promise<void> {
  if (!toEnv.runtimeId) throw new Error('SIM_TARGET_RUNTIME_ID_MISSING');
  const p2p = new RuntimeP2P({
    env: toEnv,
    runtimeId: toEnv.runtimeId,
    relayUrls: [],
    onEntityInputs: () => {},
    onGossipProfiles: () => notifyRuntimeStateChanged(toEnv),
  });
  await p2p.admitSharedProfiles(fromEnv.gossip.getProfiles());
  p2p.close();
}

export function wireDirectRuntimeBridge(left: RuntimeReplica, right: RuntimeReplica): void {
  const runtimes = new Map<string, RuntimeReplica>();
  for (const runtime of [left, right]) {
    if (!runtime.runtimeId) throw new Error('SIM_BRIDGE_RUNTIME_ID_MISSING');
    runtimes.set(runtime.runtimeId.toLowerCase(), runtime);
  }
  const attach = (sender: RuntimeReplica): void => {
    const infra = sender.infrastructure;
    if (!infra) throw new Error('SIM_BRIDGE_INFRA_MISSING');
    infra.canDeliverEntityInputs = targetRuntimeId => runtimes.has(targetRuntimeId.toLowerCase());
    infra.directEntityInputsDispatch = (targetRuntimeId, envelope) => {
      const target = runtimes.get(targetRuntimeId.toLowerCase());
      if (!target || !sender.runtimeId || !target.runtimeId) {
        return { outcome: 'deferred', code: 'RECIPIENT_OFFLINE', retryable: true, fatal: false, terminal: false };
      }
      const signedEnvelope = signRuntimeEntityInputsEnvelope(sender, target.runtimeId, envelope);
      handleInboundP2PEntityInputs(target, sender.runtimeId, signedEnvelope);
      return { outcome: 'delivered', code: 'IN_PROCESS_BRIDGE', retryable: false, fatal: false, terminal: false };
    };
  };
  attach(left);
  attach(right);
}

function runtimeHasPendingWork(env: RuntimeReplica): boolean {
  if (
    (env.pendingOutputs?.length ?? 0) > 0 ||
    (env.pendingNetworkOutputs?.length ?? 0) > 0 ||
    (env.networkInbox?.length ?? 0) > 0 ||
    (env.runtimeMempool?.entityInputs?.length ?? 0) > 0
  ) {
    return true;
  }
  for (const replica of env.state.eReplicas.values()) {
    if (replica.mempool.length > 0 || replica.proposal || replica.lockedFrame) return true;
    for (const account of replica.state.accounts.values()) {
      if (account.pendingFrame || account.mempool.length > 0) return true;
    }
  }
  return false;
}

export async function convergeTwoRuntimes(
  left: RuntimeReplica,
  right: RuntimeReplica,
  maxCycles = 48,
): Promise<void> {
  for (let cycle = 0; cycle < maxCycles; cycle += 1) {
    const syncTs = Math.max(left.state.timestamp, right.state.timestamp);
    left.state.timestamp = syncTs;
    right.state.timestamp = syncTs;
    await processRuntime(left);
    await processRuntime(right);
    if (!runtimeHasPendingWork(left) && !runtimeHasPendingWork(right)) return;
    left.state.timestamp = syncTs + 100;
    right.state.timestamp = syncTs + 100;
  }
  assertRuntimeIdle(left, 'dual-runtime-left-timeout');
  assertRuntimeIdle(right, 'dual-runtime-right-timeout');
}

export function checkCombinedFinancialConservation(
  envs: readonly RuntimeReplica[],
  expectedByToken: ReadonlyMap<number, bigint>,
  label: string,
  options: { requireZeroStrandedHolds?: boolean } = {},
): void {
  const sumByToken = new Map<number, bigint>();
  for (const env of envs) {
    for (const entityTotals of computeEntityNetEquityByToken(env).values()) {
      for (const [tokenId, amount] of entityTotals) {
        sumByToken.set(tokenId, (sumByToken.get(tokenId) ?? 0n) + amount);
      }
    }
    if (options.requireZeroStrandedHolds) {
      for (const [replicaKey, replica] of env.state.eReplicas) {
        for (const [counterpartyId, account] of replica.state.accounts) {
          assert.equal(account.state.locks.size, 0, `${label}:${replicaKey}:${counterpartyId}:locks`);
          assert.equal(account.state.settlementWorkspace, undefined, `${label}:${replicaKey}:${counterpartyId}:workspace`);
          for (const [tokenId, delta] of account.state.deltas) {
            assert.equal(delta.leftHold, 0n, `${label}:${replicaKey}:${counterpartyId}:tok=${tokenId}:leftHold`);
            assert.equal(delta.rightHold, 0n, `${label}:${replicaKey}:${counterpartyId}:tok=${tokenId}:rightHold`);
          }
        }
      }
    }
  }
  for (const tokenId of new Set<number>([...sumByToken.keys(), ...expectedByToken.keys()])) {
    assert.equal(
      sumByToken.get(tokenId) ?? 0n,
      expectedByToken.get(tokenId) ?? 0n,
      `COMBINED_EQUITY_MISMATCH:${label}:token=${tokenId}`,
    );
  }
}
