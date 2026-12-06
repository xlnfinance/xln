/**
 * Hanko accept/reject parity: production TS verifiers vs compiled contracts.
 *
 * Part 1 (START_HANKO_CASES): the counterparty dispute witness. TS judge is
 * `validateCounterpartyDisputeHanko` (core/account/consensus/dispute/hanko.ts)
 * wired to `verifyHankoForHash` (core/hanko/signing.ts), the gate an Account
 * applies before it retains a peer witness. Chain judge is processBatch
 * (disputeStart) -> Court._disputeStart -> EntityRegistry.verifyHankoSignature.
 * The counterentity is a lazy 2-of-3 quorum entity; every case uses a fresh
 * single-signer starter, so each attempt targets an untouched account.
 *
 * Part 2 (RAW_HANKO_CASES): envelope level. TS judge is `verifyCanonicalHanko`
 * (core/hanko/claims.ts); chain judge is EntityRegistry.verifyHankoSignature,
 * read the way Court.sol consumes it: accept iff success && entityId ==
 * expected; a revert is a reject.
 *
 * Expected verdicts are never written here: both sides are executed and their
 * accept/reject bits must agree. Reason codes are logged as `[t4-hanko]`.
 */
import hre from 'hardhat';
import { expect } from 'chai';
import { validateCounterpartyDisputeHanko } from '../../../../core/account/consensus/dispute/hanko.ts';
import type { AccountInputSecurityContext } from '../../../../core/account/consensus/dispute/deadline-policy.ts';
import { verifyHankoForHash } from '../../../../core/hanko/signing.ts';
import { verifyCanonicalHanko, resolveHankoBoardDelays } from '../../../../core/hanko/claims.ts';
import { decodeHankoEnvelope, encodeHankoEnvelope, encodeSignedHanko } from '../../../../core/hanko/codec.ts';
import { buildAccountProofBody, createDisputeProofHashWithNonce } from '../../../../core/protocol/dispute/proof-builder.ts';
import type { AccountInput } from '../../../../core/types/account.ts';
import type { HankoHex, HankoString } from '../../../../core/types/hanko.ts';
import {
  RAW_HANKO_CASES,
  START_HANKO_CASES,
  type RawHankoCase,
  type StartHankoCase,
} from '../../../../core/__tests__/security/dispute/parity/parity-vectors.ts';
import {
  batchWith,
  deployParityStand,
  fundAccount,
  orderPair,
  parityAccount,
  quorumActor,
  signFullSingleSigner,
  signQuorum,
  singleSignerActor,
  submitBatch,
  verdictName,
  zeroDelta,
  type Actor,
  type QuorumClaim,
  type Stand,
} from './parity-stand.ts';

const { ethers } = await hre.network.getOrCreate('hardhat');
const abi = ethers.AbiCoder.defaultAbiCoder();
const TOKEN_ID = 1;
const RESPONSE = { left: 40, right: 60 } as const;
const NO_ARGUMENTS = abi.encode(['bytes[]'], [[]]);
const SECP256K1_N = BigInt('0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141');

type QuorumActor = Actor & { claim: QuorumClaim };
type Judged = Readonly<{ accepted: boolean; reason: string }>;

const securityContext: AccountInputSecurityContext = {
  entityTimestamp: 0,
  finalizedJHeight: 0,
  owningEntityIsHub: false,
  verifyHanko: (hanko, hash, expectedEntityId, authority) =>
    verifyHankoForHash(hanko, hash, expectedEntityId, undefined, authority),
};

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const outsiderKey = (label: string): string => ethers.keccak256(ethers.toUtf8Bytes(`xln:t4-parity:outsider:${label}`));

/** Same quorum entity id and claim, but member `slot` signs with an outsider key. */
const forgeMember = (actor: QuorumActor, slot: number, label: string): QuorumActor => ({
  ...actor,
  privateKeys: actor.privateKeys.map((key, index) => (index === slot ? outsiderKey(label) : key)),
});

// ---------------------------------------------------------------------------
// Part 1: dispute-start witness
// ---------------------------------------------------------------------------

type StartAttempt = Readonly<{
  /** Hanko the counterparty hands over. */
  hanko: HankoString;
  /** Digest that Hanko actually signs (the peer-declared `hash`). */
  signedDigest: string;
  /** Fields the starter submits on chain and TS rebuilds the message from. */
  proofBodyHash: string;
  proposerIsLeft: boolean;
}>;

