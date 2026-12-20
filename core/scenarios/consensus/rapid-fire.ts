import { asTokenId } from '../../protocol/units';
/**
 * Rapid-Fire Payment Stress Test
 *
 * Tests bilateral consensus under high load:
 * - Alice→Hub→Bob: 100 batched $1 payments
 * - Bob→Hub→Alice: 100 batched $1 reverse payments
 * - Total: 200 payments, ~400 bilateral frames
 *
 * This stress-tests:
 * - Rollback handling under rapid proposals
 * - Frame chain integrity with high throughput
 * - Memory pool management
 * - Frame chain replay protection
 * - No deadlocks or infinite loops
 *
 * Run with: bun core/scenarios/consensus/rapid-fire.ts
 */

import { wholeUsdToTokenAmount } from '../../jurisdiction/machine/config/usd-reference-rate';
import type { RuntimeReplica } from '../../runtime/types';
import { defaultAccountDisputeConfigForParties } from '../../account/config/dispute-config';
import type { EntityInput } from '../../entity/types';
import { getPerfMs } from '../../support/time';
import {
  bindScenarioJReplica,
  ensureJAdapter,
  getJAdapterMode,
  createJReplica,
  createJurisdictionConfig,
  registerEntities,
} from '../harness/boot';
import { registerRoutingHubs, getOffdelta, converge, assert, enableStrictScenario, ensureSignerKeysFromSeed, requireRuntimeSeed } from '../harness/helpers';
import { isLeftEntity } from '../../account/utils';
import { quoteHtlcPaymentRoute } from '../../pathfinding/htlc-quote';
import { openRuntimeTraceScopeForTesting } from '../../runtime/observability/runtime-trace';

let _process: ((env: RuntimeReplica, inputs?: EntityInput[], delay?: number, single?: boolean) => Promise<RuntimeReplica>) | null = null;

const getProcess = async () => {
  if (!_process) {
    const runtime = await import('../../runtime');
    _process = runtime.processRuntime;
  }
  return _process;
};

const USDC = asTokenId(1);
const usd = (amount: number | bigint) => wholeUsdToTokenAmount(USDC, BigInt(amount));

// Using helpers from helpers.ts (no duplication)

