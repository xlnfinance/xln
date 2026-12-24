import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
// `three` is a frontend-only dependency; the root test runner has no copy of its own.
import * as THREE from '../../../frontend/node_modules/three';

import { deriveDelta } from '../../../core/account/utils';
import { accountPicture, createAccountBars, layOutAccount } from '../../../frontend/src/lib/network3d/AccountBarRenderer';
import { toDerivedAccountData } from '../../../frontend/src/lib/network3d/derivedAccount';
import { createGraphGrid, gridPulse } from '../../../frontend/src/lib/view/panels/graph3d/graph3d-visuals';
import { PieceTable, pieceIdOf, type Piece } from '../../../frontend/src/lib/view/panels/graph3d/table/graph3d-pieces';

const delta = (collateral: bigint) => ({
  tokenId: 1, collateral, ondelta: collateral, offdelta: 0n, leftCreditLimit: 1_000_000n, rightCreditLimit: 1_000_000n,
  leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
});

const accountPiece = (collateral = 500_000n): Piece => {
  const layout = layOutAccount(
    { id: 'a', position: new THREE.Vector3(0, 0, 0) },
    { id: 'b', position: new THREE.Vector3(40, 0, 0) },
    new Map([[1, delta(collateral)]]),
    { barsMode: 'close', lengthPerMinor: new Map([[1, 1e-5]]), longestPart: 144, side: 4, nodeRadius: 4, disputed: false },
    deriveDelta,
  );
  return { id: 'account:a:b', picture: accountPicture(layout), draw: () => createAccountBars(layout) };
};

