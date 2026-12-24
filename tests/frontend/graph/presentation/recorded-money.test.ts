import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import * as THREE from '../../../../frontend/node_modules/three';

import { deriveDelta, getTokenInfo } from '../../../../core/account/utils';
import {
  activeNetworkMachineCue, compileNetworkMachine, DEFAULT_NETWORK_MACHINE_CONFIG, presentationNetworkMachine,
} from '../../../../frontend/src/lib/network3d/networkMachine';
import {
  framesAsSelected, mergeRuntimeGraphProjections, projectRuntimeGraphFrame, type RuntimeGraphCanonicity,
} from '../../../../frontend/src/lib/network3d/runtimeGraphProjection';
import { materializeRuntimeGraphReplicas } from '../../../../frontend/src/lib/network3d/runtimeGraphRender';
import { DEMO_STORY } from '../../../../frontend/src/lib/network3d/timeline/demoStory';
import { leadSentence } from '../../../../frontend/src/lib/network3d/timeline/networkCaption';
import { accountsOfStep, resolveNetworkCueFocus } from '../../../../frontend/src/lib/network3d/timeline/networkCueFocus';
import { changedAccounts } from '../../../../frontend/src/lib/network3d/timeline/moneyPicture';
import { deriveNetworkStepMotion, reachedChain } from '../../../../frontend/src/lib/network3d/timeline/networkStepMotion';
import { parseNetworkTrail, trailNetworkTimelineSource } from '../../../../frontend/src/lib/network3d/timeline/networkTimelineSource';
import { accountsOf } from '../../../../frontend/src/lib/network3d/timeline/presentationStage';
import { LONGEST_PART, moneyScale, stageUnit } from '../../../../frontend/src/lib/view/panels/graph3d/graph3d-stage';
import { interpolateGraphReplicas } from '../../../../frontend/src/lib/view/panels/graph3d/presentation/graph3d-tween';
import { reserveBlocks } from '../../../../frontend/src/lib/view/panels/graph3d/table/graph3d-depository';
import { layOutTable, tablePieces, type Table } from '../../../../frontend/src/lib/view/panels/graph3d/table/graph3d-table';

/** The recorded chapters, drawn the way a presentation draws them: nothing here is made up for the test. */
type Replicas = ReturnType<typeof materializeRuntimeGraphReplicas>;

const TOKENS = [1, 2, 3].map((tokenId) => ({ tokenId, ...getTokenInfo(tokenId) }));
const usdc = (whole: number): bigint => BigInt(Math.round(whole * 1e6));
const sum = (amounts: readonly bigint[]): bigint => amounts.reduce((total, amount) => total + amount, 0n);

const draw = (graph: ReturnType<typeof mergeRuntimeGraphProjections>, replicas: Replicas): Table => {
  const banks = graph.nodes.map((node) => {
    const { x, y, z } = node.selected.position!;
    return { id: node.entityId, profile: { entityId: node.entityId }, isFed: false, position: new THREE.Vector3(x, y, z) };
  });
  const unit = stageUnit(banks.map(({ position }) => position));
  return layOutTable({
    banks, bankSize: 1, replicas: replicas as never, deriveDelta: deriveDelta as never, unit, lengthPerMinor: moneyScale(TOKENS, unit, true), longestPart: LONGEST_PART * unit, barsMode: 'close',
    jurisdictions: graph.jMachines.map(({ selected }) => ({ name: selected.name, members: banks.map(({ id }) => id), waiting: [] })),
    reserveToken: 1, recorded: true, turned: false, fadeOf: () => 0, subject: null, marks: new Map(),
  });
};

const openChapter = async (slug: string, lens: RuntimeGraphCanonicity = 'height') => {
  const source = trailNetworkTimelineSource(parseNetworkTrail(readFileSync(`frontend/static/demo-trails/${slug}.json`, 'utf8')));
  const machine = presentationNetworkMachine(compileNetworkMachine([await source.readIndex()], { ...DEFAULT_NETWORK_MACHINE_CONFIG, cues: source.cues ?? [] }), source.still!());
  return Promise.all(machine.steps.map(async (step) => {
    const frame = await source.readGraphFrame(step.event.height);
    const graph = mergeRuntimeGraphProjections([projectRuntimeGraphFrame(frame, { runtimeId: step.activeRuntimeId, adapterKind: 'browser' })], lens);
    const replicas = materializeRuntimeGraphReplicas(graph);
    return { step, cue: activeNetworkMachineCue(step.cues), frames: new Map([[step.activeRuntimeId, frame]]), graph, replicas, table: draw(graph, replicas) };
  }));
};
type Step = Awaited<ReturnType<typeof openChapter>>[number];