export async function rapidFire(env: RuntimeReplica): Promise<void> {
  const restoreStrict = enableStrictScenario(env, 'Rapid Fire');
  const prevScenarioMode = env.scenarioMode;
  try {
  env.scenarioMode = true; // Deterministic time control
  requireRuntimeSeed(env, 'Rapid Fire');
  ensureSignerKeysFromSeed(env, ['1', '2', '3'], 'Rapid Fire');
  const process = await getProcess();

  if (env.scenarioMode && env.state.height === 0) {
    env.state.timestamp = 1;
  }

  console.log('═══════════════════════════════════════════════════════════════');
  console.log('     RAPID-FIRE: High-Load Bilateral Consensus Stress Test     ');
  console.log('═══════════════════════════════════════════════════════════════\n');

  // ============================================================================
  // SETUP: JAdapter + Entities
  // ============================================================================
  console.log('🏛️  Setting up test environment...');

  const jMode = getJAdapterMode();
  const jadapter = await ensureJAdapter(env, jMode);
  const jurisdiction = createJurisdictionConfig(
    'RapidFire',
    jadapter.addresses.depository,
    jadapter.addresses.entityRegistry,
  );
  await bindScenarioJReplica(
    env,
    createJReplica(env, 'RapidFire', jadapter.addresses.depository, { x: 0, y: 600, z: 0 }),
    jadapter,
  );
  jadapter.startWatching(env);

  const registered = await registerEntities(env, jadapter, [
    { name: 'Alice', signer: '1', position: { x: -20, y: -40, z: 0 } },
    { name: 'Hub', signer: '2', position: { x: 0, y: -20, z: 0 } },
    { name: 'Bob', signer: '3', position: { x: 20, y: -40, z: 0 } },
  ], jurisdiction);
  const alice = registered[0];
  const hub = registered[1];
  const bob = registered[2];
  if (!alice || !hub || !bob) {
    throw new Error('RAPID_FIRE_ENTITY_REGISTRATION_INCOMPLETE');
  }
  const entities = [alice, hub, bob];
  await registerRoutingHubs(env, hub);

  console.log(`  ✅ Created: ${entities.map(e => e.name).join(', ')}\n`);

  // ============================================================================
  // SETUP: Bilateral accounts
  // ============================================================================
  console.log('🔗 Opening bilateral accounts...');

  await process(env, [
    { entityId: alice.id, signerId: alice.signer, entityTxs: [{ type: 'openAccount', data: {
      targetEntityId: hub.id,
      disputeConfig: defaultAccountDisputeConfigForParties(alice.id, false, hub.id, true),
    } }] },
    { entityId: bob.id, signerId: bob.signer, entityTxs: [{ type: 'openAccount', data: {
      targetEntityId: hub.id,
      disputeConfig: defaultAccountDisputeConfigForParties(bob.id, false, hub.id, true),
    } }] },
  ]);

  await converge(env);
  console.log('  ✅ Alice-Hub and Bob-Hub accounts created\n');

  // ============================================================================
  // SETUP: Large credit limits (support 200 $1 payments)
  // ============================================================================
  console.log('💳 Setting up credit limits...');

  const creditLimit = usd(1_000_000); // 1M capacity each direction

  await process(env, [
    {
      entityId: alice.id,
      signerId: alice.signer,
      entityTxs: [
        { type: 'extendCredit', data: { counterpartyEntityId: hub.id, tokenId: USDC, amount: creditLimit } },
      ],
    },
    {
      entityId: hub.id,
      signerId: hub.signer,
      entityTxs: [
        { type: 'extendCredit', data: { counterpartyEntityId: alice.id, tokenId: USDC, amount: creditLimit } },
        { type: 'extendCredit', data: { counterpartyEntityId: bob.id, tokenId: USDC, amount: creditLimit } },
      ],
    },
    {
      entityId: bob.id,
      signerId: bob.signer,
      entityTxs: [
        { type: 'extendCredit', data: { counterpartyEntityId: hub.id, tokenId: USDC, amount: creditLimit } },
      ],
    },
  ]);

  await converge(env);
  console.log('  ✅ Bidirectional credit established\n');

  // ============================================================================
  // STRESS TEST: Rapid-fire payments (100 each direction)
  // ============================================================================
  console.log('═══════════════════════════════════════════════════════════════');
  console.log('    STRESS TEST: 100 payments A→H→B + 100 payments B→H→A      ');
  console.log('═══════════════════════════════════════════════════════════════\n');

  const paymentAmount = usd(1); // $1 per payment
  const paymentCount = 100;
  const batchSize = 5; // Smaller batches for better convergence
  const forwardSenderDebit = quoteHtlcPaymentRoute(
    env.gossip.getProfiles(), [alice.id, hub.id, bob.id], USDC, paymentAmount,
  ).senderLockAmount;
  const reverseSenderDebit = quoteHtlcPaymentRoute(
    env.gossip.getProfiles(), [bob.id, hub.id, alice.id], USDC, paymentAmount,
  ).senderLockAmount;

  let forwardCount = 0;
  let reverseCount = 0;
  const expectedReceipts = new Map<string, string>();
  const startTime = getPerfMs();
  let totalTime = 0;
  const paymentTrace = openRuntimeTraceScopeForTesting(env);

  console.log(`🚀 Sending ${paymentCount} payments each direction...\n`);

  try {
  for (let batch = 0; batch < paymentCount / batchSize; batch++) {
    const batchStart = getPerfMs();

    // Send batch of 10 forward + 10 reverse
    const batchInputs: EntityInput[] = [];

    for (let i = 0; i < batchSize; i++) {
      const forwardDescription = `Forward #${forwardCount++}`;
      expectedReceipts.set(forwardDescription, bob.id);
      // Forward: Alice → Hub → Bob
      batchInputs.push({
        entityId: alice.id,
        signerId: alice.signer,
        entityTxs: [{
          type: 'htlcPayment',
          data: {
            targetEntityId: bob.id,
            tokenId: USDC,
            amount: paymentAmount,
            maxSenderDebit: forwardSenderDebit,
            route: [alice.id, hub.id, bob.id],
            deliveryMode: 'instant',
            description: forwardDescription,
          },
        }],
      });

      const reverseDescription = `Reverse #${reverseCount++}`;
      expectedReceipts.set(reverseDescription, alice.id);
      // Reverse: Bob → Hub → Alice
      batchInputs.push({
        entityId: bob.id,
        signerId: bob.signer,
        entityTxs: [{
          type: 'htlcPayment',
          data: {
            targetEntityId: alice.id,
            tokenId: USDC,
            amount: paymentAmount,
            maxSenderDebit: reverseSenderDebit,
            route: [bob.id, hub.id, alice.id],
            deliveryMode: 'instant',
            description: reverseDescription,
          },
        }],
      });
    }

    // Submit batch
    await process(env, batchInputs);

    // Allow bilateral consensus to settle (more rounds for multi-hop)
    await converge(env, 50); // Each payment is 2 hops (A→H, H→B), needs ~8 rounds each

    const elapsed = getPerfMs() - batchStart;
    if (batch % 2 === 0) {
      console.log(`   Batch ${batch + 1}/${paymentCount / batchSize}: ${batchSize * 2} payments in ${elapsed}ms (${forwardCount} fwd, ${reverseCount} rev)`);
    }
  }

  totalTime = getPerfMs() - startTime;
  console.log(`\n✅ Stress test complete: ${forwardCount + reverseCount} payments in ${totalTime}ms`);
  console.log(`   Scenario rate: ${((forwardCount + reverseCount) / (totalTime / 1000)).toFixed(1)} receipts/sec (not HLT TPS)`);

  // Final convergence - drain all pending ACKs
  console.log('\n🔄 Final convergence (draining all pending frames)...');
  await converge(env, 200); // High-load needs many rounds to drain
  console.log('   ✅ All frames settled\n');
  } finally {
    paymentTrace.stop();
  }

  // ============================================================================
  // VERIFICATION
  // ============================================================================
  console.log('═══════════════════════════════════════════════════════════════');
  console.log('                   VERIFICATION                                ');
  console.log('═══════════════════════════════════════════════════════════════\n');

  const receivedByDescription = new Map<string, Record<string, unknown>>();
  const receiptErrors: string[] = [];
  const paymentSnapshots = paymentTrace.snapshots.slice(paymentTrace.startIndex);
  for (const log of paymentSnapshots.flatMap(snapshot => snapshot.logs ?? [])) {
    if (log.message !== 'HtlcReceived') continue;
    const data = (log.data ?? {}) as Record<string, unknown>;
    const description = String(data['description'] ?? '');
    const expectedRecipient = expectedReceipts.get(description);
    if (!expectedRecipient) continue;
    if (receivedByDescription.has(description)) receiptErrors.push(`duplicate:${description}`);
    if (String(data['entityId'] ?? '').toLowerCase() !== expectedRecipient.toLowerCase()) {
      receiptErrors.push(`recipient:${description}`);
    }
    if (String(data['fromEntity'] ?? '').toLowerCase() !== hub.id.toLowerCase()) {
      receiptErrors.push(`final-hop:${description}`);
    }
    if (BigInt(String(data['amount'] ?? '0')) !== paymentAmount) receiptErrors.push(`amount:${description}`);
    if (Number(data['tokenId']) !== USDC) receiptErrors.push(`token:${description}`);
    receivedByDescription.set(description, data);
  }
  assert(receiptErrors.length === 0, `Receipt integrity errors: ${receiptErrors.slice(0, 5).join(',')}`);
  assert(receivedByDescription.size === expectedReceipts.size,
    `Committed receipts ${receivedByDescription.size}/${expectedReceipts.size}`);
  assert(new Set([...receivedByDescription.values()].map(data => String(data['hashlock']))).size ===
    expectedReceipts.size, 'Every committed payment must have one unique hashlock');

  // Equal traffic in both directions should leave only symmetric routing-fee spread.
  const ahDelta = getOffdelta(env, alice.id, hub.id, USDC);
  const hbDelta = getOffdelta(env, hub.id, bob.id, USDC);
  const alicePerspective = isLeftEntity(alice.id, hub.id) ? ahDelta : -ahDelta;
  const hubPerspective = isLeftEntity(hub.id, bob.id) ? hbDelta : -hbDelta;

  console.log(`📊 Final positions:`);
  console.log(`   Alice→Hub: ${alicePerspective} (Alice perspective)`);
  console.log(`   Hub→Bob:   ${hubPerspective} (Hub perspective)`);

  const expectedForwardFees = (forwardSenderDebit - paymentAmount) * BigInt(paymentCount);
  const expectedReverseFees = (reverseSenderDebit - paymentAmount) * BigInt(paymentCount);
  assert(alicePerspective === -expectedForwardFees,
    `Alice-Hub exact fee carry: ${alicePerspective} === -${expectedForwardFees}`);
  assert(hubPerspective === expectedReverseFees,
    `Hub-Bob exact fee carry: ${hubPerspective} === ${expectedReverseFees}`);

  // Check no stuck mempools
  let totalMempool = 0;
  let totalPending = 0;

  for (const [, replica] of env.state.eReplicas) {
    for (const [, account] of replica.state.accounts) {
      totalMempool += account.mempool.length;
      if (account.pendingFrame) totalPending++;
    }
  }

  console.log(`\n🔍 Final state:`);
  console.log(`   Total mempool items: ${totalMempool}`);
  console.log(`   Pending frames: ${totalPending}`);
  console.log(`   Runtime frames: ${env.state.height}`);

  assert(totalMempool === 0, 'All mempools drained');
  assert(totalPending === 0, 'No pending frames');

  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log('✅ RAPID-FIRE STRESS TEST COMPLETE!');
  console.log(`   Payments: ${forwardCount + reverseCount}`);
  console.log(`   Duration: ${(totalTime / 1000).toFixed(1)}s`);
  console.log(`   Scenario receipt rate: ${((forwardCount + reverseCount) / (totalTime / 1000)).toFixed(1)}/s (not HLT TPS)`);
  console.log(`   Frames: ${env.state.height}`);
  console.log('═══════════════════════════════════════════════════════════════\n');
  } finally {
    env.scenarioMode = prevScenarioMode ?? false;
    restoreStrict();
  }
}

// Self-executing
if (import.meta.main) {
  const { createEmptyEnv } = await import('../../runtime');
  const env = createEmptyEnv();
  env.scenarioMode = true;
  await rapidFire(env);
}
