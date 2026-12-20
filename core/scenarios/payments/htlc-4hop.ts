/**
 * HTLC 4-Hop Route Test
 * Tests: Alice → Hub1 → Hub2 → Hub3 → Bob
 * Verifies onion routing, fees cascade, secret propagation
 */

import { isLeftEntity } from '../../protocol/identity/entity-id';
import type { RuntimeReplica } from '../../runtime/types';
import { createEconomy, connectEconomy, testHtlcRoute, type EconomyEntity } from './test-economy';
import { formatTokenMoney, usd, enableStrictScenario, ensureSignerKeysFromSeed, requireRuntimeSeed, findReplica } from '../harness/helpers';
import { bindScenarioJReplica, ensureJAdapter, createJReplica, getScenarioJAdapter, isScenarioJAdapterMissingError } from '../harness/boot';
import type { JAdapter } from '../../jurisdiction/adapter/types';
import { createRngFromEnv } from '../harness/seeded-rng';

const USDC_TOKEN_ID = 1;

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`❌ ASSERT: ${message}`);
  }
  console.log(`✅ ${message}`);
}

function requireEconomyEntity(entity: EconomyEntity | undefined, label: string): EconomyEntity {
  if (!entity) throw new Error(`HTLC_4HOP_MISSING_ENTITY: ${label}`);
  return entity;
}