/** Secured money on the table in minor units: the blocks in the Depository and the solid parts of the accounts. */
const securedOn = ({ depositories, accounts }: Table): bigint => sum([
  ...depositories.flatMap(({ bays, blockAmount }) => bays.map(({ reserve }) => BigInt(Math.round(reserveBlocks(reserve, blockAmount).reduce((total, share) => total + share, 0) * Number(blockAmount))))),
  ...accounts.flatMap(({ parts }) => parts.filter(({ kind }) => kind === 'collateral').map(({ amount }) => amount)),
]);

/** The account of a bank with Hub as it is drawn, by the bank's name. */
const accountWithHub = ({ graph, table }: Step, bank: string) => {
  const idOf = (label: string) => graph.nodes.find(({ selected }) => selected.label === label)!.entityId;
  const layout = table.accounts.find(({ left, right }) => [left.id, right.id].sort().join() === [idOf(bank), idOf('Hub')].sort().join())!;
  const own = layout.left.id === idOf(bank) ? 'left' : 'right';
  const amount = (side: string, held: boolean) => sum(layout.parts.filter((part) => part.side === side && part.held === held && part.kind !== 'credit').map((part) => part.amount));
  return { layout, mine: amount(own, false), onHold: amount('left', true) + amount('right', true), hubs: amount(own === 'left' ? 'right' : 'left', false) };
};

const firstPayment = async (): Promise<Step[]> => {
  const steps = await openChapter('ahb');
  const at = (title: string) => steps.findIndex(({ cue, step }) => cue?.title === title && cue.at.height === step.event.height);
  const [from, to] = [at('Alice pays Bob 125,000 USDC'), at('How final is this payment?')];
  expect(from).toBeGreaterThan(0);
  expect(to - from).toBe(7);
  return steps.slice(from, to + 1);
};

describe('what is drawn is what was recorded', () => {
  for (const { trail } of DEMO_STORY) {
    test(`${trail}: every step draws exactly the money of its frame`, async () => {
      for (const { graph, table, step } of await openChapter(trail)) {
        const at = `${trail} h${step.event.height}`;
        expect(table.accounts, at).toHaveLength(graph.accounts.length);
        for (const layout of table.accounts) {
          const { account } = graph.accounts.find(({ accountId }) => accountId === `${layout.left.id}:${layout.right.id}`)!.selected;
          for (const [tokenId, delta] of account.state.deltas) {
            const view = deriveDelta(delta, true);
            const parts = layout.parts.filter((part) => part.tokenId === tokenId);
            const lengthPerMinor = layout.settings.lengthPerMinor.get(tokenId)!;
            for (const part of parts) expect(part.length, at).toBeCloseTo(Number(part.amount) * lengthPerMinor, 9);
            // Only amounts too small to see are left out: at most four of them, each under a fiftieth of a unit.
            const drawn = (kind: string) => Number(sum(parts.filter((part) => part.kind === kind).map(({ amount }) => amount))) * lengthPerMinor;
            for (const [kind, amount] of [['collateral', view.collateral], ['owed', view.outPeerCredit + view.inOwnCredit], ['credit', view.outOwnCredit + view.inPeerCredit]] as const) {
              expect(Math.abs(drawn(kind) - Number(amount) * lengthPerMinor), `${at} ${kind}`).toBeLessThan(0.08);
            }
          }
        }
        for (const { bays, blockAmount } of table.depositories) {
          for (const { entityId, reserve } of bays) {
            const core = graph.nodes.find((node) => node.entityId === entityId)!.selected.core as { reserves: Map<number, bigint> };
            expect(reserve, at).toBe(BigInt(core.reserves.get(1) ?? 0n));
            expect(reserveBlocks(reserve, blockAmount).reduce((total, share) => total + share, 0) * Number(blockAmount), at).toBeCloseTo(Number(reserve), 0);
          }
        }
        for (const debt of table.debts) expect(debt.length, at).toBeCloseTo(Number(debt.remaining) * table.state.lengthPerMinor.get(debt.tokenId)!, 9);
      }
    });
  }
});

