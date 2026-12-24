import type {
  MergedRuntimeGraph,
  RuntimeGraphPosition,
} from './runtimeGraphProjection';

export type RuntimeGraphPositionSource = 'user' | 'runtime' | 'layout';
export type RuntimeGraphPlacedNode = {
  entityId: string;
  position: RuntimeGraphPosition;
  source: RuntimeGraphPositionSource;
};

export type RuntimeGraphLayoutCache = Readonly<{
  signature: string;
  positions: ReadonlyMap<string, RuntimeGraphPlacedNode>;
}>;

/** Banks stand on a table, so the forces between them work in its plane. */
type TablePoint = { x: number; y: number };
type MutablePoint = TablePoint & { fixed: boolean };

export const connectedRuntimeGraphEntityIds = (graph: MergedRuntimeGraph): Set<string> => {
  const nodeIds = new Set(graph.nodes.map((node) => node.entityId));
  const connected = new Set<string>();
  for (const account of graph.accounts) {
    const { leftEntityId, rightEntityId } = account.selected;
    if (!nodeIds.has(leftEntityId) || !nodeIds.has(rightEntityId)) continue;
    connected.add(leftEntityId);
    connected.add(rightEntityId);
  }
  return connected;
};

const hashText = (value: string): number => {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
};

const initialPoint = (entityId: string, index: number, isHub: boolean): MutablePoint => {
  const hash = hashText(entityId);
  const angle = (index * 2.399963229728653) + ((hash % 360) * Math.PI / 180);
  const radius = isHub ? 10 : 28 + (hash % 13);
  return { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius, fixed: false };
};

const finitePosition = (position: RuntimeGraphPosition | null | undefined): RuntimeGraphPosition | null => {
  if (!position) return null;
  if (![position.x, position.y, position.z].every(Number.isFinite)) return null;
  return { ...position };
};

export const runtimeGraphLayoutSignature = (
  graph: MergedRuntimeGraph,
  userPositions: ReadonlyMap<string, RuntimeGraphPosition> = new Map(),
): string => JSON.stringify([
  [...graph.nodes]
    .sort((left, right) => left.entityId.localeCompare(right.entityId))
    .map((node) => [
      node.entityId,
      node.selected.isHub,
      finitePosition(node.selected.position),
      finitePosition(userPositions.get(node.entityId)),
    ]),
  graph.accounts
    .map((account): [string, string] => [account.selected.leftEntityId, account.selected.rightEntityId])
    .sort(([leftA, rightA], [leftB, rightB]) =>
      leftA.localeCompare(leftB) || rightA.localeCompare(rightB)),
]);

const separation = (leftId: string, rightId: string): TablePoint => {
  const angle = (hashText(`${leftId}:${rightId}`) % 360) * Math.PI / 180;
  return { x: Math.cos(angle), y: Math.sin(angle) };
};

const applyRepulsion = (
  ids: string[],
  points: Map<string, MutablePoint>,
  displacement: Map<string, TablePoint>,
  strength: number,
): void => {
  for (let leftIndex = 0; leftIndex < ids.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < ids.length; rightIndex += 1) {
      const leftId = ids[leftIndex]!;
      const rightId = ids[rightIndex]!;
      const left = points.get(leftId)!;
      const right = points.get(rightId)!;
      let dx = left.x - right.x;
      let dy = left.y - right.y;
      let distanceSquared = dx * dx + dy * dy;
      if (distanceSquared < 0.0001) {
        ({ x: dx, y: dy } = separation(leftId, rightId));
        distanceSquared = dx * dx + dy * dy;
      }
      const distance = Math.sqrt(distanceSquared);
      const force = strength / distanceSquared;
      const x = dx / distance * force;
      const y = dy / distance * force;
      const leftMove = displacement.get(leftId)!;
      const rightMove = displacement.get(rightId)!;
      leftMove.x += x; leftMove.y += y;
      rightMove.x -= x; rightMove.y -= y;
    }
  }
};

const applyAttraction = (
  graph: MergedRuntimeGraph,
  points: Map<string, MutablePoint>,
  displacement: Map<string, TablePoint>,
): void => {
  for (const edge of graph.accounts) {
    const left = points.get(edge.selected.leftEntityId);
    const right = points.get(edge.selected.rightEntityId);
    if (!left || !right) continue;
    const dx = right.x - left.x;
    const dy = right.y - left.y;
    const distance = Math.max(0.01, Math.sqrt(dx * dx + dy * dy));
    const force = Math.max(0, distance - 14) * 0.035;
    const x = dx / distance * force;
    const y = dy / distance * force;
    const leftMove = displacement.get(edge.selected.leftEntityId)!;
    const rightMove = displacement.get(edge.selected.rightEntityId)!;
    leftMove.x += x; leftMove.y += y;
    rightMove.x -= x; rightMove.y -= y;
  }
};

const integrate = (
  ids: string[],
  points: Map<string, MutablePoint>,
  displacement: Map<string, TablePoint>,
  temperature: number,
): void => {
  for (const entityId of ids) {
    const point = points.get(entityId)!;
    if (point.fixed) continue;
    const move = displacement.get(entityId)!;
    const length = Math.max(0.0001, Math.sqrt(move.x * move.x + move.y * move.y));
    const scale = Math.min(length, temperature) / length;
    point.x += move.x * scale;
    point.y += move.y * scale;
  }
};

export const layoutRuntimeGraph = (
  graph: MergedRuntimeGraph,
  userPositions: ReadonlyMap<string, RuntimeGraphPosition> = new Map(),
): Map<string, RuntimeGraphPlacedNode> => {
  const nodes = [...graph.nodes].sort((left, right) => left.entityId.localeCompare(right.entityId));
  const ids = nodes.map((node) => node.entityId);
  const points = new Map<string, MutablePoint>();
  nodes.forEach((node, index) => {
    const fixed = finitePosition(userPositions.get(node.entityId)) ?? finitePosition(node.selected.position);
    points.set(node.entityId, fixed ? { x: fixed.x, y: fixed.y, fixed: true } : initialPoint(node.entityId, index, node.selected.isHub));
  });
  let temperature = 8;
  for (let iteration = 0; iteration < 90; iteration += 1) {
    const displacement = new Map(ids.map((entityId) => [entityId, { x: 0, y: 0 }]));
    applyRepulsion(ids, points, displacement, 180);
    applyAttraction(graph, points, displacement);
    integrate(ids, points, displacement, temperature);
    temperature *= 0.94;
  }
  return new Map(nodes.map((node) => {
    const user = finitePosition(userPositions.get(node.entityId));
    const runtime = finitePosition(node.selected.position);
    const point = points.get(node.entityId)!;
    return [node.entityId, {
      entityId: node.entityId,
      position: user ?? runtime ?? { x: point.x, y: point.y, z: 0 },
      source: user ? 'user' : runtime ? 'runtime' : 'layout',
    }];
  }));
};

export const resolveRuntimeGraphLayout = (
  graph: MergedRuntimeGraph,
  userPositions: ReadonlyMap<string, RuntimeGraphPosition> = new Map(),
  previous: RuntimeGraphLayoutCache | null = null,
): RuntimeGraphLayoutCache => {
  const signature = runtimeGraphLayoutSignature(graph, userPositions);
  if (previous?.signature === signature) return previous;
  return { signature, positions: layoutRuntimeGraph(graph, userPositions) };
};