describe('account bar parenting', () => {
  test('pieces stand in the world the table was given, never in the scene', () => {
    const scene = new THREE.Scene();
    const graphWorld = new THREE.Group();
    scene.add(graphWorld);
    const table = new PieceTable(graphWorld);

    expect(table.show([accountPiece()])).toBe(true);
    expect(graphWorld.children).toHaveLength(1);
    expect(pieceIdOf(graphWorld.children[0]!.children[0])).toBe('a:b');
    // Regression: bars used to attach to the scene while every cleanup path removed them
    // from graphWorld, so removal was a silent no-op and each rebuild leaked a bar group.
    expect(scene.children).toEqual([graphWorld]);

    expect(table.show([])).toBe(true);
    expect(graphWorld.children).toHaveLength(0);
  });

  test('a piece is drawn again only when its picture changes, and the old one leaves', () => {
    const graphWorld = new THREE.Group();
    const table = new PieceTable(graphWorld);
    table.show([accountPiece()]);
    const [first] = graphWorld.children;

    expect(table.show([accountPiece()])).toBe(false);
    expect(table.changed).toBe(0);
    expect(graphWorld.children).toEqual([first!]);
    for (let cycle = 1; cycle <= 25; cycle += 1) {
      expect(table.show([accountPiece(500_000n + BigInt(cycle) * 1_000n)])).toBe(true);
    }
    expect(graphWorld.children).toHaveLength(1);
    expect(graphWorld.children[0]).not.toBe(first);
  });

  test('a pointer hits a piece that was drawn again since the last frame', () => {
    const graphWorld = new THREE.Group();
    graphWorld.position.set(0, 50, 0);
    const table = new PieceTable(graphWorld);
    // Regression: hovering draws a piece again, and a click before the next frame fell through it.
    table.show([accountPiece()]);
    table.show([accountPiece(600_000n)]);

    const pointer = new THREE.Raycaster(new THREE.Vector3(20, 50, 100), new THREE.Vector3(0, 0, -1));
    expect(pieceIdOf(pointer.intersectObjects(table.objects('account'), true)[0]?.object)).toBe('a:b');
  });

  test('bars inherit graph-world transforms (VR scales the world, not the scene)', () => {
    const graphWorld = new THREE.Group();
    graphWorld.scale.setScalar(0.01);
    graphWorld.position.set(0, -0.5, -1);
    new PieceTable(graphWorld).show([accountPiece()]);
    graphWorld.updateMatrixWorld(true);

    const worldScale = new THREE.Vector3();
    graphWorld.children[0]!.getWorldScale(worldScale);
    expect(worldScale.x).toBeCloseTo(0.01, 6);
  });

  test('graph content is built into graphWorld, so cleanup and VR transforms apply to it', () => {
    const panel = readFileSync('frontend/src/lib/view/panels/graph3d/Graph3DPanel.svelte', 'utf8');
    const builders = [
      'frontend/src/lib/network3d/AccountBarRenderer.ts',
      'frontend/src/lib/view/panels/graph3d/graph3d-visuals.ts',
      'frontend/src/lib/view/panels/graph3d/presentation/graph3d-debts.ts',
      'frontend/src/lib/view/panels/graph3d/table/graph3d-depository.ts',
      'frontend/src/lib/view/panels/graph3d/table/graph3d-pieces.ts',
      'frontend/src/lib/view/panels/graph3d/table/graph3d-table.ts',
    ];

    // The builders take no scene at all: everything lands in graphWorld.
    for (const source of builders.map((path) => readFileSync(path, 'utf8'))) {
      expect(source).not.toMatch(/\bscene\.\w+\(/); // no scene.add(...) / scene.remove(...)
      expect(source).not.toMatch(/\bscene\s*:/); // no `scene:` option or parameter
    }
    expect(panel).toContain('pieces = new PieceTable(graphWorld);');

    // `scene.add` in the panel is only ever the world group, lights and head-locked XR nodes.
    const sceneAdds = panel.match(/scene\.add\(([^)]*)\)/g) ?? [];
    expect(sceneAdds.length).toBeGreaterThan(0);
    for (const call of sceneAdds) {
      expect(call).toMatch(/graphWorld|Light|controller|mesh/);
    }
  });

  test('grid honours the configured size and divisions', () => {
    const vertexCount = (grid: THREE.GridHelper) => grid.geometry.getAttribute('position').count;

    // A final block darkens the grid and lets go of it, so an idle stage draws nothing.
    expect(gridPulse(0)).toBe(0.6);
    expect(gridPulse(500)).toBeLessThan(gridPulse(100));
    expect([gridPulse(2000), gridPulse(Infinity)]).toEqual([0, 0]);

    // Regression: size/divisions were hardcoded to (2000, 3), so both Settings sliders
    // rebuilt an identical grid and looked broken.
    expect(vertexCount(createGraphGrid('#ffffff', 0.4, 2000, 3))).toBe(16);
    expect(vertexCount(createGraphGrid('#ffffff', 0.4, 2000, 40))).toBe(164);

    const grid = createGraphGrid('#00ff41', 0.25, 300, 12);
    expect(grid.material.opacity).toBe(0.25);
    expect(grid.material.transparent).toBe(true);
    expect(vertexCount(grid)).toBe(52);

    // Divisions below 1 would produce a degenerate grid.
    expect(vertexCount(createGraphGrid('#ffffff', 0.4, 2000, 0))).toBe(8);
  });

  test('derived-account conversion has a single implementation', () => {
    const view = deriveDelta(delta(500_000n), true);
    const derived = toDerivedAccountData(view);
    expect(derived.collateral).toBe(500_000);
    expect(derived.inPeerCredit).toBe(1_000_000);
    expect(() => toDerivedAccountData(null)).toThrow('DERIVED_ACCOUNT_FIELD_INVALID');
    expect(() => toDerivedAccountData({ ...view, collateral: undefined })).toThrow('DERIVED_ACCOUNT_FIELD_INVALID:collateral');

    for (const file of [
      'frontend/src/lib/network3d/AccountBarRenderer.ts',
      'frontend/src/lib/network3d/model/accountParts.ts',
      'frontend/src/lib/view/panels/graph3d/graph3d-visuals.ts',
    ]) {
      expect(readFileSync(file, 'utf8')).not.toContain('inPeerCredit: Number(');
    }
  });
});
