import { describe, expect, test } from 'bun:test';
import * as THREE from '../../../../frontend/node_modules/three';

import { placeLabels, standLabels, type GraphLabel, type GraphSolid, type LabelView, type SizedLabel, type StageWindow } from '../../../../frontend/src/lib/network3d/model/graphLabels';
import {
  advanceCameraTween, aimAtWindow, frameTable, LENS_DEGREES, sameShot, tableSide, viewDirection, type CameraShot,
} from '../../../../frontend/src/lib/view/panels/graph3d/presentation/graph3d-director';

const canvas = { width: 1440, height: 900 };
const free: StageWindow = { left: 0, top: 60, right: 1440, bottom: 700 };
const noRoom: StageWindow = { left: 0, top: 0, right: 0, bottom: 0 };
const corners = (x: number, y: number, size: number): THREE.Vector3[] => [-1, 1].flatMap((dx) => [-1, 1].flatMap((dy) => [0, 1].map((z) => (
  new THREE.Vector3(x + dx * size, y + dy * size, z * size)
))));

const cameraAt = (shot: CameraShot, size = canvas, window = free): THREE.PerspectiveCamera => {
  const camera = new THREE.PerspectiveCamera(shot.fov, 1, 1, 20_000);
  camera.up.set(0, 0, 1);
  camera.position.copy(shot.position);
  camera.lookAt(shot.target);
  aimAtWindow(camera, size, window);
  camera.updateMatrixWorld();
  return camera;
};
const onScreen = (point: THREE.Vector3, camera: THREE.PerspectiveCamera, size = canvas) => {
  const seen = point.clone().project(camera);
  return { x: ((seen.x + 1) / 2) * size.width, y: ((1 - seen.y) / 2) * size.height };
};

describe('the camera', () => {
  const near = [...corners(-20, 0, 5), ...corners(20, 0, 5)];
  const front = viewDirection({ turned: false });

  test('the subject fills the free part of the stage, with the room its words need', () => {
    const room = { left: 20, top: 70, right: 20, bottom: 50 };
    const shot = frameTable({ inside: near, around: [] }, LENS_DEGREES, front, canvas, free, room)!;
    const seen = near.map((point) => onScreen(point, cameraAt(shot)));
    const [left, right] = [Math.min(...seen.map(({ x }) => x)), Math.max(...seen.map(({ x }) => x))];
    const [top, bottom] = [Math.min(...seen.map(({ y }) => y)), Math.max(...seen.map(({ y }) => y))];
    expect(left).toBeGreaterThanOrEqual(free.left + room.left - 1);
    expect(right).toBeLessThanOrEqual(free.right - room.right + 1);
    expect(top).toBeGreaterThanOrEqual(free.top + room.top - 1);
    expect(bottom).toBeLessThanOrEqual(free.bottom - room.bottom + 1);
    // One of the two directions is used to the last pixel.
    expect(Math.min(free.right - free.left - 40 - (right - left), free.bottom - free.top - 120 - (bottom - top))).toBeLessThan(2);
  });

  test('what stands around the subject never pushes it out of the picture or further away', () => {
    const alone = frameTable({ inside: near, around: [] }, LENS_DEGREES, front, canvas, free, noRoom)!;
    const withBoxes = frameTable({ inside: near, around: corners(0, 60, 30) }, LENS_DEGREES, front, canvas, free, noRoom)!;
    expect(withBoxes.position.distanceTo(withBoxes.target)).toBeLessThan(alone.position.distanceTo(alone.target) * 1.03);
    for (const point of near) {
      const { x, y } = onScreen(point, cameraAt(withBoxes));
      expect(x).toBeGreaterThanOrEqual(free.left - 1);
      expect(x).toBeLessThanOrEqual(free.right + 1);
      expect(y).toBeGreaterThanOrEqual(free.top - 1);
      expect(y).toBeLessThanOrEqual(free.bottom + 1);
    }
  });

  test('on an upright screen a wide network is seen from its end; a tall one is not turned', () => {
    const line = [new THREE.Vector3(-40, 0, 0), new THREE.Vector3(40, 0, 0)];
    expect(tableSide(line, 390 / 844)).toEqual({ turned: true });
    expect(tableSide(line, 1440 / 900)).toEqual({ turned: false });
    expect(tableSide(line.map(({ x }) => new THREE.Vector3(0, x, 0)), 390 / 844)).toEqual({ turned: false });
  });

  test('one move lands exactly on its shot and an equal shot is no reason to move', () => {
    const [from, to] = [
      frameTable({ inside: near, around: [] }, LENS_DEGREES, front, canvas, free, noRoom)!,
      frameTable({ inside: corners(20, 0, 5), around: [] }, LENS_DEGREES, front, canvas, free, noRoom)!,
    ];
    const [camera, target] = [cameraAt(from), from.target.clone()];
    const tween = { from, to, startMs: 1_000, durationMs: 600 };
    expect(advanceCameraTween(tween, 1_300, camera, target)).toBe(false);
    expect(advanceCameraTween(tween, 1_600, camera, target)).toBe(true);
    expect(camera.position.distanceTo(to.position)).toBeLessThan(1e-9);
    expect(target.distanceTo(to.target)).toBeLessThan(1e-9);
    expect(sameShot(from, to)).toBe(false);
    expect(sameShot(to, { ...to, position: to.position.clone().addScalar(1e-3) })).toBe(true);
  });
});

