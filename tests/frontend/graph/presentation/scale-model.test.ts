import { describe, expect, test } from 'bun:test';
import * as THREE from '../../../../frontend/node_modules/three';

import { deriveDelta } from '../../../../core/account/utils';
import { accountLabels, layOutAccount } from '../../../../frontend/src/lib/network3d/AccountBarRenderer';
import { accountParts } from '../../../../frontend/src/lib/network3d/model/accountParts';
import { depositorySize, depositorySolids, placeBays, reserveBlockAmount, reserveBlocks } from '../../../../frontend/src/lib/view/panels/graph3d/table/graph3d-depository';
import { keepBanksApart } from '../../../../frontend/src/lib/view/panels/graph3d/table/graph3d-spacing';
import { labelSolids, layOutTable, tableLabels, tablePieces, type TableState } from '../../../../frontend/src/lib/view/panels/graph3d/table/graph3d-table';
import { createDaylight } from '../../../../frontend/src/lib/view/panels/graph3d/graph3d-renderer';
import { LONGEST_PART, moneyScale, RESERVE_BLOCK_LENGTH } from '../../../../frontend/src/lib/view/panels/graph3d/graph3d-stage';

const ALICE = `0x${'a'.repeat(64)}`;
const HUB = `0x${'b'.repeat(64)}`;
const BOB = `0x${'c'.repeat(64)}`;
const NAMES: Record<string, string> = { [ALICE]: 'Alice', [HUB]: 'Hub', [BOB]: 'Bob' };

const usdc = (whole: number): bigint => BigInt(Math.round(whole * 1e6));
const whole = (minor: bigint): number => Number(minor) / 1e6;
const delta = (fields: Partial<Record<string, bigint>>) => ({
  tokenId: 1, collateral: 0n, ondelta: 0n, offdelta: 0n, leftCreditLimit: 0n, rightCreditLimit: 0n,
  leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n, ...fields,
});
const scale = moneyScale([{ tokenId: 1, symbol: 'USDC', decimals: 6 }, { tokenId: 2, symbol: 'WETH', decimals: 18 }], 1, true);
const words = { nameOf: (id: string) => NAMES[id]!, amount: (_: number, minor: bigint) => whole(minor).toLocaleString('en-US') };

const layOut = (deltas: Array<ReturnType<typeof delta>>, settings: { barsMode?: 'close' | 'spread'; from?: THREE.Vector3; to?: THREE.Vector3 } = {}) => layOutAccount(
  { id: ALICE, position: settings.from ?? new THREE.Vector3(-40, 0, 0) },
  { id: HUB, position: settings.to ?? new THREE.Vector3(40, 0, 0) },
  new Map(deltas.map((entry) => [entry.tokenId, entry])),
  { barsMode: settings.barsMode ?? 'close', lengthPerMinor: scale, longestPart: LONGEST_PART, side: 4.4, nodeRadius: 4.6, disputed: false },
  deriveDelta,
);

