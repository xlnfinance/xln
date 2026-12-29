/**
 * Dispute Lifecycle Scenario (unilateral dispute path)
 *
 * Verifies:
 * 1) disputeStart freezes account immediately (local shadow state)
 * 2) DisputeStarted/DisputeFinalized are handled unilaterally (no j_event_claim path)
 * 3) DisputeFinalized clears activeDispute but keeps the account finalized-disputed
 * 4) finalized Accounts stay permanently closed and reject later business traffic
 * 5) one award pays USDC in full and splits USDT between collateral, reserve and debt
 */

import type { RuntimeReplica } from '../../runtime/types';
import { defaultAccountDisputeConfig } from '../../account/config/dispute-config';
import { decodeUint768 } from '../../protocol/crypto/abi-money';
import { bootScenario, DEMO_JURISDICTION_NAME, registerEntities, fundEntities } from '../harness/boot';
import {
  getProcess,
  converge,
  syncChain,
  processJEvents,
  assert,
  findReplica,
  usd,
  checkAccountConservation,
  enableStrictScenario,
  pinScenarioJurisdictionUnix,
  readScenarioJurisdictionUnix,
  advanceScenarioPastDisputeTimeout,
  formatTokenMoney,
  snap,
} from '../harness/helpers';
import { tell } from '../harness/narration';
import { CHALLENGE_WINDOW_WHY, DISPUTE_PARALLEL, SETTLEMENT_ASSET, disputeWindowText } from '../harness/story';

const USDC = 1;
const USDT = 3;
const usdc = (amount: bigint): string => formatTokenMoney(USDC, amount);
// Presentation amounts: the same order of magnitude as the other parts.
const RESERVE = usd(2_000_000);
const CREDIT = usd(500_000);
const OWED = usd(100_000);
// Both stablecoins have six decimals. Only the USDT leg has a shortfall.
const CLAIM = usd(250);
const COLLATERAL = usd(100);
const FREE_RESERVE = usd(100);
const SHORTFALL = CLAIM - COLLATERAL - FREE_RESERVE;
const DETERMINISTIC_DISPUTE_START_UNIX = 4_102_500_000;

type Registered = { id: string; signer: string; name: string };
const requireRegistered = (entity: Registered | undefined, name: string): Registered => {
  if (!entity) {
    throw new Error(`DISPUTE_LIFECYCLE_MISSING_ENTITY:${name}`);
  }
  return entity;
};