const buildStartAttempt = (
  kase: StartHankoCase,
  stand: Stand,
  counter: QuorumActor,
  starter: Actor,
  account: ReturnType<typeof parityAccount>,
  proofBodyHash: string,
  proposerIsLeft: boolean,
): StartAttempt => {
  const digestFor = (
    overrides: Partial<{ domain: Stand['domain']; body: string; proposerIsLeft: boolean }> = {},
  ): string => createDisputeProofHashWithNonce(
    account.state,
    overrides.body ?? proofBodyHash,
    overrides.domain ?? stand.domain,
    1,
    overrides.proposerIsLeft ?? proposerIsLeft,
  );
  const honest = { proofBodyHash, proposerIsLeft };
  const quorum = (digest: string, signers: readonly number[], actor: QuorumActor = counter): StartAttempt =>
    ({ hanko: signQuorum(actor, digest, signers), signedDigest: digest, ...honest });
  switch (kase) {
    case 'valid-quorum-2-of-3':
      return quorum(digestFor(), [0, 1]);
    case 'insufficient-quorum-1-of-2-of-3':
      return quorum(digestFor(), [0]);
    case 'forged-signer':
      return quorum(digestFor(), [0, 1], forgeMember(counter, 1, `start:${starter.entityId}`));
    case 'wrong-entity-starter-self-signed': {
      const digest = digestFor();
      return { hanko: signFullSingleSigner(starter, digest), signedDigest: digest, ...honest };
    }
    case 'wrong-chain-domain':
      return quorum(digestFor({ domain: { ...stand.domain, chainId: stand.domain.chainId + 1n } }), [0, 1]);
    case 'wrong-depository-domain':
      return quorum(digestFor({ domain: { ...stand.domain, depositoryAddress: stand.clauseEvaluator } }), [0, 1]);
    case 'wrong-proposer-side':
      return quorum(digestFor({ proposerIsLeft: !proposerIsLeft }), [0, 1]);
    case 'wrong-proof-body':
      return quorum(digestFor({ body: ethers.keccak256(ethers.toUtf8Bytes('xln:t4-parity:other-body')) }), [0, 1]);
  }
};

const judgeStartInTs = async (
  account: ReturnType<typeof parityAccount>,
  counter: Actor,
  starter: Actor,
  attempt: StartAttempt,
): Promise<Judged> => {
  const input = { kind: 'dispute_hanko', fromEntityId: counter.entityId, toEntityId: starter.entityId } as unknown as AccountInput;
  try {
    const validated = await validateCounterpartyDisputeHanko(
      account,
      input,
      {
        hanko: attempt.hanko,
        hash: attempt.signedDigest,
        proofBodyHash: attempt.proofBodyHash,
        proofNonce: 1,
        proposerIsLeft: attempt.proposerIsLeft,
      },
      't4-parity',
      securityContext,
    );
    return { accepted: validated !== undefined, reason: validated ? 'valid' : 'undefined' };
  } catch (error) {
    const reason = errorText(error).match(/DISPUTE_HANKO_[A-Z_]+/)?.[0] ?? errorText(error).slice(0, 80);
    return { accepted: false, reason };
  }
};

/** Envelope-level TS reason, for the log only (verifyHankoForHash collapses it to valid:false). */
const canonicalReason = (hanko: HankoString, digest: string, target: string): string => {
  try {
    verifyCanonicalHanko({ digest, hanko, expectedTargetEntityId: target });
    return 'canonical-ok';
  } catch (error) {
    return errorText(error).split(':')[0] ?? 'error';
  }
};

// ---------------------------------------------------------------------------
// Part 2: raw envelopes
// ---------------------------------------------------------------------------

type RawFixture = Readonly<{ hanko: HankoString; digest: string; expectedEntityId: string }>;

const digestOf = (label: string): string => ethers.keccak256(ethers.toUtf8Bytes(`xln:t4-parity:raw-digest:${label}`));

