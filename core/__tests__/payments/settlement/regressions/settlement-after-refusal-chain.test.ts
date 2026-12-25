/**
 * RIGHT refuses a payment of LEFT above the first step of a settlement that it has signed. Every
 * paper that either side ever signed goes to a deployed Depository, in every order.
 */
import { afterEach, expect, test } from 'bun:test';
import { ZeroHash } from 'ethers';
import { deriveSignerKeySync } from '../../../../account/crypto';
import { buildAccountProofBodyFromJurisdictions } from '../../../../account/consensus/helpers';
import { createAccountConsensusContext } from '../../../../entity/account/account-consensus-context';
import { accountAfterOwnProposal } from '../../../../entity/dispute-arguments';
import { prepareSignedBatch } from '../../../../hanko/batch';
import { createJAdapter } from '../../../../jurisdiction/adapter';
import { createEmptyBatch, type JBatch } from '../../../../jurisdiction/machine/batch';
import { boardNetwork, closeDevices, type Device } from '../../../helpers/consensus/board-devices';
import { approve, holdMessages, openPair, pay, pendingKinds, propose, settle, state, submit, type Pair } from '../../../helpers/consensus/settlement-race';

afterEach(closeDevices);

type Paper = { signer: Device; nonce: number; proposerIsLeft: boolean; bodyHash: string; sig: string };
type Body = ReturnType<typeof buildAccountProofBodyFromJurisdictions>['proofBodyStruct'];

/** Every dispute proof that leaves a device with a signature on it. */
const collectPapers = (pair: Pair): Map<string, Paper> => {
  const papers = new Map<string, Paper>();
  for (const signer of pair.devices) {
    const { infrastructure } = signer.env;
    const dispatch = infrastructure!.directEntityInputsDispatch!;
    const read = (value: unknown): void => {
      if (!value || typeof value !== 'object') return;
      const row = value as Record<string, unknown>;
      if (typeof row['hanko'] === 'string' && typeof row['proofBodyHash'] === 'string') {
        const nonce = Number(row['proofNonce'] ?? row['nonce']);
        const paper = { signer, nonce, proposerIsLeft: row['proposerIsLeft'] === true, bodyHash: row['proofBodyHash'], sig: row['hanko'] };
        papers.set(`${signer.personal}:${nonce}:${paper.proposerIsLeft}:${paper.bodyHash}`, paper);
      }
      for (const inner of value instanceof Map ? value.values() : Object.values(value)) read(inner);
    };
    infrastructure!.directEntityInputsDispatch = (target, envelope, context) => {
      read(envelope.entityInputs);
      return dispatch(target, envelope, context);
    };
  }
  return papers;
};

/** The states behind the papers: what both agreed on, and what each side proposed. */
const readBodies = async (pair: Pair, bodies: Map<string, Body>): Promise<void> => {
  for (const [index, device] of pair.devices.entries()) {
    const account = pair.accounts()[index]!;
    const proposed = account.pendingFrame && await accountAfterOwnProposal(account, createAccountConsensusContext(device.env, state(device)));
    for (const view of proposed ? [account, proposed] : [account]) {
      const { proofBodyHash, proofBodyStruct } = buildAccountProofBodyFromJurisdictions(device.env.state, view);
      bodies.set(proofBodyHash.toLowerCase(), proofBodyStruct);
    }
  }
};

