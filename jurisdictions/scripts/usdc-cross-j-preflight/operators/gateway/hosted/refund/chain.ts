import assert from 'node:assert/strict';
import { getAddress, ZeroHash, keccak256, type JsonRpcProvider } from 'ethers';
import { Depository__factory, ERC20Mock__factory, EntityProvider__factory } from '../../../../../../typechain-types';
import { decodeInt512, decodeUint768 } from '../../../../../../../core/protocol/crypto/abi-money';
import { disputeArgumentCommitment, encodeDisputeHash } from '../../../../../../../core/protocol/dispute/commitment';
import { hostedDepositAmount } from '../../../../../../../core/runtime/j-submit/evm/hosted-wallet-batch';
import type { Scope } from '../authority';
import { receipt } from '../writer';
import { inspectReceipt, type Confirmation } from './receipts';
import type { RefundInput, RefundPlan, Side } from './plan';

type Point = { blockTag: number };
type Book = ReturnType<typeof Depository__factory.connect>;
type Board = ReturnType<typeof EntityProvider__factory.connect>;

async function checkParticipant(d: Book, ep: Board, id: string, tokens: number[], at: Point) {
  const [board, epoch, active, debts] = await Promise.all([
    ep.entities(id, at),
    ep.boardEpochs(id, at),
    d.activeDebts(id, at),
    Promise.all(tokens.map(token => d.debtOutstanding(id, token, at))),
  ]);
  assert(
    board.currentBoardHash === ZeroHash && board.proposedBoardHash === ZeroHash && epoch === 0n,
    'REFUND_BOARD_CHANGED',
  );
  assert(active === 0n && debts.every(x => decodeUint768(x) === 0n), 'REFUND_DEBT_CHANGED');
}

async function checkDeployment(scope: Scope, plan: RefundPlan, side: Side, rpc: JsonRpcProvider, at: Point) {
  const d = Depository__factory.connect(scope[side].depository, rpc);
  const [ep, transformer, token] = await Promise.all([d.entityProvider(at), d.deltaTransformer(at), d._tokens(1, at)]);
  assert.equal(getAddress(ep), getAddress(scope[side].verifier));
  assert.equal(getAddress(transformer), plan[side].transformer);
  assert.equal(getAddress(token.contractAddress), getAddress(scope[side].token));
  await Promise.all(
    plan.code[side].map(async x => assert.equal(keccak256(await rpc.getCode(x.address, at.blockTag)), x.hash)),
  );
  const verifier = EntityProvider__factory.connect(ep, rpc),
    proof = plan[side];
  const [peer, valid] = await verifier.verifyHankoSignature(proof.signature, proof.peerDigest, at);
  assert(valid && peer === scope[side].hub, 'REFUND_HUB_PROOF_INVALID');
  await Promise.all([peer, scope[side].entity].map(id => checkParticipant(d, verifier, id, proof.tokens, at)));
  return d;
}

async function checkDispute(
  d: Book,
  proof: RefundPlan['source'],
  at: Point,
  done: number,
  tip: bigint,
  due: boolean,
  start: bigint | undefined,
) {
  const a = await d._accounts(proof.key, at);
  assert(
    a.disputeCounterNonce === 0n && a.disputeCounterProofbodyHash === ZeroHash && !a.disputeCounterProposerIsLeft,
    'REFUND_COUNTER',
  );
  assert.equal(a.nonce, done === 0 ? 0n : done === 1 ? 4n : 5n, 'REFUND_ACCOUNT_NONCE');
  if (done !== 1) {
    assert(a.disputeHash === ZeroHash && a.disputeTimeout === 0n && a.disputeStartTimestamp === 0n);
    return;
  }
  assert(
    start !== undefined &&
      a.disputeStartTimestamp === start &&
      a.disputeStartedByLeft &&
      !a.disputeInitialProposerIsLeft,
  );
  assert.equal(a.disputeInitialProofbodyHash, proof.bodyHash);
  assert.equal(a.starterCounterProofCommitment, ZeroHash);
  assert(a.leftResponseSeconds === 86400n && a.rightResponseSeconds === 3600n);
  assert(a.disputeStartTimestamp > proof.deadline && a.disputeStartTimestamp + 90000n === a.disputeTimeout);
  const commitment = disputeArgumentCommitment('0x', true, start);
  assert(a.starterInitialArgumentsCommitment === commitment && a.starterCounterArgumentsCommitment === commitment);
  assert.equal(
    a.disputeHash,
    encodeDisputeHash(
      4,
      true,
      false,
      a.disputeTimeout,
      86400n,
      3600n,
      proof.bodyHash,
      start,
      commitment,
      commitment,
      ZeroHash,
      0n,
      ZeroHash,
      false,
    ),
    'REFUND_DISPUTE_HASH',
  );
  if (due) assert(tip > a.disputeTimeout && tip > proof.deadline, 'REFUND_TIMEOUT_PENDING');
}