describe('one account as a row of parts', () => {
  test('using credit keeps the bar as long as it was and slides Δ by exactly the amount', () => {
    const drawn = [0, 200_000, 500_000].map((amount) => {
      const { parts, markers } = layOut([delta({ rightCreditLimit: usdc(500_000), offdelta: usdc(amount) })]);
      const length = (kind: string) => parts.filter((part) => part.kind === kind).reduce((sum, part) => sum + part.length, 0);
      return { total: length('credit') + length('owed') + length('collateral'), owed: length('owed'), marker: markers[0]!.x };
    });
    const perUsdc = Number(usdc(1)) * scale.get(1)!;
    for (const { total } of drawn) expect(total).toBeCloseTo(500_000 * perUsdc, 6);
    expect(drawn.map(({ owed }) => Math.round(owed / perUsdc))).toEqual([0, 200_000, 500_000]);
    expect(drawn.map(({ marker }) => Math.round((marker - drawn[0]!.marker) / perUsdc))).toEqual([0, 200_000, 500_000]);
  });

  test('every part belongs to the side it is drawn on, whatever Δ is between −L_left and C + L_right', () => {
    const [collateral, leftCreditLimit, rightCreditLimit] = [usdc(300_000), usdc(100_000), usdc(200_000)];
    const expected: Array<[number, string]> = [
      [-100_000, '| right owed 100000, right collateral 300000, right credit 200000'],
      [0, 'left credit 100000 | right collateral 300000, right credit 200000'],
      [120_000, 'left credit 100000, left collateral 120000 | right collateral 180000, right credit 200000'],
      [300_000, 'left credit 100000, left collateral 300000 | right credit 200000'],
      [500_000, 'left credit 100000, left collateral 300000, left owed 200000 |'],
    ];
    for (const [position, row] of expected) {
      const entry = delta({ collateral, leftCreditLimit, rightCreditLimit, offdelta: usdc(position) });
      const { left, right } = accountParts(deriveDelta(entry, true), entry);
      const said = (parts: typeof left) => parts.map((part) => `${part.side} ${part.kind} ${whole(part.amount)}`).join(', ');
      expect(`${said(left)} | ${said(right)}`.trim()).toBe(row);
      expect([...left, ...right].reduce((sum, part) => sum + part.amount, 0n)).toBe(collateral + leftCreditLimit + rightCreditLimit);
    }
  });

  test('money on hold is the money next to Δ: it stays on its side and only stands out', () => {
    const free = delta({ collateral: usdc(500_000), ondelta: usdc(500_000) });
    const held = { ...free, leftHold: usdc(125_000) };
    const parts = accountParts(deriveDelta(held, true), held);
    expect(parts.left.map((part) => [part.kind, part.held, whole(part.amount)])).toEqual([['collateral', false, 375_000], ['collateral', true, 125_000]]);
    expect(parts.right).toEqual([]);

    const [before, after] = [layOut([free]), layOut([held])];
    expect(after.markers[0]!.x).toBeCloseTo(before.markers[0]!.x, 9);
    expect(after.parts.map((part) => part.z > 0)).toEqual([false, true]);
    expect(after.markers[0]!.lift).toBeGreaterThan(0);
  });

  test('a hold larger than what is owed takes the collateral behind it next', () => {
    const entry = delta({ collateral: usdc(100_000), ondelta: usdc(100_000), offdelta: usdc(40_000), rightCreditLimit: usdc(200_000), leftHold: usdc(60_000) });
    expect(accountParts(deriveDelta(entry, true), entry).left.map((part) => [part.kind, part.held, whole(part.amount)])).toEqual([
      ['collateral', false, 80_000], ['collateral', true, 20_000], ['owed', true, 40_000],
    ]);
  });

  test('tokens lie in rows of their own; spread moves each side to its own bank', () => {
    const deltas = [delta({ collateral: usdc(100_000) }), { ...delta({ collateral: 10n ** 19n }), tokenId: 2 }];
    const rows = layOut(deltas);
    expect(new Set(rows.parts.map((part) => part.y)).size).toBe(2);
    expect(rows.markers).toHaveLength(2);

    const settled = [delta({ collateral: usdc(400_000), offdelta: usdc(200_000) })];
    const [close, spread] = [layOut(settled), layOut(settled, { barsMode: 'spread' })];
    const gap = ({ parts }: typeof close) => parts[1]!.x - parts[1]!.length / 2 - (parts[0]!.x + parts[0]!.length / 2);
    expect(gap(close)).toBeCloseTo(0, 9);
    expect(gap(spread)).toBeGreaterThan(20);
    expect(spread.markers).toEqual([]);
  });

  test('the words say whose money it is and what covers it', () => {
    const said = (fields: Parameters<typeof delta>[0], everyPart = true) => accountLabels(layOut([delta(fields)]), words, everyPart).map(({ lines }) => lines.map(({ text }) => text).join(' '));
    expect(said({ collateral: usdc(500_000), ondelta: usdc(500_000), offdelta: usdc(-125_000) })).toEqual(["Alice's, secured 375,000", "Hub's, secured 125,000"]);
    expect(said({ rightCreditLimit: usdc(500_000), offdelta: usdc(125_000) })).toEqual(['Hub owes Alice 125,000', 'unused credit 375,000']);
    expect(said({ collateral: usdc(500_000), ondelta: usdc(500_000), leftHold: usdc(125_000) })).toEqual(["Alice's, secured 375,000", 'on hold 125,000']);
    // Among other accounts the outline alone shows unused credit, unless there is nothing else to say.
    expect(said({ rightCreditLimit: usdc(500_000), offdelta: usdc(125_000) }, false)).toEqual(['Hub owes Alice 125,000']);
    expect(said({ leftCreditLimit: usdc(500_000), rightCreditLimit: usdc(500_000) }, false)).toEqual(['credit each way 500,000']);
    expect(said({ leftCreditLimit: usdc(100_000), rightCreditLimit: usdc(500_000) }, false)).toHaveLength(2);
    // Regression: money on hold of the same amount is no second side of the credit.
    expect(said({ leftCreditLimit: usdc(200_000), leftHold: usdc(100_000) }, false)).toEqual(['on hold 100,000']);
  });
});