test.each([{ executor: 'RIGHT' }, { executor: 'LEFT' }])('no order of all signed papers pays the settlement twice or costs more than the refused payment ($executor executes)', async ({ executor }) => {
  const adapter = await createJAdapter({ mode: 'browservm', chainId: boardNetwork.chainId });
  try {
    await adapter.deployStack();
    const { depository, entityRegistry, account, clauseEvaluator } = adapter.addresses;
    const pair = await openPair({ ...boardNetwork, depositoryAddress: depository, entityRegistryAddress: entityRegistry }, { account, clauseEvaluator });
    const { left, right } = pair;
    let nonces = new Map([[left, 0n], [right, 0n]]);
    const mine = async (device: Device, change: (batch: JBatch) => void): Promise<void> => {
      const batch = createEmptyBatch();
      change(batch);
      const signed = prepareSignedBatch(batch, device.personal, `0x${Buffer.from(deriveSignerKeySync(device.seed, '1')).toString('hex')}`,
        BigInt(boardNetwork.chainId), depository, nonces.get(device)!);
      await adapter.processBatch(device.personal, signed.encodedBatch, signed.hankoData, signed.nextNonce);
      nonces.set(device, signed.nextNonce);
    };
    await adapter.debugFundReserves(left.personal, 1, 50n);
    await adapter.debugFundReserves(right.personal, 1, 200n);
    await mine(right, batch => batch.reserveToCollateral.push({ tokenId: 1, receivingEntity: right.personal, pairs: [{ entity: left.personal, amount: 100n }] }));

    await submit(right, { type: 'setAccountCreditPolicy', data: { counterpartyEntityId: left.personal, usdCreditLimitMinor: null, tokenHardLimits: { 1: 0n } } });
    await settle(pair.devices);
    const papers = collectPapers(pair);
    const bodies = new Map<string, Body>();
    await propose(pair, 4n, executor === 'LEFT');
    await readBodies(pair, bodies);
    const agreed = pair.accounts()[0].currentDisputeProofBodyHash!.toLowerCase();
    const release = holdMessages(pair.devices);
    await approve(right, left);
    await pay(left, right, 5n);
    expect(pendingKinds(pair)).toEqual([['direct_payment'], ['hanko']]);
    await readBodies(pair, bodies);
    release();
    await settle(pair.devices);
    await readBodies(pair, bodies);
    const signer = pair.accounts()[0].state.settlementWorkspace!;
    if (signer.status !== 'ready_to_submit') {
      await approve(left, right);
      await settle(pair.devices);
    }
    await readBodies(pair, bodies);
    const [device, peer] = executor === 'LEFT' ? [left, right] : [right, left];
    await submit(device, { type: 'settle_execute', data: { counterpartyEntityId: peer.personal } });
    const settlement = state(device).jBatchState!.batch.settlements.at(-1)!;

    const all = [...papers.values()].sort((a, b) => a.nonce - b.nonce);
    const label = ({ signer: from, nonce, proposerIsLeft, bodyHash }: Paper) => `${from === left ? 'LEFT' : 'RIGHT'}#${nonce}${proposerIsLeft ? 'L' : 'R'}${bodyHash.toLowerCase() === agreed ? '' : '*'}`;
    // The state of the refused payment left LEFT only once, and RIGHT signed the old state above its own step.
    expect(all.filter(paper => paper.bodyHash.toLowerCase() !== agreed).map(paper => paper.signer === left)).toEqual([true]);
    const bodyOf = (paper: Paper): Body => {
      const body = bodies.get(paper.bodyHash.toLowerCase());
      if (!body) throw new Error(`PAPER_WITHOUT_A_STATE:${label(paper)}`);
      return body;
    };

    type Move = { name: string; by: Device; paper?: Paper; change: (batch: JBatch) => void; next: Paper | 'closed' | 'settled' };
    const moves = (open: Paper | undefined): Move[] => [
      { name: 'settle', by: device, change: batch => { batch.settlements.push(settlement); }, next: 'settled' },
      ...all.flatMap((paper): Move[] => {
        const by = paper.signer === left ? right : left;
        if (!open) return [{ name: `start ${label(paper)}`, by, next: paper, change: batch => { batch.disputeStarts.push({
          counterentity: paper.signer.personal, nonce: paper.nonce, proposerIsLeft: paper.proposerIsLeft, sig: paper.sig,
          proofbodyHash: paper.bodyHash, initialProofbody: bodyOf(paper), watchSeed: bodyOf(paper).watchSeed.toString(),
          starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofbodyHash: ZeroHash,
        }); } }];
        // The side that did not start is the signer of the first paper, and answers with one that the starter signed.
        if (by !== open.signer) return [];
        return [{ name: `answer ${label(paper)}`, by, paper, next: 'closed', change: batch => { batch.disputeFinalizations.push({
          counterentity: paper.signer.personal, initialNonce: open.nonce, finalNonce: paper.nonce, proposerIsLeft: paper.proposerIsLeft,
          initialProofbodyHash: open.bodyHash, finalProofbody: bodyOf(paper), starterArguments: '0x', otherArguments: '0x',
          sig: paper.sig, startedByLeft: open.signer === right, cooperative: false,
        }); } }];
      }),
      ...(open ? [{ name: 'accept', by: open.signer, paper: open, next: 'closed' as const, change: (batch: JBatch) => { batch.disputeFinalizations.push({
        counterentity: (open.signer === left ? right : left).personal, initialNonce: open.nonce, finalNonce: open.nonce, proposerIsLeft: open.proposerIsLeft,
        initialProofbodyHash: open.bodyHash, finalProofbody: bodyOf(open), starterArguments: '0x', otherArguments: '0x',
        sig: '0x', startedByLeft: open.signer === right, cooperative: false,
      }); } }] : []),
    ];
    const ends = new Set<string>();
    const walk = async (path: readonly string[], open: Paper | undefined, settled: number, refusedWon: boolean): Promise<void> => {
      if (path.length > 8) throw new Error(`PAPERS_NEVER_END:${path.join(', ')}`);
      for (const move of moves(open)) {
        const snapshot = await adapter.snapshot();
        const saved = new Map(nonces);
        let mined = true;
        await mine(move.by, move.change).catch(error => {
          // Only the number or the moment is wrong. Any other error means that the paper itself is not genuine.
          if (!/revert \(E[26]\(\)\)/.test(String(error))) throw error;
          mined = false;
        });
        if (mined) {
          const now = [...path, move.name];
          const paid = settled + (move.next === 'settled' ? 1 : 0);
          const refused = refusedWon || move.next === 'closed' && move.paper!.bodyHash.toLowerCase() !== agreed;
          expect(paid, now.join(', ')).toBeLessThanOrEqual(1);
          if (move.next === 'closed') {
            const money = [await adapter.getReserves(left.personal, 1), await adapter.getReserves(right.personal, 1), await adapter.getCollateral(left.personal, right.personal, 1)];
            ends.add(`${paid ? 'settled' : 'not settled'}${refused ? ', with the refused payment' : ''}: ${money.join('/')}`);
          }
          await walk(now, typeof move.next === 'object' ? move.next : undefined, paid, refused);
        }
        await adapter.revert(snapshot);
        nonces = saved;
      }
    };
    await walk([], undefined, 0, false);
    // LEFT starts with 50, RIGHT with 200. The settlement moves 4 and the refused payment 5. No order gives both.
    expect([...ends].sort()).toEqual([
      'not settled, with the refused payment: 45/205/0',
      'not settled: 50/200/0',
      'settled: 54/196/0',
    ]);
  } finally { await adapter.close(); }
}, 170_000);
