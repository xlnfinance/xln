import { expect } from 'chai';
import hre from 'hardhat';
import vectors from '../../../../core/__tests__/rscore/starter-arguments-vectors.json' with { type: 'json' };
import { encodeInt512, decodeUint768 } from '../../../../core/protocol/crypto/abi-money.ts';
import { encodeClauseEvaluatorArgs, wrapTransformerArgs, type SwapFillArg } from '../../../../core/protocol/dispute/arguments.ts';
import { counterProofCommitment } from '../../../../core/protocol/dispute/dispute-hash.ts';
import { BATCH_ABI, PROOF_BODY_ABI } from '../../../../core/protocol/dispute/proof-body.ts';
import { hashDisputeProofHankoPayload } from '../../../../core/hanko/onchain-domain.ts';
import { buildSingleSignerHanko, emptyBatch, listReserveTokensThrough } from '../../helpers/hanko.ts';
import { WATCH_SEED, deployStand, pairFor, submit, type Actor, type Stand } from '../../helpers/entitlement-chain.ts';

const { ethers, networkHelpers } = await hre.network.getOrCreate('hardhat');
const abi = ethers.AbiCoder.defaultAbiCoder();

type Proof = Readonly<{ body: string; nonce: number; proposerIsLeft: boolean }>;
type Closer = 'the maker at once' | 'the maker after registration' | 'the starter after registration' | 'the starter at the timeout';

const USDC = 1n;
const WETH = 2n;
const usdc = (whole: bigint): bigint => whole * 10n ** 6n;
const weth = (whole: bigint): bigint => whole * 10n ** 18n;
const NO_FILL: SwapFillArg = { give: 0n, want: 0n };
// The maker already owes 10 WETH for 30,000 USDC and offers 20 WETH for 60,000 USDC more.
const FILL: SwapFillArg = { give: weth(8n), want: usdc(24_000n) };
const COUNTER_FILL: SwapFillArg = { give: weth(10n), want: usdc(30_000n) };
const BETTER: SwapFillArg = { give: weth(20n), want: usdc(60_000n) };
const WORSE: SwapFillArg = { give: weth(1n), want: usdc(3_000n) };
const encodeFills = (fills: readonly SwapFillArg[]): string => wrapTransformerArgs([encodeClauseEvaluatorArgs(fills)]);

/** The maker sells WETH in every order. LEFT owns a positive delta, so the signs follow the maker's side. */
const makeBody = (stand: Stand, makerIsLeft: boolean, orders: number, makerUsdc: bigint) => {
  const sign = makerIsLeft ? 1n : -1n;
  const total = BigInt(orders);
  const allowance = (deltaIndex: bigint, left: boolean, amount: bigint) =>
    ({ deltaIndex, leftAllowance: left ? amount : 0n, rightAllowance: left ? 0n : amount });
  return {
    watchSeed: WATCH_SEED,
    leftResponseSeconds: 50,
    rightResponseSeconds: 50,
    offdeltas: [encodeInt512(sign * makerUsdc), encodeInt512(-sign * weth(10n))],
    tokenIds: [USDC, WETH],
    transformers: [{
      transformerAddress: stand.clauseEvaluatorAddress,
      encodedBatch: abi.encode([ethers.ParamType.from(BATCH_ABI)], [{
        payment: [],
        swap: Array.from({ length: orders }, () => ({
          flags: makerIsLeft ? 1 : 0, addDeltaIndex: 1n, addAmount: weth(20n), subDeltaIndex: 0n, subAmount: usdc(60_000n),
        })),
        pull: [],
        loans: [],
      }]),
      allowances: [allowance(0n, makerIsLeft, total * usdc(60_000n)), allowance(1n, !makerIsLeft, total * weth(20n))],
    }],
  };
};
const hashBody = (body: ReturnType<typeof makeBody>): string =>
  ethers.keccak256(abi.encode([ethers.ParamType.from(PROOF_BODY_ABI)], [body]));

const isStartedProof = (proof: Proof): boolean =>
  proof.nonce === vectors.started.nonce && proof.proposerIsLeft === vectors.started.proposerIsLeft;

type Setup = Readonly<{
  group: number; starterIsLeft: boolean; closer: Closer; final: Proof; bound: Proof | null;
  fills: readonly SwapFillArg[]; takes: string;
}>;

const signedBy = (stand: Stand, accountKey: string, signer: Actor, proof: Proof, bodyHash: string): string =>
  buildSingleSignerHanko(signer.entityId, hashDisputeProofHankoPayload(
    stand.domain, accountKey, BigInt(proof.nonce), proof.proposerIsLeft, bodyHash, WATCH_SEED,
  ), signer.privateKey);