/** Rewrite every packed signature as (r, n - s, flipped v): the malleated twin of a canonical signature. */
const malleateHighS = (hanko: HankoString): HankoString => {
  const envelope = decodeHankoEnvelope(hanko);
  const packed = ethers.getBytes(envelope.packedSignatures);
  const count = Math.floor((packed.length * 8) / 513);
  const out = new Uint8Array(packed);
  for (let index = 0; index < count; index += 1) {
    const s = BigInt(ethers.hexlify(packed.subarray(index * 64 + 32, index * 64 + 64)));
    out.set(ethers.getBytes(ethers.toBeHex(SECP256K1_N - s, 32)), index * 64 + 32);
    const bitIndex = count * 64 + Math.floor(index / 8);
    out[bitIndex] = (out[bitIndex] ?? 0) ^ (1 << (index % 8));
  }
  return encodeHankoEnvelope({ ...envelope, packedSignatures: ethers.hexlify(out) as HankoHex });
};

const buildRawFixture = (kase: RawHankoCase): RawFixture => {
  const digest = digestOf(kase);
  const single = singleSignerActor(`raw:${kase}`);
  const quorum = quorumActor(`raw:${kase}:q`, 3, 2n);
  const delays = resolveHankoBoardDelays();
  switch (kase) {
    case 'valid-1-of-1':
      return { hanko: signFullSingleSigner(single, digest), digest, expectedEntityId: single.entityId };
    case 'valid-2-of-3':
      return { hanko: signQuorum(quorum, digest, [0, 1]), digest, expectedEntityId: quorum.entityId };
    case 'valid-3-of-3-placeholder-free':
      return { hanko: signQuorum(quorum, digest, [0, 1, 2]), digest, expectedEntityId: quorum.entityId };
    case 'insufficient-quorum':
      return { hanko: signQuorum(quorum, digest, [0]), digest, expectedEntityId: quorum.entityId };
    case 'forged-signature':
      return { hanko: signQuorum(forgeMember(quorum, 1, `raw:${kase}`), digest, [0, 1]), digest, expectedEntityId: quorum.entityId };
    case 'wrong-digest':
      return { hanko: signQuorum(quorum, digestOf(`${kase}:other`), [0, 1]), digest, expectedEntityId: quorum.entityId };
    case 'wrong-target-claim':
      return { hanko: signQuorum(quorum, digest, [0, 1]), digest, expectedEntityId: single.entityId };
    case 'high-s-signature':
      return { hanko: malleateHighS(signQuorum(quorum, digest, [0, 1])), digest, expectedEntityId: quorum.entityId };
    case 'unused-extra-signature':
      // 1-of-1 claim references signature 0 only; signature 1 (an outsider) is carried but unused.
      return {
        hanko: encodeSignedHanko({
          digest,
          privateKeys: [ethers.getBytes(single.privateKeys[0]!), ethers.getBytes(outsiderKey(`raw:${kase}`))],
          placeholders: [],
          claims: [{ entityId: single.entityId as HankoHex, entityIndexes: [0n], weights: [1n], threshold: 1n, ...delays }],
        }),
        digest,
        expectedEntityId: single.entityId,
      };
    case 'placeholder-equals-signer': {
      // All three members sign, but member 2 is also listed as the placeholder
      // the claim points at. Power 2 >= threshold 2, so only canonical form fails.
      const m2 = quorum.claim.memberIds[2];
      return {
        hanko: encodeSignedHanko({
          digest,
          privateKeys: quorum.privateKeys.map(key => ethers.getBytes(key)),
          placeholders: [m2!],
          claims: [{ entityId: quorum.claim.entityId, entityIndexes: [1n, 2n, 0n], weights: [1n, 1n, 1n], threshold: 2n, ...delays }],
        }),
        digest,
        expectedEntityId: quorum.entityId,
      };
    }
    case 'threshold-exceeds-board-power': {
      const impossible = quorumActor(`raw:${kase}:q4`, 3, 4n);
      return { hanko: signQuorum(impossible, digest, [0, 1, 2]), digest, expectedEntityId: impossible.entityId };
    }
    case 'duplicate-signer': {
      // Member 0 signs twice; the claim maps member 1 onto the duplicate.
      return {
        hanko: encodeSignedHanko({
          digest,
          privateKeys: [ethers.getBytes(quorum.privateKeys[0]!), ethers.getBytes(quorum.privateKeys[0]!)],
          placeholders: [quorum.claim.memberIds[2]!],
          claims: [{ entityId: quorum.claim.entityId, entityIndexes: [1n, 2n, 0n], weights: [1n, 1n, 1n], threshold: 2n, ...delays }],
        }),
        digest,
        expectedEntityId: quorum.entityId,
      };
    }
  }
};

