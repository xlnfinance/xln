import assert from 'node:assert/strict';
import { Transaction, type JsonRpcProvider } from 'ethers';
import { Depository__factory } from '../../../../../typechain-types';
import { safeStringify } from '../../../../../../core/protocol/serialization';
import { inspectBoundWire, inspectMinedSource, checkSourcePosition, orderedSlots, type Slot } from './policy';
import {
  checkSettlement,
  type Close,
  authorizedSlots,
  checkGrant,
  checkBinding,
  checkDepositRecovery,
  checkRenewal,
  checkSepoliaSlots,
  type Scope,
  type Approval,
  type Grant,
} from './authority';

type Evidence = Awaited<ReturnType<typeof inspectBoundWire>>;
type SignedWire = Omit<Evidence, 'step'> & { step: string };
type DepositRecovery = { terms: Grant['terms']; approvalHash: string; depositHash: string };

type CollateralRecovery = DepositRecovery & { collateralHash: string };
type Recovery = { stage: 'e2r' | 'r2c'; input: DepositRecovery } | { stage: 'cross-j'; input: CollateralRecovery };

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

export async function checkBeforeSend(
  provider: JsonRpcProvider,
  wire: SignedWire,
  slot: { maximumWei: string; call: Slot['call'] | { to: string; entityId: string; entityNonce: string } },
) {
  const [known, latest, pending, native] = await Promise.all([
    provider.getTransaction(wire.hash),
    provider.getTransactionCount(wire.payer, 'latest'),
    provider.getTransactionCount(wire.payer, 'pending'),
    provider.getBalance(wire.payer),
  ]);
  assert.equal(known, null);
  assert.equal(latest, wire.nonce);
  assert.equal(pending, wire.nonce);
  assert(native >= BigInt(slot.maximumWei));
  if ('entityId' in slot.call && slot.call.entityId) {
    const contract = Depository__factory.connect(slot.call.to, provider);
    assert.equal(String((await contract.entityNonces(slot.call.entityId)) + 1n), slot.call.entityNonce);
  }
}

// Send once, with no redirects, retries or signer. A lost reply leaves the
// reserved nonce blocked until its WAL entry and canonical receipt are reconciled.
export async function broadcast(url: string, raw: string, hash: string) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
    body: safeStringify({ jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: [raw] }),
  });
  assert.equal(response.status, 200, 'Publication outcome unknown');
  const reply = await response.json();
  assert(
    reply?.jsonrpc === '2.0' && reply.id === 1 && reply.result === hash && !('error' in reply),
    'Publication hash not confirmed',
  );
  return hash;
}

export async function publicationUrls(scope: Scope, profile: 'sepolia' | 'anvil-backing') {
  const restricted = profile === 'sepolia';
  const urls = new Map<number, string>();
  for (const leg of [scope.source, scope.target]) {
    const url = new URL(leg.provider._getConnection().url);
    assert(!url.username && !url.password && !url.hash);
    if (url.protocol === 'http:' || !restricted) {
      assert.equal(url.hostname, '127.0.0.1');
      assert.match(await leg.provider.send('web3_clientVersion', []), /anvil/i);
    } else assert.equal(url.protocol, 'https:');
    assert.equal(Number(await leg.provider.send('eth_chainId', [])), leg.chainId);
    urls.set(leg.chainId, url.href);
  }
  assert.equal(urls.size, 2);
  return urls;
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
    const { terms, approvalHash, depositHash } = snapshot.input;
    checkBinding(scope, terms);
    const slots = orderedSlots(terms, 1n);
    checkSepoliaSlots(slots);
    const hashes = [approvalHash, depositHash];
    if (snapshot.stage === 'cross-j') hashes.push(snapshot.input.collateralHash);
    assert.equal(new Set(hashes).size, hashes.length);
    const rpc = scope.source.provider;
    busy = true;
    try {
      const prefix = await Promise.all(
        hashes.map(async (hash, index) => {
          assert.match(hash, /^0x[0-9a-f]{64}$/);
          const slot = slots[index];
          assert(slot && slot.chainId === scope.source.chainId);
          const { step, payer, nonce, chainId } = slot;
          const wire = { step, payer, nonce, chainId, hash };
          await assertCommitted(scope, wire);
          if (step === 'e2r' && snapshot.stage === 'e2r') {
            await checkBeforeSend(rpc, wire, slot);
          } else {
            const mined = await receipt(rpc, hash);
            await inspectMinedSource(terms, slot, hash, mined.blockHash, rpc);
          }
          return wire;
        }),
      );
      await checkSourcePosition(terms, rpc, snapshot.stage);
      // A mined deposit consumes nonce 1. A previously signed R2C may still
      // be invisible to RPC, so nonce 2 must also be empty in the Hosted WAL.
      if (snapshot.stage === 'r2c') await assertAttempts(scope, slots[2]!, []);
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
    const slots = authorizedSlots(terms, approval, restricted ? 1n : 2n);
    if (!initial) {
      assert.equal(grant.stage, recovery ? recovery.stage : 'approval');
      if (recovery) checkDepositRecovery(recovery.input.terms, terms);
      else if (restricted) checkSepoliaSlots(slots);
      else {
        assert.deepEqual(
          slots.map(s => s.nonce),
          [0, 1, 2, 0, 0],
        );
        assert(slots.every(s => s.maxFeePerGasWei === '10000000000' && s.maxPriorityFeePerGasWei === '2000000000'));
      }
      initial = terms;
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

  function matchedCloses(close: Close) {
    assert(sent.length === 3 && !closed && !failed && !busy);
    assert(initial);
    closed = checkSettlement(initial, close);
  }

  async function submit(chainId: number, raw: string) {
    assert(!busy && !failed, 'Concurrent or halted publication');
    const grant = active,
      slot = plan[sent.length];
    const url = urls.get(chainId);
    assert(grant && slot && url && slot.chainId === chainId && grant.expiresAt > Date.now(), 'No active slot');
    if (slot.step === 'cover') assert(closed, 'Expected both certified Account closes');
    if (slot.step === 'withdrawal') assert(restarted, 'Withdrawal needs a renewed grant');
    busy = true;
    try {
      const rpc = provider(chainId);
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
      assert(!failed && !busy && sent.length === 5 && closed && restarted);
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
