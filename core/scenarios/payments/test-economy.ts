/**
 * Procedural Test Economy Helpers
 * Simplifies creating N hubs + M users with accounts for testing
 */

import { assert, assertBilateralSync, findReplica, publishHubPeer, registerRoutingHubs } from '../harness/helpers';
import type { RuntimeReplica } from '../../runtime/types';
import { defaultAccountDisputeConfig } from '../../account/config/dispute-config';
import type { EntityInput } from '../../entity/types';
import {
  createJurisdictionConfig,
  getScenarioJAdapter,
  registerEntities,
} from '../harness/boot';
import { withDeterministicHtlcTestSecret } from '../../protocol/htlc/test-secret-capability';
import { quoteHtlcPaymentRoute } from '../../pathfinding/htlc-quote';
import { isLeftEntity } from '../../protocol/identity/entity-id';
import { deriveTransferOffdeltaChange } from '../../protocol/transform/delta-movement';

export interface EconomyEntity {
  id: string;
  signer: string;
  name: string;
  type: 'hub' | 'user';
}

export interface EconomyConfig {
  numHubs: number;
  usersPerHub: number;
  initialCollateral: bigint;
  creditLimit: bigint;
  tokenId: number;
  jurisdictionName: string;
}

const requireEconomyEntity = (
  value: EconomyEntity | undefined,
  label: string,
): EconomyEntity => {
  if (!value) throw new Error(`ECONOMY_ENTITY_MISSING: ${label}`);
  return value;
};

/**
 * Create N hubs + M users procedurally
 * Returns: { hubs: Entity[], users: Entity[][] }
 */
export async function createEconomy(
  env: RuntimeReplica,
  config: EconomyConfig
): Promise<{ hubs: EconomyEntity[]; users: EconomyEntity[][]; all: EconomyEntity[] }> {
  const { getProcess } = await import('../harness/helpers');
  const process = await getProcess();

  console.log(`🏗️  Creating economy: ${config.numHubs} hubs × ${config.usersPerHub} users/hub\n`);

  const hubs: EconomyEntity[] = [];
  const usersByHub: EconomyEntity[][] = [];
  const all: EconomyEntity[] = [];
  let signerNumber = 1;

  // Create hubs
  for (let h = 0; h < config.numHubs; h++) {
    const hub: EconomyEntity = {
      id: '',
      signer: String(signerNumber),
      name: `Hub${h + 1}`,
      type: 'hub'
    };
    hubs.push(hub);
    all.push(hub);
    signerNumber += 1;
  }

  // Create users for each hub
  for (let h = 0; h < config.numHubs; h++) {
    const users: EconomyEntity[] = [];
    for (let u = 0; u < config.usersPerHub; u++) {
      const user: EconomyEntity = {
        id: '',
        signer: String(signerNumber),
        name: `User${h + 1}.${u + 1}`,
        type: 'user'
      };
      users.push(user);
      all.push(user);
      signerNumber += 1;
    }
    usersByHub.push(users);
  }

  // Numbered Entity ids are chain-issued identities. Register the exact signer
  // boards first so the watcher can certify EntityRegistered evidence before H0
  // reaches durable storage; synthetic 0x01.. ids would fail the authority fence.
  console.log(`   Creating ${all.length} entities...`);
  const jadapter = getScenarioJAdapter(env);
  const jurisdiction = createJurisdictionConfig(
    config.jurisdictionName,
    jadapter.addresses.depository,
    jadapter.addresses.entityRegistry,
  );
  const registered = await registerEntities(
    env,
    jadapter,
    all.map(entity => ({
      name: entity.name,
      signer: entity.signer,
      position: { x: 0, y: 0, z: 0 },
    })),
    jurisdiction,
  );
  for (let index = 0; index < all.length; index += 1) {
    const entity = all[index];
    const registration = registered[index];
    if (!entity || !registration) throw new Error(`ECONOMY_REGISTRATION_MISSING:${index}`);
    entity.id = registration.id;
    entity.signer = registration.signer;
  }
  await registerRoutingHubs(env, ...hubs);

  console.log(`   ✅ Created ${hubs.length} hubs, ${all.length - hubs.length} users\n`);

  // Fund all entities
  console.log(`   Depositing ${config.initialCollateral} collateral for each entity...`);
  const fundingInputs: EntityInput[] = all.map(e => ({
    entityId: e.id,
    signerId: e.signer,
    entityTxs: [{
      type: 'mintReserves',
      data: {
        tokenId: config.tokenId,
        amount: config.initialCollateral
      }
    }]
  }));
  await process(env, fundingInputs);

  console.log(`   ✅ All entities funded\n`);

  return { hubs, users: usersByHub, all };
}

