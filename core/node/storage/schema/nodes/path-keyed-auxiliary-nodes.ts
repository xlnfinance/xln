import type { CertifiedBoardPatriciaNode } from '../../../../types/entity-board-registry';
import {
  EMPTY_CERTIFIED_BOARD_ROOT,
  hashCertifiedBoardNode,
} from '../../../../jurisdiction/machine/board-registry';
import {
  walkBinaryPatricia,
  type BinaryPatriciaNode,
  type BinaryPatriciaPath,
} from '../../../../protocol/state/binary-patricia';
import { encodeBuffer } from '../../codec/codec';
import { keyCertifiedBoardPathNode } from '../../keys';

export type PersistedPathNode<T> = Readonly<{
  version: 1;
  hash: string;
  node: T;
}>;

export type AuxiliaryTreeOwner = Readonly<{
  entityId: string;
  certifiedBoardRoot?: string;
}>;

type AuxiliaryRow = Readonly<{ key: Buffer; value: Buffer }>;

const putUnique = (
  rows: Map<string, Readonly<{ key: Buffer; value: Buffer }>>,
  key: Buffer,
  value: Buffer,
  code: string,
): void => {
  const keyHex = key.toString('hex');
  const previous = rows.get(keyHex);
  if (previous && !previous.value.equals(value)) {
    throw new Error(`${code}_PATH_COLLISION:${keyHex}`);
  }
  rows.set(keyHex, { key, value });
};

const projectTree = <TNode extends BinaryPatriciaNode>(options: {
  root: string;
  store: ReadonlyMap<string, TNode>;
  hashNode: (node: TNode) => string;
  keyForPath: (path: BinaryPatriciaPath) => Buffer;
  rows: Map<string, Readonly<{ key: Buffer; value: Buffer }>>;
  reached: Set<string>;
  code: string;
}): void => {
  walkBinaryPatricia({
    root: options.root,
    nodes: options.store,
    hashNode: options.hashNode,
    code: options.code,
    onNode: (hash, node, path) => {
      options.reached.add(hash);
      const value = encodeBuffer({ version: 1, hash, node } satisfies PersistedPathNode<TNode>);
      putUnique(options.rows, options.keyForPath(path), value, options.code);
    },
  });
};

const registerRoot = (
  roots: Map<string, string>,
  owner: string,
  root: string,
  code: string,
): void => {
  const previous = roots.get(owner);
  if (previous && previous !== root) {
    throw new Error(`${code}_OWNER_ROOT_CONFLICT:${owner}:${previous}:${root}`);
  }
  roots.set(owner, root);
};

/**
 * Project every live certified-board Patricia tree into permanent owner/path rows.
 * Digests remain in values so the committed root authenticates bytes, but a
 * digest can never select a physical row or make storage grow by path-copy.
 */
export const preparePathKeyedAuxiliaryRows = (options: {
  owners: readonly AuxiliaryTreeOwner[];
  certifiedBoardStore: ReadonlyMap<string, CertifiedBoardPatriciaNode>;
  rejectUnreachable?: boolean;
}): readonly AuxiliaryRow[] => {
  const rows = new Map<string, AuxiliaryRow>();
  const roots = new Map<string, string>();
  const reached = new Set<string>();
  for (const owner of options.owners) {
    if (owner.certifiedBoardRoot && owner.certifiedBoardRoot !== EMPTY_CERTIFIED_BOARD_ROOT) {
      registerRoot(roots, owner.entityId.toLowerCase(), owner.certifiedBoardRoot, 'CERTIFIED_BOARD_PATH');
    }
  }
  for (const [entityId, root] of roots) {
    projectTree({
      root,
      store: options.certifiedBoardStore,
      hashNode: hashCertifiedBoardNode,
      keyForPath: path => keyCertifiedBoardPathNode(entityId, path),
      rows,
      reached,
      code: 'CERTIFIED_BOARD_PATH_NODE',
    });
  }
  if (options.rejectUnreachable) {
    const unreachable = [...options.certifiedBoardStore.keys()].find(hash => !reached.has(hash));
    if (unreachable !== undefined) throw new Error(`CERTIFIED_BOARD_PATH_UNREACHABLE:${unreachable}`);
  }
  return [...rows.values()].sort((left, right) => Buffer.compare(left.key, right.key));
};