export async function htlc4hop(env: RuntimeReplica): Promise<void> {
  const restoreStrict = enableStrictScenario(env, 'HTLC 4-Hop');
  const prevScenarioMode = env.scenarioMode;
  try {
  env.scenarioMode = true; // Deterministic time control
  requireRuntimeSeed(env, 'HTLC 4-Hop');
  ensureSignerKeysFromSeed(env, ['1', '2', '3', '4', '5', '6'], 'HTLC 4-Hop');
  const rng = createRngFromEnv(env); // Deterministic RNG for HTLC secrets
  console.log('═══════════════════════════════════════════════════════════');
  console.log('          HTLC 4-HOP ONION ROUTING TEST                    ');
  console.log('═══════════════════════════════════════════════════════════\n');

  // Setup JAdapter (browservm or rpc, depending on JADAPTER_MODE)
  let jadapter: JAdapter;
  try {
    jadapter = getScenarioJAdapter(env);
  } catch (error) {
    if (!isScenarioJAdapterMissingError(error)) throw error;
    jadapter = await ensureJAdapter(env);
    await bindScenarioJReplica(
      env,
      createJReplica(env, '4-Hop Demo', jadapter.addresses.depository),
      jadapter,
    );
    jadapter.startWatching(env);
  }

  // Create economy: 3 hubs + 2 users
  const { hubs, users } = await createEconomy(env, {
    numHubs: 3,
    usersPerHub: 1,
    initialCollateral: usd(500_000),
    creditLimit: usd(200_000),
    tokenId: USDC_TOKEN_ID,
    jurisdictionName: '4-Hop Demo'
  });

  const hub1 = requireEconomyEntity(hubs[0], 'hub1');
  const hub2 = requireEconomyEntity(hubs[1], 'hub2');
  const hub3 = requireEconomyEntity(hubs[2], 'hub3');
  const alice = requireEconomyEntity(users[0]?.[0], 'alice');
  const bob = requireEconomyEntity(users[2]?.[0], 'bob');

  console.log(`📋 Entities created:`);
  console.log(`   Alice: ${alice.id.slice(-4)} (user, connected to ${hub1.name})`);
  console.log(`   ${hub1.name}: ${hub1.id.slice(-4)}`);
  console.log(`   ${hub2.name}: ${hub2.id.slice(-4)}`);
  console.log(`   ${hub3.name}: ${hub3.id.slice(-4)}`);
  console.log(`   Bob: ${bob.id.slice(-4)} (user, connected to ${hub3.name})\n`);

  // Connect accounts
  await connectEconomy(env, hubs, users, usd(200_000), USDC_TOKEN_ID);

  // Test 4-hop route with SEQUENTIAL PAYMENTS: Alice → Hub1 → Hub2 → Hub3 → Bob
  console.log('\n═══════════════════════════════════════');
  console.log('🚀 TESTING 4-HOP HTLC WITH SEQUENTIAL PAYMENTS');
  console.log('═══════════════════════════════════════\n');

  const route = [hub1, hub2, hub3];
  const paymentAmounts = [
    usd(10_000),  // Payment 1
    usd(15_000),  // Payment 2
    usd(20_000),  // Payment 3
    usd(5_000),   // Payment 4 (small)
  ];

  console.log(`🔥 Sending ${paymentAmounts.length} payment(s) through 4-hop route...\n`);

  // Send payments sequentially (concurrent HTLCs have capacity hold conflicts)
  for (let i = 0; i < paymentAmounts.length; i++) {
    const htlc = rng.nextHashlock(); // Deterministic secret for each payment
    await testHtlcRoute(env, alice, bob, route, paymentAmounts[i]!, USDC_TOKEN_ID, `Payment ${i + 1}/${paymentAmounts.length}`, htlc);
  }

  console.log(`\n✅ All ${paymentAmounts.length} payments processed!\n`);

  // Verify settlement
  console.log('🔍 Verifying 4-hop settlement...\n');

  const [, aliceRep] = findReplica(env, alice.id);
  const [, hub1Rep] = findReplica(env, hub1.id);
  const [, hub2Rep] = findReplica(env, hub2.id);
  const [, hub3Rep] = findReplica(env, hub3.id);

  // All locks should be cleared (auto-revealed)
  const aliceHub1Account = aliceRep.state.accounts.get(hub1.id);
  const hub1Hub2Account = hub1Rep.state.accounts.get(hub2.id);
  const hub2Hub3Account = hub2Rep.state.accounts.get(hub3.id);
  const hub3BobAccount = hub3Rep.state.accounts.get(bob.id);

  console.log(`   Locks after settlement:`);
  console.log(`   Alice-Hub1: ${aliceHub1Account?.state.locks.size || 0}`);
  console.log(`   Hub1-Hub2: ${hub1Hub2Account?.state.locks.size || 0}`);
  console.log(`   Hub2-Hub3: ${hub2Hub3Account?.state.locks.size || 0}`);
  console.log(`   Hub3-Bob: ${hub3BobAccount?.state.locks.size || 0}\n`);

  for (const [index, account] of [aliceHub1Account, hub1Hub2Account, hub2Hub3Account, hub3BobAccount].entries()) {
    assert(account?.state.locks.size === 0, `Hop ${index + 1} has no pending locks`);
  }

  const totalFeesEarned = hub1Rep.state.paybook.feesEarned +
                          hub2Rep.state.paybook.feesEarned +
                          hub3Rep.state.paybook.feesEarned;

  console.log(`   Fees collected (across ${paymentAmounts.length} payments):`);
  console.log(`   Hub1: ${hub1Rep.state.paybook.feesEarned}`);
  console.log(`   Hub2: ${hub2Rep.state.paybook.feesEarned}`);
  console.log(`   Hub3: ${hub3Rep.state.paybook.feesEarned}`);
  console.log(`   Total earned: ${totalFeesEarned}`);
  console.log(`   Expected: dynamic (directional fees)\n`);

  // Verify deltas (total across all payments)
  const aliceHub1Delta = aliceHub1Account?.state.deltas.get(USDC_TOKEN_ID);
  const hub3BobDelta = hub3BobAccount?.state.deltas.get(USDC_TOKEN_ID);
  if (!aliceHub1Delta || !hub3BobDelta) throw new Error('HTLC_4HOP_ENDPOINT_DELTA_MISSING');

  const totalPaymentAmount = paymentAmounts.reduce((sum, amt) => sum + amt, 0n);

  console.log(`   Delta changes (total):`);
  console.log(`   Alice-Hub1 offdelta: ${aliceHub1Delta.offdelta} (Alice paid)`);
  console.log(`   Hub3-Bob offdelta: ${hub3BobDelta.offdelta} (Bob received)`);
  console.log(`   Total sent: ${totalPaymentAmount}\n`);

  // These accounts start at zero. The canonical sign depends on the seed's entity ordering.
  const alicePaid = (isLeftEntity(alice.id, hub1.id) ? -1n : 1n) * aliceHub1Delta.offdelta;
  const bobReceived = (isLeftEntity(hub3.id, bob.id) ? -1n : 1n) * hub3BobDelta.offdelta;

  const spread = alicePaid - bobReceived;
  assert(bobReceived === totalPaymentAmount, `Bob received exactly ${bobReceived} of ${totalPaymentAmount}`);
  assert(totalFeesEarned > 0n, `Intermediaries earned non-zero fees: ${totalFeesEarned}`);
  assert(spread === totalFeesEarned, `Sender debit minus recipient credit equals fees: ${spread} === ${totalFeesEarned}`);

  console.log('═══════════════════════════════════════');
  console.log('✅ 4-HOP HTLC TEST PASSED!');
  console.log(`   Payments: ${paymentAmounts.length} sequential`);
  console.log(`   Route: ${route.length + 2} entities (${route.length} intermediate hops)`);
  console.log(`   Privacy: RSA-OAEP encrypted envelopes (each hop only sees nextHop)`);
  console.log(`   Fees: ${formatTokenMoney(USDC_TOKEN_ID, totalFeesEarned)} total (${paymentAmounts.length} payments × 3 hops)`);
  console.log(`   Settlement: All ${paymentAmounts.length} payments atomic via secret revelation`);
  console.log(`   Total volume: ${formatTokenMoney(USDC_TOKEN_ID, totalPaymentAmount)}`);
  console.log('═══════════════════════════════════════\n');
  } finally {
    env.scenarioMode = prevScenarioMode ?? false;
    restoreStrict();
  }
}

// CLI entry point
if (import.meta.main) {
  const runtime = await import('../../runtime');
  const env = runtime.createEmptyEnv();
  env.scenarioMode = true;
  env.state.timestamp = 1000;
  env.runtimeSeed = 'htlc-4hop-cli-seed-42';

  await htlc4hop(env);

  console.log(`✅ 4-hop test complete! Total frames: ${env.state.height}\n`);
  process.exit(0);
}