/**
 * Open bilateral account between entities with credit
 * Pattern: Creates account + extends credit both ways
 */
export async function openAccount(
  env: RuntimeReplica,
  entityA: EconomyEntity,
  entityB: EconomyEntity,
  creditLimit: bigint,
  tokenId: number
): Promise<void> {
  const { getProcess } = await import('../harness/helpers');
  const process = await getProcess();

  // A opens account with B
  await process(env, [{
    entityId: entityA.id,
    signerId: entityA.signer,
    entityTxs: [{
      type: 'openAccount',
      data: {
        targetEntityId: entityB.id,
        disputeConfig: defaultAccountDisputeConfig(),
        rebalancePolicy: {
          r2cRequestSoftLimit: creditLimit,
          hardLimit: creditLimit,
          maxAcceptableFee: 0n,
        },
      }
    }]
  }]);

  // Wait for bilateral account creation
  await converge(env);

  // Both extend credit
  await process(env, [
    {
      entityId: entityA.id,
      signerId: entityA.signer,
      entityTxs: [{
        type: 'extendCredit',
        data: {
          counterpartyEntityId: entityB.id,
          tokenId,
          amount: creditLimit
        }
      }]
    },
    {
      entityId: entityB.id,
      signerId: entityB.signer,
      entityTxs: [{
        type: 'extendCredit',
        data: {
          counterpartyEntityId: entityA.id,
          tokenId,
          amount: creditLimit
        }
      }]
    }
  ]);

  await converge(env);
}

/**
 * Connect economy - open accounts between hubs and their users
 * Creates hub-hub accounts + hub-user accounts
 */
export async function connectEconomy(
  env: RuntimeReplica,
  hubs: EconomyEntity[],
  users: EconomyEntity[][],
  creditLimit: bigint,
  tokenId: number
): Promise<void> {
  console.log(`🔗 Connecting economy accounts...\n`);

  // Connect hubs to each other (full mesh)
  console.log(`   Connecting ${hubs.length} hubs (mesh)...`);
  for (let i = 0; i < hubs.length; i++) {
    const leftHub = requireEconomyEntity(hubs[i], `hub[${i}]`);
    for (let j = i + 1; j < hubs.length; j++) {
      const rightHub = requireEconomyEntity(hubs[j], `hub[${j}]`);
      await openAccount(env, leftHub, rightHub, creditLimit, tokenId);
      await publishHubPeer(env, rightHub, leftHub.id);
      console.log(`   ✅ ${leftHub.name} ↔ ${rightHub.name}`);
    }
  }

  // Connect each user to their hub
  console.log(`\n   Connecting users to hubs...`);
  for (let h = 0; h < hubs.length; h++) {
    const hub = requireEconomyEntity(hubs[h], `hub[${h}]`);
    const hubUsers = users[h] ?? [];
    for (const user of hubUsers) {
      // The opener owns the explicit policy. Keep customer payouts free of an unrelated
      // automatic collateral request until the agreed credit limit is reached.
      await openAccount(env, user, hub, creditLimit, tokenId);
      console.log(`   ✅ ${hub.name} ↔ ${user.name}`);
    }
  }

  console.log(`\n   ✅ Economy connected!\n`);
}

async function converge(env: RuntimeReplica, maxCycles = 10): Promise<void> {
  const { converge: helperConverge } = await import('../harness/helpers');
  return helperConverge(env, maxCycles);
}

export const htlcRouteConvergenceCycleBudget = (intermediaryCount: number): number => {
  if (!Number.isSafeInteger(intermediaryCount) || intermediaryCount < 0) {
    throw new Error(`HTLC_ROUTE_INTERMEDIARY_COUNT_INVALID:${intermediaryCount}`);
  }
  const accountHops = intermediaryCount + 1;
  const forwardAccountCommits = accountHops;
  // Each encrypted layer is advanced by the recipient Entity's default
  // proposer in a separate signed frame. Plaintext is never part of the
  // preceding Account commit replay.
  const proposerOnionAdvanceFrames = accountHops;
  const reverseSecretCommits = accountHops;
  // Each intermediary learns the downstream preimage only when that Account
  // resolve commits. Its upstream resolve is queued in the same Entity replay,
  // then needs one subsequent Runtime tick to become the next Account proposal.
  const intermediarySecretPropagationFrames = intermediaryCount;
  const recipientRevealFrame = 1;
  const sourceResolutionFrame = 1;
  // Reverse settlement can commit adjacent Accounts in the same Runtime tick,
  // but their reliable ACKs still arrive one-by-one. Keep enough budget for
  // every intermediary boundary to drain before asserting strict idle.
  const terminalAccountAckCascadeFrames = intermediaryCount;
  const terminalReceiptFrame = 1;
  return forwardAccountCommits
    + proposerOnionAdvanceFrames
    + recipientRevealFrame
    + reverseSecretCommits
    + intermediarySecretPropagationFrames
    + sourceResolutionFrame
    + terminalAccountAckCascadeFrames
    + terminalReceiptFrame;
};