describe('the first payment on the table', () => {
  test('the money drawn before and after every step adds up, and the Depository does not move', async () => {
    const scene = await firstPayment();
    const depository = ({ table }: Step) => tablePieces(table).find(({ id }) => id.startsWith('depository:'))!.picture;
    for (const step of scene) {
      expect(securedOn(step.table)).toBe(usdc(10_000_000));
      expect(depository(step)).toBe(depository(scene[0]!));
      // Collateral never moves between accounts either: 500,000 stays in Alice's, none is in Bob's.
      const [alice, bob] = [accountWithHub(step, 'Alice'), accountWithHub(step, 'Bob')];
      expect(alice.mine + alice.onHold + alice.hubs).toBe(usdc(500_000));
      expect(bob.layout.parts.filter(({ kind }) => kind === 'collateral')).toEqual([]);
      expect(sum(bob.layout.parts.map(({ amount }) => amount))).toBe(usdc(500_000));
    }
  });

  test('between two frames nothing appears or vanishes on the way', async () => {
    const scene = await firstPayment();
    scene.slice(1).forEach((next, index) => {
      const before = scene[index]!;
      for (const t of [0, 0.2, 0.5, 0.8, 1]) {
        const table = draw(next.graph, interpolateGraphReplicas(before.replicas as never, next.replicas as never, t) as never);
        expect(securedOn(table)).toBe(usdc(10_000_000));
        for (const layout of table.accounts) expect(sum(layout.parts.map(({ amount }) => amount))).toBe(usdc(500_000));
      }
    });
  });

  test('each title speaks about the state it stands under', async () => {
    const scene = new Map((await firstPayment()).map((step) => [step.cue!.title, step]));
    const said = (title: string) => {
      const step = scene.get(title)!;
      const [alice, bob] = [accountWithHub(step, 'Alice'), accountWithHub(step, 'Bob')];
      return { alice: [alice.mine, alice.onHold, alice.hubs], bob: [bob.mine, bob.onHold] };
    };
    const fee = 0.125;
    const [paid, left] = [usdc(125_000 + fee), usdc(375_000 - fee)];
    expect(said('Alice pays Bob 125,000 USDC')).toEqual({ alice: [usdc(500_000), 0n, 0n], bob: [0n, 0n] });
    expect(said("Alice's money goes on hold")).toEqual({ alice: [left, paid, 0n], bob: [0n, 0n] });
    expect(accountWithHub(scene.get('Hub passes the payment on to Bob')!, 'Bob').layout.parts.filter(({ held }) => held).map(({ kind, amount }) => [kind, amount]))
      .toEqual([['credit', usdc(125_000)]]);
    // Regression: "Bob is paid" used to be announced one frame before he was.
    expect(said('Bob is paid')).toEqual({ alice: [left, paid, 0n], bob: [usdc(125_000), 0n] });
    expect(said('Hub collects the money on hold')).toEqual({ alice: [left, 0n, paid], bob: [usdc(125_000), 0n] });
    expect(scene.get('Both banks hold the same copy')!.graph.accounts.every(({ desynchronized }) => !desynchronized)).toBe(true);
    expect(said('Paid without touching the chain')).toEqual({ alice: [left, 0n, paid], bob: [usdc(125_000), 0n] });
  });

  test('a credit line is announced on the frame that grants it', async () => {
    const steps = await openChapter('ahb');
    const granted = steps.find(({ cue }) => cue?.title === 'Bob gives Hub a 500,000 USDC credit line')!;
    const before = steps[steps.indexOf(granted) - 1]!;
    const creditOf = (step: Step) => sum(accountWithHub(step, 'Bob').layout.parts.map(({ amount }) => amount));
    expect([creditOf(before), creditOf(granted)]).toEqual([0n, usdc(500_000)]);
  });

  test('only the account whose money moves is lit; a step about both banks lights both accounts', async () => {
    const scene = await firstPayment();
    const lit = scene.map((step, index) => {
      const nameOf = (id: string) => step.graph.nodes.find((node) => node.entityId === id)!.selected.label;
      const changed = index === 0 ? [] : changedAccounts(scene[index - 1]!.replicas as never, step.replicas as never);
      return [...accountsOfStep(resolveNetworkCueFocus(step.cue, null)!, changed, step.graph.accounts.map(({ accountId }) => accountId))]
        .map((id) => id.split(':').map(nameOf).filter((name) => name !== 'Hub').join()).sort().join(' and ');
    });
    expect(lit).toEqual(['Alice and Bob', 'Alice', 'Bob', 'Bob', 'Alice', 'Alice', 'Alice and Bob', 'Alice and Bob']);
  });
});