export async function runDisputeLifecycle(runtimeReplica: RuntimeReplica): Promise<RuntimeReplica> {
  console.log('\n' + '='.repeat(80));
  console.log('  DISPUTE LIFECYCLE SCENARIO (UNILATERAL)');
  console.log('='.repeat(80));

  const process = await getProcess();
  const { env, jadapter, jurisdiction } = await bootScenario({
    name: 'dispute-lifecycle',
    jurisdictionName: DEMO_JURISDICTION_NAME,
    signerIds: ['2', '3'],
    runtimeReplica,
  });
  env.quietRuntimeLogs = true;
  const scenarioDebug = (globalThis as { process?: { env?: Record<string, string | undefined> } })
    .process?.env?.['XLN_SCENARIO_DEBUG'] === '1';
  if (scenarioDebug) env.scenarioLogLevel = 'debug';
  const restoreStrict = enableStrictScenario(env, 'dispute-lifecycle');

  try {
    const advanceRuntimeTimestamp = (nextTs: number) => {
      // Entity timestamps are consensus state and advance only inside a signed
      // frame. The runtime clock makes scheduledWake due; its frame commits the
      // matching Entity timestamp without mutating a certified state in place.
      env.state.timestamp = nextTs;
    };

    snap(env, 'Two banks join the Depository', {
      what: 'Alice and Hub register as entities on the Depository contract, each controlled by its own signing board.',
      why: 'This scenario shows the exit path: what a bank can do on its own when its counterparty stops cooperating.',
      tradfiParallel: 'Opening accounts in the settlement system before any bilateral business.',
      keyMetrics: ['Participants: 2', `Jurisdiction: ${DEMO_JURISDICTION_NAME}`],
    });
    const registered = await registerEntities(
      env,
      jadapter,
      [
        { name: 'Alice', signer: '2', position: { x: -40, y: -30, z: 0 } },
        { name: 'Hub', signer: '3', position: { x: 40, y: -30, z: 0 } },
      ],
      jurisdiction,
    ) as Registered[];
    const alice = requireRegistered(registered[0], 'Alice');
    const hub = requireRegistered(registered[1], 'Hub');
    // "Hub" is a name in the story. The credit, the collateral and the debt below are those of any two people.
    assert(
      [alice, hub].every(({ id }) => !findReplica(env, id)[1].state.profile.isHub),
      'Neither side has the role of a hub',
      env,
    );

    snap(env, 'Test balances credited on the Depository', {
      what: `Alice and Hub each hold ${usdc(RESERVE)} of test balance as reserves on the Depository.`,
      why: 'Reserves are what a dispute is paid from, so an exit does not depend on the counterparty\'s goodwill, only on its reserve.',
      tradfiParallel: SETTLEMENT_ASSET,
      keyMetrics: [`Alice reserve: ${usdc(RESERVE)}`, `Hub reserve: ${usdc(RESERVE)}`],
    });
    await fundEntities(env, jadapter, [
      { id: alice.id, tokenId: USDC, amount: RESERVE },
      { id: hub.id, tokenId: USDC, amount: RESERVE },
      { id: hub.id, tokenId: USDT, amount: COLLATERAL + FREE_RESERVE },
    ]);

    snap(env, 'Account opened with a credit line', {
      what: `Alice opens a bilateral account with Hub and grants Hub a ${usdc(CREDIT)} credit line.`,
      why: 'Credit lets Hub owe Alice without posting collateral first. Alice alone sets how much unsecured exposure she accepts.',
      tradfiParallel: 'A bilateral credit limit, set by the bank that carries the risk.',
      keyMetrics: [`Credit Alice → Hub: ${usdc(CREDIT)}`],
    });

    // Open Alice<->Hub bilateral account
    await process(env, [{
      entityId: alice.id,
      signerId: alice.signer,
      entityTxs: [{
        type: 'openAccount',
        data: {
          targetEntityId: hub.id,
          disputeConfig: defaultAccountDisputeConfig(),
          tokenId: USDC,
          creditAmount: CREDIT,
        },
      }],
    }]);
    for (let i = 0; i < 4; i++) await process(env);
    await converge(env, 12);

    snap(env, 'Hub posts 100 USDT as collateral', {
      what: 'Alice also accepts USDT on credit. Hub locks half of its 200 USDT on their account.',
      why: 'The locked funds belong to this account. Only the remaining 100 USDT can cover a shortfall.',
    });
    await process(env, [{
      entityId: alice.id,
      signerId: alice.signer,
      entityTxs: [{ type: 'extendCredit', data: { counterpartyEntityId: hub.id, tokenId: USDT, amount: CLAIM } }],
    }]);
    await converge(env, 12);
    await process(env, [{
      entityId: hub.id,
      signerId: hub.signer,
      entityTxs: [
        { type: 'r2c', data: { counterpartyId: alice.id, tokenId: USDT, amount: COLLATERAL } },
        { type: 'j_broadcast', data: {} },
      ],
    }]);
    await syncChain(env, 5);
    await processJEvents(env);
    await converge(env, 12);
    assert(await jadapter.getCollateral(alice.id, hub.id, USDT) === COLLATERAL, 'Missing USDT collateral', env);

    snap(env, `Hub pays Alice ${usdc(OWED)}`, {
      what: `Both sign payments of ${usdc(OWED)} and 250 USDT. Hub has enough USDC but only 200 USDT.`,
      why: 'Every co-signed frame is evidence. Either side can take the latest one to the Depository without asking the other.',
      tradfiParallel: 'A bilateral payment against a credit line, confirmed by both banks at once.',
      keyMetrics: [`Hub owes Alice: ${usdc(OWED)}`],
    });

    // Seed at least one settled bilateral frame (ensures counterparty dispute proof metadata is present)
    await process(env, [{
      entityId: hub.id,
      signerId: hub.signer,
      entityTxs: [{ tokenId: USDC, amount: OWED }, { tokenId: USDT, amount: CLAIM }].map(({ tokenId, amount }) => ({
        type: 'directPayment' as const,
        data: {
          targetEntityId: alice.id,
          tokenId,
          amount,
          route: [hub.id, alice.id],
          deliveryMode: 'direct' as const,
          description: `dispute-seed-payment-${tokenId}`,
        },
      })),
    }]);
    for (let i = 0; i < 6; i++) await process(env);
    await converge(env, 12);

    const aliceAccountPre = findReplica(env, alice.id)[1].state.accounts.get(hub.id);
    const hubAccountPre = findReplica(env, hub.id)[1].state.accounts.get(alice.id);
    assert(!!aliceAccountPre && !!hubAccountPre, 'Alice↔Hub account missing', env);
    assert(
      !!aliceAccountPre!.counterpartyDisputeProofHanko,
      'Missing counterpartyDisputeProofHanko before disputeStart',
      env,
    );

    snap(env, 'Alice freezes the account', {
      what: 'Alice decides to exit on her own, for example because Hub stopped responding. Her copy of the account freezes and a dispute based on the last state both parties signed is drafted.',
      why: 'Exit does not need the counterparty. The last co-signed state is enough to claim what the account owes.',
      tradfiParallel: 'Invoking a close-out clause on the last confirmed position, without the defaulting party\'s cooperation.',
      keyMetrics: ['Account status: disputed'],
    });

    // Freeze locally before creating the jurisdiction batch.
    await process(env, [{
      entityId: alice.id,
      signerId: alice.signer,
      entityTxs: [{
        type: 'prepareDispute',
        data: { counterpartyEntityId: hub.id, description: 'safety-freeze-check' },
      }],
    }]);
    const aliceAccountPreparing = findReplica(env, alice.id)[1].state.accounts.get(hub.id);
    assert(aliceAccountPreparing?.status === 'disputed', 'ready prepareDispute must auto-draft disputeStart', env);

    const aliceAccountFrozen = findReplica(env, alice.id)[1].state.accounts.get(hub.id);
    assert(aliceAccountFrozen?.status === 'disputed', 'disputeStart must transition prepared account to disputed', env);
    assert(!aliceAccountFrozen?.pendingFrame, 'pendingFrame must be cleared on freeze', env);
    assert(!aliceAccountFrozen?.pendingAccountInput, 'pendingAccountInput must be cleared on freeze', env);
    assert(env.state.jReplicas.size > 0, 'jReplicas missing', env);
    assert(
      (findReplica(env, alice.id)[1].state.jBatchState?.batch?.disputeStarts?.length || 0) > 0,
      'disputeStart was not added to jBatch',
      env,
    );

    // Anvil automining derives a block timestamp from elapsed host time even
    // when genesis is fixed. Pin the economically relevant dispute-start block
    // so repeated runs exercise identical challenge windows and J-event bytes.
    await pinScenarioJurisdictionUnix(env, jadapter, DETERMINISTIC_DISPUTE_START_UNIX);

    const challengeWindow = disputeWindowText(aliceAccountFrozen!.state.disputeConfig);
    snap(env, 'Dispute filed: the challenge window opens', {
      what: `Alice submits the dispute to the Depository with the last co-signed state as evidence. Hub has ${challengeWindow} to answer with a newer state signed by both; the demo fast-forwards the clock.`,
      why: CHALLENGE_WINDOW_WHY,
      tradfiParallel: 'Filing a claim with a set period for the other side to contest it with later evidence.',
      keyMetrics: [`Challenge window: ${challengeWindow}`],
    });

    // Broadcast disputeStart and process unilateral j-events
    await process(env, [{
      entityId: alice.id,
      signerId: alice.signer,
      entityTxs: [{ type: 'j_broadcast', data: {} }],
    }]);
    await syncChain(env, 5);
    await processJEvents(env);
    await converge(env, 12);

    const aliceAfterStart = findReplica(env, alice.id)[1].state.accounts.get(hub.id);
    const hubAfterStart = findReplica(env, hub.id)[1].state.accounts.get(alice.id);
    assert(!!aliceAfterStart?.activeDispute, 'Alice activeDispute not set after DisputeStarted', env);
    assert(!!hubAfterStart?.activeDispute, 'Hub activeDispute not set after DisputeStarted', env);
    assert(aliceAfterStart?.status === 'disputed', 'Alice status must remain disputed after start', env);
    assert(hubAfterStart?.status === 'disputed', 'Hub status must be disputed after start', env);

    // Business txs must be blocked while disputed (only J-event bookkeeping is allowed).
    // Keep this in sync with core/account/tx/apply.ts disputed gate.
    const frameBeforeBlockedTraffic = Number(aliceAfterStart?.currentHeight || 0);
    snap(env, 'Both sides are frozen', {
      what: `Alice tries to send ${usdc(usd(5_000))} and Hub tries to send ${usdc(usd(7_000))} while the dispute is open. Both payments are rejected.`,
      why: 'A disputed account accepts only on-chain events, so nobody can change the state that is being adjudicated.',
      tradfiParallel: 'A position under close-out is frozen; new trades cannot alter it.',
      keyMetrics: ['Payments accepted: 0'],
    });
    await process(env, [{
      entityId: alice.id,
      signerId: alice.signer,
      entityTxs: [{
        type: 'directPayment',
        data: {
          targetEntityId: hub.id,
          tokenId: USDC,
          amount: usd(5_000),
          route: [alice.id, hub.id],
          deliveryMode: 'direct',
          description: 'must-fail-while-disputed',
        },
      }],
    }]);
    for (let i = 0; i < 4; i++) await process(env);
    await converge(env, 6);
    const frameAfterBlockedTraffic = Number(findReplica(env, alice.id)[1].state.accounts.get(hub.id)?.currentHeight || 0);
    assert(
      frameAfterBlockedTraffic === frameBeforeBlockedTraffic,
      `Disputed account accepted business tx unexpectedly (${frameBeforeBlockedTraffic} -> ${frameAfterBlockedTraffic})`,
      env,
    );

    // Both sides must reject business traffic while disputed.
    const hubFrameBeforeBlockedTraffic = Number(hubAfterStart?.currentHeight || 0);
    await process(env, [{
      entityId: hub.id,
      signerId: hub.signer,
      entityTxs: [{
        type: 'directPayment',
        data: {
          targetEntityId: alice.id,
          tokenId: USDC,
          amount: usd(7_000),
          route: [hub.id, alice.id],
          deliveryMode: 'direct',
          description: 'must-fail-on-hub-while-disputed',
        },
      }],
    }]);
    for (let i = 0; i < 4; i++) await process(env);
    await converge(env, 6);
    const hubFrameAfterBlockedTraffic = Number(findReplica(env, hub.id)[1].state.accounts.get(alice.id)?.currentHeight || 0);
    assert(
      hubFrameAfterBlockedTraffic === hubFrameBeforeBlockedTraffic,
      `Disputed hub-side account accepted business tx unexpectedly (${hubFrameBeforeBlockedTraffic} -> ${hubFrameAfterBlockedTraffic})`,
      env,
    );

    // Finalize must not enqueue before timeout.
    const active = aliceAfterStart.activeDispute;
    const { leftResponseSeconds, rightResponseSeconds } = aliceAfterStart.state.disputeConfig;
    const timeoutUnix = active.disputeTimeout;
    assert(
      active.disputeStartTimestamp !== undefined &&
        timeoutUnix === active.disputeStartTimestamp + leftResponseSeconds + rightResponseSeconds,
      'Dispute timeout differs from the two signed challenge windows',
      env,
    );
    const onChain = await jadapter.getAccountInfo(alice.id, hub.id);
    assert(onChain.disputeTimeout === BigInt(timeoutUnix), 'Dispute timeout differs on chain', env);
    const assertNoFinalization = () => {
      const state = findReplica(env, alice.id)[1].state;
      const pending = state.accounts.get(hub.id)?.activeDispute;
      assert(pending?.disputeTimeout === timeoutUnix && !pending.finalizeQueued, 'Early finalization queued', env);
      assert(!state.jBatchState?.batch?.disputeFinalizations?.length, 'Early finalization drafted', env);
      assert(!state.jBatchState?.sentBatch?.batch?.disputeFinalizations?.length, 'Early finalization sent', env);
    };
    assertNoFinalization();
    snap(env, 'Too early to finalize', {
      what: 'Alice tries to finalize before the challenge window ends. Nothing is submitted.',
      why: 'The window protects the counterparty: Hub must get its full time to present a newer state.',
      tradfiParallel: 'A claim cannot be enforced before the contest period has run.',
    });
    await process(env, [{
      entityId: alice.id,
      signerId: alice.signer,
      entityTxs: [{
        type: 'disputeFinalize',
        data: {
          counterpartyEntityId: hub.id,
          description: 'must-reject-early-timeout',
        },
      }],
    }]);
    await process(env);
    assertNoFinalization();
    const afterEarly = await jadapter.getAccountInfo(alice.id, hub.id);
    assert(
      afterEarly.disputeHash === onChain.disputeHash && afterEarly.nonce === onChain.nonce &&
        afterEarly.disputeTimeout === onChain.disputeTimeout,
      'Early finalization changed the dispute on chain',
      env,
    );

    // Advance jurisdiction wall-clock past absolute unix challenge end.
    const currentUnix = await readScenarioJurisdictionUnix(jadapter);
    assert(
      timeoutUnix > currentUnix,
      `Expected present-or-future unix timeout, got timeout=${timeoutUnix}, current=${currentUnix}`,
      env,
    );
    const checkFunds = async (tokenId: number, aliceReserve: bigint, hubReserve: bigint, locked: bigint, debt: bigint) => {
      assert(await jadapter.getReserves(alice.id, tokenId) === aliceReserve, `Wrong Alice reserve for token ${tokenId}`, env);
      assert(await jadapter.getReserves(hub.id, tokenId) === hubReserve, `Wrong Hub reserve for token ${tokenId}`, env);
      assert(await jadapter.getCollateral(alice.id, hub.id, tokenId) === locked, `Wrong collateral for token ${tokenId}`, env);
      const outstanding = decodeUint768(await jadapter.depository.debtOutstanding(hub.id, tokenId));
      assert(outstanding === debt, `Hub debt for token ${tokenId} was ${outstanding}, expected ${debt}`, env);
    };
    await checkFunds(USDC, RESERVE, RESERVE, 0n, 0n);
    await checkFunds(USDT, 0n, FREE_RESERVE, COLLATERAL, 0n);

    await advanceScenarioPastDisputeTimeout(env, jadapter, timeoutUnix);

    let autoFinalizeObserved = false;
    for (let i = 0; i < 40; i++) {
      advanceRuntimeTimestamp((env.state.timestamp || 0) + 1000);
      if (i === 0) {
        snap(env, 'Window closes: finalization submitted', {
          what: 'No newer state arrived. Alice\'s runtime submits the finalization on its own; the Depository will apply the last co-signed state.',
          why: 'A deadline, not a negotiation, ends the dispute.',
          tradfiParallel: 'The contest period lapses and the claim becomes enforceable.',
        });
      }
      await process(env);
      await syncChain(env, 3);
      await processJEvents(env);
      await converge(env, 6);
      const acc = findReplica(env, alice.id)[1].state.accounts.get(hub.id);
      if (!acc?.activeDispute) {
        autoFinalizeObserved = true;
        break;
      }
    }
    if (!autoFinalizeObserved) {
      const aliceState = findReplica(env, alice.id)[1].state;
      const account = aliceState.accounts.get(hub.id);
      const deadlineHook = aliceState.crontabState?.hooks?.get(`dispute-deadline:${hub.id.toLowerCase()}`);
      throw new Error(
        `ASSERTION FAILED: Auto dispute finalize did not complete after timeout ` +
        `(runtimeTs=${env.state.timestamp} entityTs=${aliceState.timestamp} ` +
        `jHeight=${String(env.state.jReplicas.values().next().value?.blockNumber ?? 'missing')} ` +
        `timeout=${String(account?.activeDispute?.disputeTimeout ?? 'cleared')} ` +
        `observed=${String(account?.activeDispute?.observedOnChain ?? false)} ` +
        `finalizeQueued=${String(account?.activeDispute?.finalizeQueued ?? false)} ` +
        `hookAt=${String(deadlineHook?.triggerAt ?? 'missing')} ` +
        `draft=${aliceState.jBatchState?.batch?.disputeFinalizations?.length ?? 0} ` +
        `sent=${aliceState.jBatchState?.sentBatch?.batch?.disputeFinalizations?.length ?? 0})`,
      );
    }

    const aliceAfterFinalize = findReplica(env, alice.id)[1].state.accounts.get(hub.id);
    const hubAfterFinalize = findReplica(env, hub.id)[1].state.accounts.get(alice.id);
    assert(!aliceAfterFinalize?.activeDispute, 'Alice activeDispute must clear after DisputeFinalized', env);
    assert(!hubAfterFinalize?.activeDispute, 'Hub activeDispute must clear after DisputeFinalized', env);
    assert(
      aliceAfterFinalize?.status === 'disputed',
      'Alice account must remain finalized-disputed until explicit reopen',
      env,
    );
    assert(
      hubAfterFinalize?.status === 'disputed',
      'Hub account must remain finalized-disputed until explicit reopen',
      env,
    );

    const aliceOnChainNonce = Number(aliceAfterFinalize?.state.jNonce || 0);
    const hubOnChainNonce = Number(hubAfterFinalize?.state.jNonce || 0);
    assert(
      Number(aliceAfterFinalize?.proofHeader?.nextProofNonce || 0) >= aliceOnChainNonce + 1,
      'Alice proofHeader.nextProofNonce must be onChain+1 after finalize',
      env,
    );
    assert(
      Number(hubAfterFinalize?.proofHeader?.nextProofNonce || 0) >= hubOnChainNonce + 1,
      'Hub proofHeader.nextProofNonce must be onChain+1 after finalize',
      env,
    );

    const finalized = await jadapter.getAccountInfo(alice.id, hub.id);
    assert(finalized.disputeTimeout === 0n && finalized.nonce > onChain.nonce, 'Dispute not finalized on chain', env);
    await checkFunds(USDC, RESERVE + OWED, RESERVE - OWED, 0n, 0n);
    await checkFunds(USDT, CLAIM - SHORTFALL, 0n, 0n, SHORTFALL);

    const aliceState = findReplica(env, alice.id)[1].state;
    const hubState = findReplica(env, hub.id)[1].state;
    for (const account of [aliceAfterFinalize, hubAfterFinalize]) {
      for (const tokenId of [USDC, USDT]) {
        const delta = account.state.deltas.get(tokenId);
        assert(!delta || (delta.collateral === 0n && delta.offdelta === 0n && delta.ondelta === 0n),
          `Finalized token ${tokenId} still has an account balance`, env);
      }
    }
    for (const debts of [aliceState.inDebtsByToken, hubState.outDebtsByToken]) {
      const [entry, extra] = Array.from(debts?.get(USDT)?.values() ?? []);
      assert(entry && !extra && entry.creditor.toLowerCase() === alice.id && entry.debtor.toLowerCase() === hub.id,
        'Expected a single USDT debt from Hub to Alice', env);
      assert(entry.createdAmount === SHORTFALL && entry.remainingAmount === SHORTFALL && entry.paidAmount === 0n,
        'The USDT debt must equal the unpaid remainder', env);
      assert(!debts?.get(USDC)?.size, 'The fully paid USDC claim created debt', env);
    }

    tell(env, {
      title: 'Alice receives the full USDC claim and 200 USDT',
      what: `Hub pays ${usdc(OWED)} from reserve. The 250 USDT claim draws 100 from collateral and 100 from reserve.`,
      why: 'The remaining 50 USDT stays on the Depository as a debt from Hub to Alice.',
      tradfiParallel: DISPUTE_PARALLEL,
      keyMetrics: [`Paid to Alice: ${usdc(OWED)} and 200 USDT`, 'Debt: 50 USDT'],
    });

    const finalizedHeight = Number(aliceAfterFinalize?.currentHeight || 0);
    snap(env, 'The account is closed; Hub still owes 50 USDT', {
      what: `Hub has no USDT left in reserve, so the rest of the claim stays an on-chain debt in USDT: its USDC is not converted. The account itself takes no more payments.`,
      why: 'A finalized dispute cannot be reopened by accident. Further business needs a new account and new signatures.',
      tradfiParallel: 'A terminated agreement: new transactions need a new contract.',
      keyMetrics: ['Account status: closed'],
    });
    await process(env, [{
      entityId: alice.id,
      signerId: alice.signer,
      entityTxs: [{
        type: 'directPayment',
        data: {
          targetEntityId: hub.id,
          tokenId: USDC,
          amount: usd(1_000),
          route: [alice.id, hub.id],
          deliveryMode: 'direct',
          description: 'must-fail-after-finalized-dispute',
        },
      }],
    }]);
    await converge(env, 4);

    const aliceAfterRejectedTraffic = findReplica(env, alice.id)[1].state.accounts.get(hub.id);
    const hubAfterRejectedTraffic = findReplica(env, hub.id)[1].state.accounts.get(alice.id);
    assert(aliceAfterRejectedTraffic?.status === 'disputed', 'Alice finalized account must remain closed', env);
    assert(hubAfterRejectedTraffic?.status === 'disputed', 'Hub finalized account must remain closed', env);
    assert(!aliceAfterRejectedTraffic?.activeDispute, 'Alice finalized dispute must remain cleared', env);
    assert(!hubAfterRejectedTraffic?.activeDispute, 'Hub finalized dispute must remain cleared', env);
    assert(
      Number(aliceAfterRejectedTraffic?.currentHeight || 0) === finalizedHeight,
      'Finalized account must not commit later business traffic',
      env,
    );

    console.log('✅ dispute-lifecycle passed');
    checkAccountConservation(env, 'dispute-lifecycle');
    return env;
  } finally {
    restoreStrict();
  }
}