/** Starts, refuses every wrong argument set, closes with the right one and returns the two debts. */
const settle = async (stand: Stand, setup: Setup) => {
  const { left, right, accountKey } = pairFor(stand, setup.group);
  const [starter, maker] = setup.starterIsLeft ? [left, right] : [right, left];
  const bodies = {
    initial: makeBody(stand, !setup.starterIsLeft, setup.fills.length, usdc(30_000n)),
    // One more USDC was paid in the newer state.
    newer: makeBody(stand, !setup.starterIsLeft, setup.fills.length, usdc(30_001n)),
  };
  const bodyOf = (proof: Proof) => bodies[proof.body as keyof typeof bodies];
  const started: Proof = vectors.started;
  const initialHash = hashBody(bodies.initial);
  const filled = setup.fills.some(fill => fill.give > 0n);
  const initialArguments = filled ? encodeFills(setup.fills) : '0x';
  const counterArguments = setup.bound ? encodeFills(setup.fills.map(() => COUNTER_FILL)) : '0x';
  await submit(stand, starter, emptyBatch({ disputeStarts: [{
    counterentity: maker.entityId, nonce: BigInt(started.nonce), proposerIsLeft: started.proposerIsLeft,
    proofbodyHash: initialHash, initialProofbody: bodies.initial, watchSeed: WATCH_SEED,
    sig: signedBy(stand, accountKey, maker, started, initialHash),
    starterInitialArguments: initialArguments,
    starterCounterArguments: counterArguments,
    starterCounterProofCommitment: setup.bound
      ? counterProofCommitment(setup.bound.nonce, setup.bound.proposerIsLeft, hashBody(bodyOf(setup.bound)))
      : ethers.ZeroHash,
  }] }));
  const finalBody = bodyOf(setup.final);
  const starterSignature = signedBy(stand, accountKey, starter, setup.final, hashBody(finalBody));
  const registered = setup.closer.endsWith('after registration');
  if (registered) {
    await submit(stand, maker, emptyBatch({ counterDisputes: [{
      counterentity: starter.entityId, initialNonce: BigInt(started.nonce), initialProofbodyHash: initialHash,
      counterNonce: BigInt(setup.final.nonce), proposerIsLeft: setup.final.proposerIsLeft,
      counterProofbody: finalBody, sig: starterSignature,
    }] }));
  }
  const timeout = Number((await stand.target._accounts(accountKey)).disputeTimeout);
  if (setup.closer !== 'the maker at once') await networkHelpers.time.increaseTo(timeout + 60);
  const closer = setup.closer.startsWith('the maker') ? maker : starter;
  const close = (starterArguments: string, cooperative = false) => submit(stand, closer, emptyBatch({ disputeFinalizations: [{
    counterentity: closer === maker ? starter.entityId : maker.entityId,
    initialNonce: BigInt(started.nonce), finalNonce: BigInt(setup.final.nonce), proposerIsLeft: setup.final.proposerIsLeft,
    initialProofbodyHash: initialHash, finalProofbody: finalBody, starterArguments, otherArguments: '0x',
    sig: setup.closer === 'the maker at once' && !isStartedProof(setup.final) ? starterSignature : '0x',
    startedByLeft: setup.starterIsLeft, cooperative,
  }] }));
  const taken = setup.takes === 'initial' ? initialArguments : setup.takes === 'counter' ? counterArguments : '0x';
  const candidates = ['0x', initialArguments, counterArguments, encodeFills(setup.fills.map(() => BETTER)), encodeFills(setup.fills.map(() => WORSE))];
  for (const wrong of new Set(candidates.filter(value => value !== taken))) {
    const nonce = closer.nonce;
    await expect(close(wrong), `${setup.closer} brings ${wrong.slice(-64)}`).to.be.revertedWithCustomError(stand.target, 'E9');
    closer.nonce = nonce;
  }
  const nonce = closer.nonce;
  await expect(close(taken, true), 'a cooperative flag closes nothing').to.be.revertedWithCustomError(stand.target, 'E2');
  closer.nonce = nonce;
  await close(taken);
  const debt = async (debtor: Actor, tokenId: bigint) => decodeUint768(await stand.target.debtOutstanding(debtor.entityId, tokenId));
  return { usdc: await debt(starter, USDC), weth: await debt(maker, WETH) };
};

describe('arguments of the dispute starter', function () {
  this.timeout(180_000);
  let stand: Stand;
  let group = 0;
  before(async () => {
    stand = await deployStand(0x57a7n, false);
    await listReserveTokensThrough(stand.target, 2);
  });

  const closersOf = (final: Proof): readonly Closer[] => isStartedProof(final)
    ? ['the maker at once', 'the starter at the timeout']
    : ['the maker at once', 'the maker after registration', 'the starter after registration'];

  for (const starterIsLeft of [true, false]) {
    for (const row of vectors.cases) {
      for (const closer of closersOf(row.final)) {
        it(`${starterIsLeft ? 'LEFT' : 'RIGHT'} started, ${closer}: ${row.name} takes ${row.takes}`, async () => {
          const paid = row.final.body === 'newer' ? usdc(1n) : 0n;
          const expected = { initial: FILL, counter: COUNTER_FILL, none: NO_FILL }[row.takes]!;
          expect(await settle(stand, { group: group++, starterIsLeft, closer, final: row.final, bound: row.bound, fills: [FILL], takes: row.takes }))
            .to.deep.equal({ usdc: usdc(30_000n) + paid + expected.want, weth: weth(10n) + expected.give });
        });
      }
    }
    for (const [name, fills, expected] of [
      ['no fill', [NO_FILL], { usdc: usdc(30_000n), weth: weth(10n) }],
      ['two orders with the second filled', [NO_FILL, FILL], { usdc: usdc(54_000n), weth: weth(18n) }],
    ] as const) {
      it(`${starterIsLeft ? 'LEFT' : 'RIGHT'} started: the same body settles ${name}`, async () => {
        const final = { body: 'initial', nonce: 8, proposerIsLeft: true };
        for (const closer of closersOf(final)) {
          expect(await settle(stand, { group: group++, starterIsLeft, closer, final, bound: null, fills, takes: 'initial' })).to.deep.equal(expected);
        }
      });
    }
  }
});
