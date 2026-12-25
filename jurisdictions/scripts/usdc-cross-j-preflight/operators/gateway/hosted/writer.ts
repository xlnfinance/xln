import assert from 'node:assert/strict';
import { Transaction, type JsonRpcProvider } from 'ethers';
import { safeStringify } from '../../../../../../core/protocol/serialization';
import { broadcast, publicationUrls } from './dispatch';
import { checkBeforeSend, inspectBoundWire, inspectMinedStep, checkCoveredPosition, checkSourcePosition, orderedSlots, type Slot } from './policy';
import {
  checkSettlement, authorizedSlots, checkGrant, checkBinding,
  checkDepositRecovery, checkRenewal, checkSepoliaSlots, recoveryPrefix,
  type Recovery, type DepositRecovery, type CollateralRecovery,
  type Close, type Scope, type Approval, type Grant,
} from './authority';

type Evidence = Awaited<ReturnType<typeof inspectBoundWire>>;
type SignedWire = Omit<Evidence, 'step'> & { step: string };

export function attemptUrl(port: number, wire: Pick<Evidence, 'chainId' | 'nonce' | 'payer'>) {
  const url = new URL('http://127.0.0.1:' + port + '/api/control/evm-attempts');
  url.search = new URLSearchParams({
    chainId: String(wire.chainId),
    nonce: String(wire.nonce),
    payer: wire.payer.toLowerCase(),
  }).toString();
  return url;
}

export async function assertCommitted(scope: Scope, wire: SignedWire) {
  await assertAttempts(scope, wire, [wire.hash]);
}

async function assertAttempts(
  scope: Scope,
  wire: Pick<SignedWire, 'step' | 'chainId' | 'nonce' | 'payer'>,
  hashes: string[],
) {
  const owner = wire.step === 'cover' ? scope.hub : scope.hosted;
  const response = await fetch(attemptUrl(owner.port, wire), {
    headers: { authorization: 'Bearer ' + owner.inspect() },
    redirect: 'error',
    signal: AbortSignal.timeout(4000),
  });
  assert.equal(response.status, 200, 'WAL inspection unavailable');
  assert.deepEqual(
    await response.json(),
    { complete: true, hashes },
    hashes.length ? 'Expected one committed wire for this slot' : 'Expected an unused WAL slot',
  );
}

export async function receipt(provider: JsonRpcProvider, hash: string) {
  const mined = await provider.getTransactionReceipt(hash);
  assert(mined && mined.status === 1 && mined.hash === hash, 'Previous transaction has no successful receipt');
  assert.equal((await provider.getBlock(mined.blockNumber))?.hash, mined.blockHash);
  return {
    hash,
    block: mined.blockNumber,
    blockHash: mined.blockHash,
    gasUsed: String(mined.gasUsed),
    feeWei: String(mined.fee),
  };
}