describe('the Depository', () => {
  test('a reserve is drawn as blocks that add up to it', () => {
    for (const reserve of [0n, 1n, usdc(499_999.99), usdc(500_000), usdc(2_600_000), usdc(7_099_999.95)]) {
      const blocks = reserveBlocks(reserve, usdc(500_000));
      expect(blocks.reduce((sum, share) => sum + share * 500_000, 0)).toBeCloseTo(whole(reserve), 5);
      expect(blocks.every((share) => share > 0 && share <= 1)).toBe(true);
    }
  });

  test('a block stands for more only when a reserve would need more than twenty', () => {
    expect(reserveBlockAmount([], usdc(500_000))).toBe(usdc(500_000));
    expect(reserveBlockAmount([usdc(10_000_000)], usdc(500_000))).toBe(usdc(500_000));
    expect(reserveBlockAmount([usdc(10_000_001)], usdc(500_000))).toBe(usdc(1_000_000));
    expect(reserveBlockAmount([usdc(90_000_000)], usdc(500_000))).toBe(usdc(5_000_000));
  });

  test('boxes stand behind their banks as long as they do not touch, and never change order', () => {
    const along = (wanted: number[]): number[] => placeBays(wanted, RESERVE_BLOCK_LENGTH, 4.4).map(({ x, y }) => { expect(y).toBe(0); return x; });
    expect(along([-40, 0, 40])).toEqual([-40, 0, 40]);
    const crowded = along([0, 1, 2, 60]);
    // As little as possible moves: three neighbours share the shift, the fourth bank keeps its box.
    expect([crowded[1], crowded[3]]).toEqual([1, 60]);
    expect(crowded[2]! - crowded[1]!).toBeCloseTo(crowded[1]! - crowded[0]!, 9);
    expect(crowded[2]! - crowded[1]!).toBeGreaterThan(RESERVE_BLOCK_LENGTH);
    expect(along([])).toEqual([]);
  });
});

const bank = (id: string, x: number, y = 0) => ({ id, position: new THREE.Vector3(x, y, 0), profile: { entityId: id }, isFed: false });

const tableState = (fields: Partial<TableState>): TableState => ({
  banks: [], bankSize: 1, replicas: new Map(), jurisdictions: [], deriveDelta: deriveDelta as never, unit: 1, lengthPerMinor: scale, longestPart: LONGEST_PART, barsMode: 'close',
  reserveToken: 1, recorded: true, turned: false, fadeOf: () => 0, subject: null, marks: new Map(), ...fields,
});

const tableWords = {
  ...words, noteFor: () => '', headingOf: (name: string) => ({ title: [name], note: [] }), reserveChanges: new Map(), speaks: () => true, reserveAmounts: true,
};