const judgeRawInTs = (fixture: RawFixture): Judged => {
  try {
    const verified = verifyCanonicalHanko({ digest: fixture.digest, hanko: fixture.hanko, expectedTargetEntityId: fixture.expectedEntityId });
    return { accepted: true, reason: `target:${verified.targetEntityId.slice(0, 10)}` };
  } catch (error) {
    return { accepted: false, reason: errorText(error).split(':')[0] ?? 'error' };
  }
};

const judgeRawOnChain = async (stand: Stand, fixture: RawFixture): Promise<Judged> => {
  try {
    const [entityId, success] = await stand.entityRegistry.verifyHankoSignature(fixture.hanko, fixture.digest);
    if (!success) return { accepted: false, reason: 'success=false' };
    if (entityId.toLowerCase() !== fixture.expectedEntityId.toLowerCase()) return { accepted: false, reason: 'entity-mismatch' };
    return { accepted: true, reason: 'success' };
  } catch (error) {
    const data = (error as { data?: unknown }).data;
    if (typeof data === 'string') {
      for (const iface of stand.errorInterfaces) {
        const parsed = iface.parseError(data);
        if (parsed) return { accepted: false, reason: `revert:${parsed.name}` };
      }
    }
    return { accepted: false, reason: `revert:${errorText(error).slice(0, 60)}` };
  }
};

// ---------------------------------------------------------------------------

describe('T4 differential: Hanko verdict parity (TS verifier == EntityRegistry/Account)', function () {
  this.timeout(600_000);
  let stand: Stand;
  const counter = quorumActor('start:counter', 3, 2n);

  before(async () => {
    stand = await deployParityStand();
  });

  for (const kase of START_HANKO_CASES) {
    it(`disputeStart witness: ${kase}`, async () => {
      const starterSeed = singleSignerActor(`start:${kase}`);
      const [left, right] = orderPair(starterSeed, counter);
      const starterIsLeft = left === starterSeed;
      await fundAccount(stand, left, right, [{ tokenId: TOKEN_ID, collateral: 100n, ondelta: 0n }]);
      const watchSeed = ethers.keccak256(ethers.toUtf8Bytes(`xln:t4-parity:hanko-seed:${kase}`));
      const account = parityAccount(left, right, stand.domain, watchSeed, [zeroDelta(TOKEN_ID, { collateral: 100n })], RESPONSE);
      const proof = buildAccountProofBody(account, stand.clauseEvaluator);
      const attempt = buildStartAttempt(kase, stand, counter, starterSeed, account, proof.proofBodyHash, !starterIsLeft);

      const ts = await judgeStartInTs(account, counter, starterSeed, attempt);
      const chain = await submitBatch(stand, starterSeed, batchWith({ disputeStarts: [{
        counterentity: counter.entityId,
        nonce: 1,
        proposerIsLeft: attempt.proposerIsLeft,
        proofbodyHash: attempt.proofBodyHash,
        initialProofbody: proof.proofBodyStruct,
        watchSeed,
        sig: attempt.hanko,
        starterInitialArguments: NO_ARGUMENTS,
        starterCounterArguments: '0x',
        starterCounterProofCommitment: ethers.ZeroHash,
      }] }));
      console.log(`[t4-hanko] start ${kase}: ts=${ts.accepted ? 'accept' : 'reject'}(${ts.reason}; ${canonicalReason(attempt.hanko, attempt.signedDigest, counter.entityId)}) chain=${verdictName(chain)}`);

      expect(ts.accepted, `TS ${ts.reason} vs chain ${verdictName(chain)}`).to.equal(chain.accepted);
      if (!chain.accepted) expect(chain.error).to.equal('E4');
    });
  }

  for (const kase of RAW_HANKO_CASES) {
    it(`raw envelope: ${kase}`, async () => {
      const fixture = buildRawFixture(kase);
      const ts = judgeRawInTs(fixture);
      const chain = await judgeRawOnChain(stand, fixture);
      console.log(`[t4-hanko] raw ${kase}: ts=${ts.accepted ? 'accept' : 'reject'}(${ts.reason}) chain=${chain.accepted ? 'accept' : 'reject'}(${chain.reason})`);
      expect(ts.accepted, `TS ${ts.reason} vs chain ${chain.reason}`).to.equal(chain.accepted);
    });
  }
});
