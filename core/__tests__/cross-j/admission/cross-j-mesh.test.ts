import { expect, test } from 'bun:test';
import { join } from 'node:path';

import { executeMesh, executeMeshVector, MESHES } from '../../../../rscore/fixtures/cross-j-mesh/mesh';
import { safeStringify } from '../../../protocol/serialization';

test('orders between several networks take the stored frames', async () => {
  const stored = await Bun.file(join(import.meta.dir, '../../../../rscore/fixtures/cross-j-mesh/mesh-v1.json')).text();
  expect(`${safeStringify(await executeMeshVector(), 1)}\n`).toBe(stored);
}, 30_000);

test.each(MESHES)('$name: each order opens once, also in a Hub that starts again', async mesh => {
  const { frames } = await executeMesh(mesh, { replay: true });
  const opened = frames.flatMap(({ entityFrames }) => entityFrames.flatMap(({ events }) => events))
    .flatMap(event => /Cross-j swap (\S+) paired source and target/.exec(event)?.[1] ?? []);
  expect(opened.sort()).toEqual(mesh.steps.flatMap(({ place = [] }) => place.map(({ id }) => id)).sort());
}, 30_000);