describe('the table', () => {
  test('a debt is as long as the money it is owed, stands beside its account and names both banks', () => {
    const replicas = new Map([[`${HUB}:s`, {
      entityId: HUB,
      state: {
        reserves: new Map(), accounts: new Map(),
        debts: [
          { tokenId: 1, creditor: ALICE, remaining: usdc(200_000), queueIndex: 0 },
          { tokenId: 1, creditor: BOB, remaining: usdc(150_000), queueIndex: 1 },
        ],
      },
    }]]) as never;
    const table = layOutTable(tableState({ banks: [bank(HUB, 0, 25), bank(ALICE, -40, -20), bank(BOB, 0, -20)], replicas }));
    expect(table.debts.map((debt) => [debt.creditorId, debt.firstQueueIndex])).toEqual([[ALICE, 0], [BOB, 1]]);
    expect(table.debts.map((debt) => Math.round((debt.length / scale.get(1)!) / 1e6))).toEqual([200_000, 150_000]);
    expect(tablePieces(table).filter(({ id }) => id.startsWith('debt:'))).toHaveLength(2);
    expect(tableLabels(table, tableWords).filter(({ id }) => id.startsWith('debt:')).map(({ lines }) => lines.map(({ text }) => text).join(' ')))
      .toEqual(["Hub's debt to Alice 200,000", "Hub's debt to Bob 150,000"]);
  });

  test('a network of five nodes stays within a bound of pieces, whatever credit it carries', () => {
    // Regression: Custody grants its hubs credit of a hundred billion of each currency. Drawn at the common
    // scale, the words had seven billion pieces of money to keep off, and the browser tab ran out of memory.
    const id = (index: number) => `0x${String(index).padStart(2, '0').repeat(32)}`;
    const [hubs, others] = [[1, 2, 3], Array.from({ length: 14 }, (_, index) => index + 4)];
    const custody = others[0]!;
    const accountsOf = (index: number) => new Map(hubs.map((hub) => [id(hub), {
      state: { deltas: new Map([1, 2].map((tokenId) => {
        const amount = (index === custody ? 100_000_000_000n : tokenId === 1 ? 2_000_000n : 800n) * 10n ** (tokenId === 1 ? 6n : 18n);
        return [tokenId, { ...delta({ leftCreditLimit: amount, rightCreditLimit: index === custody ? 0n : amount }), tokenId }];
      })) },
    }]));
    const state = tableState({
      recorded: false,
      banks: [...hubs, ...others].map((index) => bank(id(index), index * 200, index < 4 ? 0 : 200)),
      replicas: new Map(others.map((index) => [`${id(index)}:s`, { entityId: id(index), state: { reserves: new Map(), accounts: accountsOf(index) } }])) as never,
    });
    const table = layOutTable(state);
    expect(table.accounts).toHaveLength(42);
    for (const { parts } of table.accounts) for (const { tokenId, amount, length, broken } of parts) {
      // One scale for every account: a bar is as long as its amount, or as long as a bar gets and broken.
      expect(broken).toBe(length === LONGEST_PART);
      if (!broken) expect(length).toBeCloseTo(Number(amount) * scale.get(tokenId)!, 9);
    }
    expect(labelSolids(table).length).toBeLessThan(4_000);

    // The amount stays exact, and only a broken bar says so.
    const said = tableLabels(table, { ...tableWords, nameOf: (bankId) => bankId, everyPart: true })
      .filter(({ id: label }) => label.startsWith('account:') && label.includes(':1:')).map(({ lines }) => lines.map(({ text }) => text).join(' '));
    expect(new Set(said)).toEqual(new Set(['unused credit 2,000,000', 'unused credit 100,000,000,000 longer than drawn']));
  });

  test('every network has a box of its own behind its banks, and two never overlap', () => {
    const replicas = new Map([ALICE, HUB, BOB].map((id) => [`${id}:s`, { entityId: id, state: { reserves: new Map([['1', usdc(1_000_000)]]), accounts: new Map() } }])) as never;
    const table = layOutTable(tableState({
      banks: [bank(ALICE, -10), bank(HUB, 0), bank(BOB, 10)], replicas,
      jurisdictions: [{ name: 'One', members: [ALICE, HUB], waiting: [] }, { name: 'Two', members: [BOB], waiting: [] }],
    }));
    expect(table.depositories.map(({ name, bays }) => [name, bays.map(({ entityId }) => NAMES[entityId])])).toEqual([['One', ['Alice', 'Hub']], ['Two', ['Bob']]]);
    const [one, two] = table.depositories.map((depository) => new THREE.Box3().setFromPoints(depositorySolids(depository).flatMap(({ corners }) => corners.map((corner) => corner.add(depository.center)))));
    expect(one!.intersectsBox(two!)).toBe(false);
    expect(one!.min.y).toBeGreaterThan(5);
  });

  test('a recorded chapter shows an empty box; the live network shows the boxes that hold something', () => {
    const replicas = new Map([[ALICE, usdc(1)], [HUB, 0n]].map(([id, reserve]) => [`${id}:s`, { entityId: id, state: { reserves: new Map([['1', reserve]]), accounts: new Map() } }])) as never;
    const boxes = (recorded: boolean) => layOutTable(tableState({
      banks: [bank(ALICE, -40), bank(HUB, 0)], replicas, recorded, jurisdictions: [{ name: 'One', members: [ALICE, HUB], waiting: [] }],
    })).depositories[0]!.bays.map(({ entityId }) => NAMES[entityId]);
    expect(boxes(true)).toEqual(['Alice', 'Hub']);
    expect(boxes(false)).toEqual(['Alice']);
  });

  test('a piece is drawn again when the step fades it, and only then', () => {
    const state = tableState({ banks: [bank(ALICE, -40), bank(HUB, 0)], jurisdictions: [{ name: 'One', members: [ALICE, HUB], waiting: [] }] });
    const pictures = (fields: Partial<TableState>) => new Map(tablePieces(layOutTable({ ...state, ...fields })).map(({ id, picture }) => [id, picture]));
    const [lit, pale] = [pictures({}), pictures({ fadeOf: (id) => (id === `bank:${ALICE}` ? 1 : 0) })];
    expect([...lit.keys()].filter((id) => lit.get(id) !== pale.get(id))).toEqual([`bank:${ALICE}`]);
    expect(pictures({})).toEqual(lit);
  });

  test('banks make room for the money between them; a bank set down by hand stays', () => {
    const banks = [bank(ALICE, 0), { ...bank(HUB, 1), isPinned: true }, bank(BOB, 100)];
    expect(keepBanksApart(banks, () => 20)).toBe(true);
    expect(banks[1]!.position.toArray()).toEqual([1, 0, 0]);
    expect(banks[0]!.position.distanceTo(banks[1]!.position)).toBeGreaterThanOrEqual(20 - 0.02);
    expect(banks[2]!.position.toArray()).toEqual([100, 0, 0]);
    expect(keepBanksApart(banks, () => 20)).toBe(false);
  });

  test('the boxes of a crowd stand in rows that a picture can hold, and none touches another', () => {
    const banks = Array.from({ length: 60 }, (_, index) => bank(`0x${index.toString(16).padStart(64, '0')}`, index % 10, Math.floor(index / 10)));
    const replicas = new Map(banks.map(({ id }) => [`${id}:s`, { entityId: id, state: { reserves: new Map([['1', usdc(2_500_000)]]), accounts: new Map() } }])) as never;
    const { depositories } = layOutTable(tableState({ banks, replicas, recorded: false, jurisdictions: [{ name: 'Testnet', members: banks.map(({ id }) => id), waiting: [] }] }));
    const boxes = depositorySolids(depositories[0]!).map(({ corners }) => new THREE.Box3().setFromPoints(corners));
    expect(boxes).toHaveLength(60);
    boxes.forEach((box, index) => boxes.slice(index + 1).forEach((other) => expect(box.clone().expandByScalar(-0.01).intersectsBox(other)).toBe(false)));
    const { width, depth } = depositorySize(depositories[0]!);
    expect(width / depth).toBeLessThan(5);
  });

  test('the bank named first keeps its place and the others stand around it', () => {
    const clients = Array.from({ length: 30 }, (_, index) => bank(`client ${index}`, Math.cos(index) * 5, Math.sin(index) * 5));
    const hub = bank(HUB, 0);
    keepBanksApart([hub, ...clients], (first, second) => ([first, second].includes(HUB) ? 30 : 10));
    expect(hub.position.toArray()).toEqual([0, 0, 0]);
    clients.forEach((client, index) => {
      expect(client.position.length()).toBeGreaterThanOrEqual(30 - 0.02);
      clients.slice(index + 1).forEach((other) => expect(client.position.distanceTo(other.position)).toBeGreaterThanOrEqual(10 - 0.02));
    });
  });

  test('half a million is one block in the Depository and the same length in an account', () => {
    const { parts } = layOut([delta({ collateral: usdc(500_000) })]);
    expect(parts[0]!.length).toBeCloseTo(RESERVE_BLOCK_LENGTH, 9);
  });
});

test('every sun draws its shadow map in the first picture, before anything stands on the table', () => {
  const suns = createDaylight().lights.children.filter(light => light instanceof THREE.DirectionalLight);
  expect(suns.length).toBeGreaterThan(0);
  for (const sun of suns) expect(sun.shadow.needsUpdate).toBe(true);
});