export async function createHostedWriter(scope: Scope, profile: 'sepolia' | 'anvil-backing') {
  const restricted = profile === 'sepolia';
  const urls = await publicationUrls(scope, profile);
  let initial: Grant['terms'] | undefined;
  let recovery: Recovery | undefined;
  let active: { terms: Grant['terms']; digest: string; expiresAt: number } | undefined;
  let plan: Slot[] = [];
  let failed = false,
    busy = false,
    restarted = false;
  let closed: ReturnType<typeof checkSettlement> | undefined;
  const sent: Evidence[] = [];
  const provider = (id: number) => (id === scope.source.chainId ? scope.source.provider : scope.target.provider);
  const previous = () => Promise.all(sent.map(s => receipt(provider(s.chainId), s.hash)));

  // A grant never survives restart. Adopt only the proven mined prefix.
  // An unmined deposit stays pinned to its WAL hash. After R2C no source
  // transaction can be submitted, even with a still-valid earlier signature.
  async function restoreSource(request: Recovery) {
    assert(restricted && !busy && !failed && !initial && !recovery && !sent.length);
    const snapshot = structuredClone(request);
    const { terms } = snapshot.input;
    checkBinding(scope, terms);
    const slots = orderedSlots(terms, 1n);
    checkSepoliaSlots(slots);
    const { hashes, settlement } = recoveryPrefix(snapshot);
    const rpc = scope.source.provider;
    busy = true;
    try {
      const prefix = await Promise.all(
        hashes.map(async (hash, index) => {
          assert.match(hash, /^0x[0-9a-f]{64}$/);
          const slot = slots[index];
          assert(slot && slot.chainId === (index === 3 ? scope.target.chainId : scope.source.chainId));
          const { step, payer, nonce, chainId } = slot;
          const wire = { step, payer, nonce, chainId, hash };
          await assertCommitted(scope, wire);
          if (step === 'e2r' && snapshot.stage === 'e2r') {
            await checkBeforeSend(rpc, wire, slot);
          } else {
            const leg = provider(chainId);
            const mined = await receipt(leg, hash);
            await inspectMinedStep(terms, slot, hash, mined.blockHash, leg);
          }
          return wire;
        }),
      );
      await checkSourcePosition(terms, rpc, snapshot.stage);
      // A mined deposit consumes nonce 1. A previously signed R2C may still
      // be invisible to RPC, so nonce 2 must also be empty in the Hosted WAL.
      if (snapshot.stage === 'r2c') await assertAttempts(scope, slots[2]!, []);
      // A mined Hub transaction consumes slot four even if Hosted was
      // interrupted before the user certified its Account ACK. Only a
      // fresh withdrawal grant can follow it. Never re-arm the Hub slot.
      if (settlement) {
        await assertAttempts(scope, slots[4]!, []);
        await checkCoveredPosition(terms, scope.target.provider);
        closed = settlement;
        initial = terms;
        plan = slots;
        restarted = true;
      }
      sent.push(...(snapshot.stage === 'e2r' ? prefix.slice(0, 1) : prefix));
      recovery = snapshot;
    } finally {
      busy = false;
    }
  }
  function authorize(approval: Approval, signed: Grant, signature: string) {
    assert(!failed && !busy);
    const grant = structuredClone(signed);
    checkGrant(scope, approval, grant, signature);
    const terms = grant.terms;
    const restored = !initial ? recovery?.input.terms : undefined;
    const close = restored && recovery?.stage === 'cross-j' ? recovery.input.close : undefined;
    const slots = authorizedSlots(terms, approval, restricted ? 1n : 2n, restored, close);
    if (!initial) {
      assert.equal(grant.stage, close ? 'cover' : recovery ? recovery.stage : 'approval');
      if (restricted) checkSepoliaSlots(slots);
      else {
        assert.deepEqual(
          slots.map(s => s.nonce),
          [0, 1, 2, 0, 0],
        );
        assert(slots.every(s => s.maxFeePerGasWei === '10000000000' && s.maxPriorityFeePerGasWei === '2000000000'));
      }
      initial = restored ?? terms;
      plan = slots;
    } else {
      assert(restarted && sent.length === 4 && grant.stage === 'withdrawal');
      assert(!active || active.expiresAt <= Date.now());
      assert(closed);
      checkRenewal(initial, terms, closed);
      assert.deepEqual(slots[4], plan[4]);
    }
    active = { terms, digest: grant.digest, expiresAt: approval.expiresAt };
  }
  // The same EOA can renew only the unspent suffix after expiry. Recheck
  // every mined nonce against its WAL and canonical block before replacing
  // the grant. An unseen committed wire must never receive a second signature.
  async function renew(approval: Approval, signed: Grant, signature: string, payout: boolean) {
    assert(restricted && initial && active && !busy && !failed && !restarted);
    assert(active.expiresAt <= Date.now() && active.terms.expiresAt <= Date.now());
    const grant = structuredClone(signed);
    const decision = structuredClone(approval);
    const stage = grant.stage;
    checkGrant(scope, decision, grant, signature);
    assert.deepEqual(decision.slots, plan.slice(sent.length));
    if (payout) {
      assert(scope.continuous && closed && (sent.length === 3 || sent.length === 4));
      assert.equal(stage, sent.length === 4 ? 'withdrawal' : 'cover');
      if (stage === 'withdrawal') checkRenewal(initial, grant.terms, closed);
      else checkDepositRecovery({ ...initial, ...closed }, grant.terms);
      assert.deepEqual(orderedSlots(grant.terms, 1n).slice(sent.length), decision.slots);
    } else {
      assert(!closed && (stage === 'e2r' || stage === 'r2c' || stage === 'cross-j'));
      assert.equal(stage, ['approval', 'e2r', 'r2c', 'cross-j'][sent.length]);
      checkDepositRecovery(initial, grant.terms);
      authorizedSlots(grant.terms, decision, 1n);
    }
    busy = true;
    try {
      const mined = await previous();
      for (const [i, wire] of sent.entries()) {
        await assertCommitted(scope, wire);
        await inspectMinedStep(initial, plan[i]!, wire.hash, mined[i]!.blockHash, provider(wire.chainId));
      }
      for (const slot of decision.slots) await assertAttempts(scope, slot, []);
      await checkSourcePosition(initial, scope.source.provider, stage === 'e2r' || stage === 'r2c' ? stage : 'cross-j');
      if (stage === 'withdrawal') await checkCoveredPosition(initial, scope.target.provider);
      checkGrant(scope, decision, grant, signature);
      active = { terms: grant.terms, digest: grant.digest, expiresAt: decision.expiresAt };
    } finally {
      busy = false;
    }
  }
  function matchedCloses(close: Close) {
    assert(sent.length === 3 && !closed && !failed && !busy);
    assert(initial);
    const settlement = checkSettlement(initial, close);
    if (recovery?.stage === 'cross-j' && recovery.input.close)
      assert.deepEqual(settlement, checkSettlement(initial, recovery.input.close));
    closed = settlement;
  }
  async function submit(chainId: number, raw: string) {
    assert(!busy && !failed, 'Concurrent or halted publication');
    const grant = active,
      slot = plan[sent.length];
    const url = urls.get(chainId);
    assert(grant && slot && url && slot.chainId === chainId && grant.expiresAt > Date.now(), 'No active slot');
    if (slot.step === 'cover') assert(closed, 'Expected both certified Account closes');
    if (slot.step === 'withdrawal') {
      assert(closed && (restarted || scope.continuous), 'Withdrawal requires certified closes and authority');
    }
    busy = true;
    try {
      const rpc = provider(chainId);
      if (slot.step === 'withdrawal' && scope.continuous) {
        assert(initial);
        await checkCoveredPosition(initial, rpc);
      }
      const wire = await inspectBoundWire(grant.terms, slot, raw, rpc);
      if (recovery && slot.step === 'e2r') assert.equal(wire.hash, recovery.input.depositHash);
      await previous();
      await assertCommitted(scope, wire);
      await checkBeforeSend(rpc, wire, slot);
      const tx = Transaction.from(raw);
      const at = Date.now();
      assert(grant === active && at < grant.expiresAt, 'Grant expired before publication');
      console.log(
        'BEFORE_PUBLICATION',
        safeStringify({
          ...wire,
          digest: grant.digest,
          at,
          walChecked: true,
          hubWalChecked: slot.step === 'cover',
          amountAtomic: slot.amountAtomic,
          entityNonce: 'entityNonce' in slot.call ? slot.call.entityNonce : null,
          gasLimit: tx.gasLimit,
          maxFeePerGas: tx.maxFeePerGas,
          maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
          previousReceipts: sent.length,
        }),
      );
      assert(Date.now() < grant.expiresAt, 'Grant expired before dispatch');
      const hash = await broadcast(url, raw, wire.hash);
      sent.push(wire);
      return hash;
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      busy = false;
    }
  }

  return {
    restoreDeposit: (input: DepositRecovery) => restoreSource({ stage: 'e2r', input }),
    restoreReserve: (input: DepositRecovery) => restoreSource({ stage: 'r2c', input }),
    restoreCollateral: (input: CollateralRecovery) => restoreSource({ stage: 'cross-j', input }),
    authorize,
    renewSource: (a: Approval, g: Grant, signature: string) => renew(a, g, signature, false),
    renewPayout: (a: Approval, g: Grant, signature: string) => renew(a, g, signature, true),
    matchedCloses,
    submit,
    digest() {
      assert(active && !failed && sent.length < 5 && Date.now() < active.expiresAt, 'No active journey');
      return active.digest;
    },
    interrupt() {
      assert(sent.length === 4 && !busy && !restarted && !failed);
      active = undefined;
      restarted = true;
    },
    async complete() {
      assert(!failed && !busy && sent.length === 5 && closed && (restarted || scope.continuous));
      assert.deepEqual(
        sent.map(s => s.step),
        plan.map(s => s.step),
      );
      const receipts = await previous();
      assert.equal(new Set(receipts.map(r => r.hash)).size, 5);
      return { receipts, sent: sent.map(s => ({ ...s })) };
    },
  };
}