describe('one step, one story', () => {
  test('every step of a story brings new words or changes the table, and no change is folded away', async () => {
    for (const { trail } of DEMO_STORY) {
      const source = trailNetworkTimelineSource(parseNetworkTrail(readFileSync(`frontend/static/demo-trails/${trail}.json`, 'utf8')));
      const still = source.still!();
      const heights = (await source.readIndex()).frames.map(({ height }) => height);
      const onChainAt = async (height: number): Promise<boolean> => {
        const [previous, current] = await Promise.all([heights[heights.indexOf(height) - 1]!, height].map(async (at) => (
          [projectRuntimeGraphFrame(await source.readGraphFrame(at), { runtimeId: source.runtimeId, adapterKind: 'browser' })]
        )));
        return reachedChain(deriveNetworkStepMotion({ key: '', previous: previous!, current: current!, activity: await source.readActivity(height, height) }));
      };
      const all = presentationNetworkMachine(compileNetworkMachine([await source.readIndex()], { ...DEFAULT_NETWORK_MACHINE_CONFIG, cues: source.cues ?? [] }), new Set()).steps;
      const story = await openChapter(trail);
      for (const [index, { step, cue }] of story.slice(1).entries()) {
        expect(!still.has(step.event.height) || cue !== story[index]!.cue, `${trail} h${step.event.height}`).toBe(true);
        // Regression: an account that opened an empty currency lane counted as a change that nobody could see.
        const drawn = ({ table }: Step) => JSON.stringify([table.accounts.map(({ left, right, parts, settings }) => [left.id, right.id, settings.disputed, parts.map((part) => ({ ...part, amount: String(part.amount) }))]), securedOn(table).toString(), table.debts.map(({ picture }) => picture)]);
        const seen = drawn(story[index + 1]!) !== drawn(story[index]!);
        const onChain = await onChainAt(step.event.height) || story[index + 1]!.table.state.banks.length !== story[index]!.table.state.banks.length;
        expect(seen || onChain || cue !== story[index]!.cue, `${trail} h${step.event.height} shows nothing new`).toBe(true);
      }
      const told = new Set(story.map(({ step }) => step.event.height));
      const folded = all.filter(({ event }) => !told.has(event.height));
      expect(folded.length, trail).toBeGreaterThan(0);
      expect(folded.every(({ event }) => still.has(event.height)), trail).toBe(true);
    }
  });

  test('the words under Details read the copy of the account that is on the table, through every lens', async () => {
    for (const lens of ['height', 'timestamp', 'left', 'right', 'hub'] as const) {
      for (const { frames, graph, step } of await openChapter('ahb', lens)) {
        const worded = accountsOf(framesAsSelected(frames, graph));
        expect(worded.size).toBe(graph.accounts.length);
        for (const { selected } of graph.accounts) {
          const deltas = worded.get(`${selected.leftEntityId}:${selected.rightEntityId}`)!.deltas as Map<number, unknown>;
          expect([...deltas], `${lens} h${step.event.height}`).toEqual([...selected.account.state.deltas]);
        }
      }
    }
  });

  test('a caption is one whole sentence of its narration, and the payment is told in few words', async () => {
    for (const { trail } of DEMO_STORY) {
      for (const { cue } of await openChapter(trail)) {
        const lead = leadSentence(cue?.what ?? '');
        expect(cue?.what?.startsWith(lead), `${trail} ${cue?.title}`).toBe(true);
        expect(lead, `${trail} ${cue?.title}`).toMatch(/[.!?]$/);
        // The next sentence starts with a capital: a point inside 124,999.875 ends nothing.
        expect(cue!.what!.slice(lead.length), `${trail} ${cue?.title}`).toMatch(/^(\s+\p{Lu}|$)/u);
      }
    }
    for (const { cue } of await firstPayment()) {
      expect(cue!.title.split(' ').length).toBeLessThanOrEqual(8);
      expect(leadSentence(cue!.what!).length).toBeLessThanOrEqual(110);
    }
  });
});