describe('the words on the model', () => {
  const shot = frameTable({ inside: corners(0, 0, 30), around: [] }, LENS_DEGREES, viewDirection({ turned: false }), canvas, free, { left: 40, top: 40, right: 40, bottom: 40 })!;
  const view = (fields: Partial<LabelView> = {}): LabelView => ({
    camera: cameraAt(shot), ...canvas, pixelRatio: 2, window: free, beside: 1, solids: [], flying: false, ...fields,
  });
  const label = (id: string, x: number, fields: Partial<GraphLabel> = {}): SizedLabel => ({
    width: 110, height: 42,
    label: { id, lines: [], anchor: new THREE.Vector3(x, 0, 0), clear: 2, place: 'front', along: new THREE.Vector3(1, 0, 0), rank: 1, ...fields },
  });
  type Rect = { left: number; top: number; right: number; bottom: number };
  const touch = (a: Rect, b: Rect) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  const solid = (id: string, x: number, y: number, size: number): GraphSolid => ({ id, corners: corners(x, y, size) });

  test('no two labels touch, none leaves the free part of the stage, and a crowd is thinned from the lowest rank', () => {
    const crowd = Array.from({ length: 40 }, (_, index) => label(`l${index}`, (index % 8) - 4, { rank: index < 3 ? 0 : 1 }));
    const places = placeLabels(crowd, view());
    const rects = [...places.values()].map(({ rect }) => rect);
    expect(rects.length).toBeGreaterThan(5);
    expect(rects.length).toBeLessThan(40);
    rects.forEach((a, index) => {
      expect(rects.slice(index + 1).some((b) => touch(a, b))).toBe(false);
      expect(a.left >= free.left && a.right <= free.right && a.top >= free.top && a.bottom <= free.bottom).toBe(true);
    });
    for (const id of ['l0', 'l1', 'l2']) expect(places.has(id)).toBe(true);
  });

  test('words keep off every piece but their own', () => {
    const solids = [solid('mine', 0, 0, 3), solid('other', 0, -8, 4)];
    const places = placeLabels([label('about-mine', 0, { solid: 'mine', clear: 0 })], view({ solids }));
    const { rect } = places.get('about-mine')!;
    const other = solids[1]!.corners.map((corner) => onScreen(corner, cameraAt(shot)));
    const around = { left: Math.min(...other.map(({ x }) => x)), right: Math.max(...other.map(({ x }) => x)), top: Math.min(...other.map(({ y }) => y)), bottom: Math.max(...other.map(({ y }) => y)) };
    expect(touch(rect, around)).toBe(false);
  });

  test('crowded words cross to the other side, then over what the step leaves pale, and only then go missing', () => {
    const shut = (pale: boolean) => [solid('front', 0, -31, 30), solid('back', 0, 31, 30)].map(({ id, corners }) => ({ id, pale, corners: corners.map(({ x, y }) => new THREE.Vector3(x, y, 0)) }));
    const [oneSide, either] = [label('word', 0, { clear: 0 }), label('word', 0, { clear: 0, bothSides: true })];
    const front = shut(false).slice(0, 1);
    expect(placeLabels([oneSide], view({ solids: front })).size).toBe(0);
    const crossed = placeLabels([either], view({ solids: front })).get('word')!;
    expect(crossed.rect.bottom).toBeLessThan(crossed.at.y);
    expect(placeLabels([either], view({ solids: shut(true) })).size).toBe(1);
    const crowdedOut = new Set<string>();
    expect(placeLabels([either], view({ solids: shut(false) }), crowdedOut).size).toBe(0);
    expect([...crowdedOut]).toEqual(['word']);
  });

  test('words that move away from their place do not wander over their own piece', () => {
    // Regression: "unused credit 10,000" was written across the green money of the same account.
    const flat = (id: string, x: number, y: number, size: number): GraphSolid => ({ id, corners: corners(x, y, size).map((corner) => corner.setZ(0)) });
    const own = flat('mine', 0, 14, 13);
    const word = [label('word', 0, { clear: 0, bothSides: true, solid: 'mine' })];
    const rect = placeLabels(word, view({ solids: [own, flat('front', 0, -31, 30)] })).get('word')?.rect;
    const seen = own.corners.map((corner) => onScreen(corner, cameraAt(shot)));
    const around = { left: Math.min(...seen.map(({ x }) => x)), right: Math.max(...seen.map(({ x }) => x)), top: Math.min(...seen.map(({ y }) => y)), bottom: Math.max(...seen.map(({ y }) => y)) };
    expect(rect === undefined || !touch(rect, around)).toBe(true);
  });

  test('a name stands on its piece when it fits, and before it when it does not', () => {
    const wide = placeLabels([label('bank', 0, { on: true, clear: 12 })], view()).get('bank')!;
    expect((wide.rect.top + wide.rect.bottom) / 2).toBeCloseTo(wide.at.y, 0);
    const narrow = placeLabels([label('bank', 0, { on: true, clear: 1 })], view()).get('bank')!;
    expect(narrow.rect.top).toBeGreaterThan(narrow.at.y);
    // Regression: seen from a corner, the compartment behind a bank took the name off the bank itself.
    const behind = [solid('compartment', 0, 0, 20)];
    expect(placeLabels([label('bank', 0, { on: true, clear: 12, solid: 'mine' })], view({ solids: behind })).get('bank')!.rect).toEqual(wide.rect);
  });

  test('what is out of the picture is not named, and a stand-in speaks only when the other could not', () => {
    // Regression: the Depository sign was pushed onto the account when its plate left the close-up.
    expect(placeLabels([label('far', 500)], view()).size).toBe(0);
    const pair = (x: number) => [label('beyond', x, { rank: 0 }), label('before', 0, { rank: 0.5, insteadOf: 'beyond' })];
    expect([...placeLabels(pair(5), view()).keys()]).toEqual(['beyond']);
    expect([...placeLabels(pair(500), view()).keys()]).toEqual(['before']);
  });

  test('while the camera flies only names stay', () => {
    const labels = [label('name', -10, { rank: 0 }), label('amount', 10)];
    expect([...placeLabels(labels, view({ flying: true })).keys()]).toEqual(['name']);
    expect(placeLabels(labels, view()).size).toBe(2);
  });

  test('in a room words that would touch stand above each other, the rest right above their pieces', () => {
    const unitsPerPixel = 0.1; // 11 units wide, 4.2 high
    const feet = standLabels([label('a', 0), label('b', 6), label('c', 12), label('alone', 60)], unitsPerPixel);
    expect([...feet]).toEqual([['a', 2], ['b', 2 + 4.2], ['c', 2], ['alone', 2]]);
    expect(standLabels([label('a', 0), label('b', 3), label('c', 6)], unitsPerPixel).get('c')).toBeCloseTo(2 + 4.2 * 2, 9);
  });
});