/** Snapshot the quoted transfer and balances before a single payment on a quiet route. */
export function captureHtlcRoute(env: RuntimeReplica, route: string[], tokenId: number, amount: bigint) {
  const quote = quoteHtlcPaymentRoute(env.gossip.getProfiles(), route, tokenId, amount);
  const state = (id: string) => findReplica(env, id)[1].state;
  const legs = route.slice(0, -1).map((from, i) => {
    const to = route[i + 1]!;
    const forward = i === 0 ? quote.senderLockAmount : quote.hopForwardAmounts.get(from);
    const before = state(from).accounts.get(to)?.state.deltas.get(tokenId)?.offdelta;
    if (before === undefined || forward === undefined) throw new Error(`HTLC_MISSING_LEG:${from}:${to}`);
    if (state(to).accounts.get(from)?.state.deltas.get(tokenId)?.offdelta !== before) {
      throw new Error(`HTLC_START_BALANCE_MISMATCH:${from}:${to}`);
    }
    return {
      from, to, forward, feesBefore: state(from).paybook.feesEarned,
      expected: before + deriveTransferOffdeltaChange(isLeftEntity(from, to), forward),
    };
  });
  assert(amount > 0n && legs.at(-1)?.forward === amount, 'The quote preserves the requested recipient amount');
  return {
    senderLockAmount: quote.senderLockAmount,
    assertSettled(label: string) {
      for (const [i, leg] of legs.entries()) {
        const { from, to, expected } = leg;
        const hop = `${label} hop ${i + 1}`;
        assertBilateralSync(env, from, to, tokenId, hop);
        const outgoing = state(from).accounts.get(to)!;
        const incoming = state(to).accounts.get(from)!;
        const actual = outgoing.state.deltas.get(tokenId)!.offdelta;
        assert(actual === expected, `${hop} offdelta ${actual} expected ${expected}`);
        assert([outgoing, incoming].every(a => !a.pendingFrame && a.state.locks.size === 0),
          `${hop} settled on both replicas`);
        assert(outgoing.currentHeight === incoming.currentHeight &&
          outgoing.currentFrame.stateHash === incoming.currentFrame.stateHash,
          `${hop} both peers committed the same final frame`);
        if (i === 0) continue;
        const fee = state(from).paybook.feesEarned - leg.feesBefore;
        const expectedFee = legs[i - 1]!.forward - leg.forward;
        assert(fee === expectedFee, `${hop} fee ${fee} expected ${expectedFee}`);
      }
    },
  };
}

/** Test HTLC payment through economy. */
export async function testHtlcRoute(
  env: RuntimeReplica,
  from: EconomyEntity,
  to: EconomyEntity,
  route: EconomyEntity[],
  amount: bigint,
  tokenId: number,
  description: string,
  opts?: { secret?: string; hashlock?: string }
): Promise<void> {
  const { getProcess } = await import('../harness/helpers');
  const process = await getProcess();

  console.log(`🔒 Testing HTLC: ${from.name} → ${route.map(e => e.name).join(' → ')} → ${to.name}`);
  console.log(`   Amount: ${amount}, Hops: ${route.length}\n`);

  const path = [from.id, ...route.map(entity => entity.id), to.id];
  const paymentCheck = captureHtlcRoute(env, path, tokenId, amount);
  const rawPayment = {
    type: 'htlcPayment' as const,
    data: {
      targetEntityId: to.id,
      route: path,
      tokenId,
      amount,
      maxSenderDebit: paymentCheck.senderLockAmount,
      deliveryMode: 'async' as const,
      description,
      ...(opts?.hashlock ? { hashlock: opts.hashlock } : {}),
    },
  };
  const payment = opts?.secret
    ? withDeterministicHtlcTestSecret(rawPayment, opts.secret)
    : rawPayment;
  await process(env, [{
    entityId: from.id,
    signerId: from.signer,
    entityTxs: [payment],
  }]);

  // Each Account hop commits once outward and once on secret return. The
  // recipient reveal, source resolution, and final reliable receipt are three
  // distinct durable R-frames. Budget the bounded pipeline by route depth;
  // productive frames must not look like a stuck transport.
  await converge(env, Math.max(10, htlcRouteConvergenceCycleBudget(route.length)));
  paymentCheck.assertSettled(description);
  console.log(`   ✅ HTLC complete\n`);
}