async function checkFunds(
  scope: Scope,
  side: Side,
  rpc: JsonRpcProvider,
  d: Book,
  proof: RefundPlan['source'],
  at: Point,
  done: number,
) {
  const source = side === 'source',
    leg = scope[side],
    token = ERC20Mock__factory.connect(leg.token, rpc);
  const [balance, reserve, allowance, positions] = await Promise.all([
    token.balanceOf(scope.owner, at),
    d._reserves(leg.entity, 1, at),
    token.allowance(scope.owner, leg.depository, at),
    Promise.all(proof.tokens.map(id => d._collaterals(proof.key, id, at))),
  ]);
  assert.equal(balance, source && done === 3 ? hostedDepositAmount : 0n, 'REFUND_BALANCE');
  assert.equal(reserve, source && done === 2 ? hostedDepositAmount : 0n, 'REFUND_RESERVE');
  assert.equal(allowance, 0n);
  for (const [i, p] of positions.entries()) {
    const expected = source && done < 2 && proof.tokens[i] === 1 ? hostedDepositAmount : 0n;
    assert.equal(p.collateral, expected, 'REFUND_COLLATERAL');
    assert.equal(decodeInt512(p.ondelta), expected, 'REFUND_ONDELTA');
  }
}

async function checkSourceReceipts(scope: Scope, plan: RefundPlan, rpc: JsonRpcProvider) {
  const { approvalHash, depositHash, collateralHash } = plan.prefix;
  await Promise.all(
    [approvalHash, depositHash, collateralHash].map(async (hash, i) => {
      const [tx, mined] = await Promise.all([rpc.getTransaction(hash), receipt(rpc, hash)]);
      assert(tx && tx.blockHash === mined.blockHash && tx.hash === hash && tx.nonce === i && tx.type === 2);
      assert(
        tx.from === getAddress(scope.owner) &&
          tx.to === getAddress(i === 0 ? scope.source.token : scope.source.depository),
      );
    }),
  );
}

async function checkLeg(
  scope: Scope,
  plan: RefundPlan,
  side: Side,
  rpc: JsonRpcProvider,
  prior: readonly Confirmation[],
) {
  const leg = scope[side],
    proof = plan[side],
    source = side === 'source';
  const done = plan.slots.slice(0, prior.length).filter(x => x.side === side).length;
  const [chain, block, latest, pending] = await Promise.all([
    rpc.send('eth_chainId', []),
    rpc.getBlock('latest'),
    rpc.getTransactionCount(scope.owner, 'latest'),
    rpc.getTransactionCount(scope.owner, 'pending'),
  ]);
  assert(
    Number(chain) === leg.chainId && block?.hash && BigInt(block.timestamp) > proof.deadline,
    'REFUND_STACK_OR_DEADLINE',
  );
  assert(latest === pending && latest === (source ? 3 : 0) + done, 'REFUND_NONCE_CHANGED');
  const at = { blockTag: block.number };
  const d = await checkDeployment(scope, plan, side, rpc, at);
  const [fill, revealedAt] = await d.getHashLadderReveal(
    source ? leg.hub : leg.entity,
    source ? leg.entity : leg.hub,
    proof.ladderHash,
    !source,
    at,
  );
  assert(fill === 0n && revealedAt === 0n, 'REFUND_REVEAL_CHANGED');
  assert.equal(await d.entityNonces(leg.entity, at), BigInt((source ? 2 : 0) + done));
  const next = plan.slots[prior.length];
  const times = await Promise.all(
    prior.flatMap((c, i) =>
      plan.slots[i]!.side === side ? [inspectReceipt(scope, plan, rpc, plan.slots[i]!, c)] : [],
    ),
  );
  await Promise.all([
    checkDispute(
      d,
      proof,
      at,
      done,
      BigInt(block.timestamp),
      next?.side === side && next.step === 'refundFinalize',
      times.find(t => t !== null),
    ),
    checkFunds(scope, side, rpc, d, proof, at, done),
    ...(source ? [checkSourceReceipts(scope, plan, rpc)] : []),
  ]);
  assert.equal((await rpc.getBlock(block.number))?.hash, block.hash, 'REFUND_REORG');
  return block;
}

export async function checkRefundState(
  scope: Scope,
  plan: RefundPlan,
  independent: Extract<RefundInput, { profile: 'sepolia' }>['independent'] | undefined,
  prior: readonly Confirmation[],
) {
  for (const side of ['source', 'target'] as const) {
    const main = scope[side].provider,
      other = independent?.[side];
    if (independent) {
      assert(other && new URL(other._getConnection().url).protocol === 'https:');
      assert.notEqual(new URL(main._getConnection().url).hostname, new URL(other._getConnection().url).hostname);
    }
    const [left, right] = await Promise.all(
      [main, ...(other ? [other] : [])].map(rpc => checkLeg(scope, plan, side, rpc, prior)),
    );
    if (other) {
      assert(left && right);
      // Check both latest states, then require a common branch at the lower
      // observed height. Identical balances alone cannot establish agreement.
      const lower = left.number <= right.number ? left : right;
      const [a, b] = await Promise.all([main.getBlock(lower.number), other.getBlock(lower.number)]);
      assert(a?.hash === lower.hash && b?.hash === lower.hash, 'REFUND_PROVIDER_FORK');
    }
  }
}
