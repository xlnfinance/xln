/** Bitwise 256-bit Patricia key traversal shared across Merkle registries. */

export const binaryPatriciaKeyBit = (key: string, bit: number): 0 | 1 => {
  const offset = 2 + Math.floor(bit / 8) * 2;
  const byte = Number.parseInt(key.slice(offset, offset + 2), 16);
  return ((byte >> (7 - (bit % 8))) & 1) as 0 | 1;
};

export type BinaryPatriciaNode =
  | Readonly<{ type: 'leaf'; key: string }>
  | Readonly<{ type: 'branch'; bit: number; left: string; right: string }>;

export type BinaryPatriciaPath =
  | Readonly<{ kind: 'leaf'; key: string }>
  | Readonly<{ kind: 'branch'; bit: number; representativeKey: string }>;

/** Visit every node under a root, children first, after checking its hash, bit order and direction. */
export const walkBinaryPatricia = <TNode extends BinaryPatriciaNode>(options: Readonly<{
  root: string;
  nodes: ReadonlyMap<string, TNode>;
  hashNode: (node: TNode) => string;
  onNode: (hash: string, node: TNode, path: BinaryPatriciaPath) => void;
  code: string;
}>): void => {
  const { nodes, hashNode, onNode, code } = options;
  const open = new Set<string>();
  const visit = (hash: string, previousBit: number): string => {
    if (open.has(hash)) throw new Error(`${code}_CYCLE:${hash}`);
    const node = nodes.get(hash);
    if (!node) throw new Error(`${code}_MISSING:${hash}`);
    const actual = hashNode(node);
    if (actual !== hash) throw new Error(`${code}_CORRUPT:${hash}:${actual}`);
    if (node.type === 'leaf') {
      onNode(hash, node, { kind: 'leaf', key: node.key });
      return node.key;
    }
    const { bit } = node;
    if (!Number.isSafeInteger(bit) || bit <= previousBit || bit > 255) {
      throw new Error(`${code}_BRANCH_ORDER_INVALID:${previousBit}:${String(bit)}`);
    }
    open.add(hash);
    const representativeKey = visit(node.left, bit);
    const rightKey = visit(node.right, bit);
    open.delete(hash);
    if (binaryPatriciaKeyBit(representativeKey, bit) !== 0 || binaryPatriciaKeyBit(rightKey, bit) !== 1) {
      throw new Error(`${code}_BRANCH_DIRECTION_INVALID:${bit}`);
    }
    onNode(hash, node, { kind: 'branch', bit, representativeKey });
    return representativeKey;
  };
  visit(options.root, -1);
};

export const firstDifferentBinaryPatriciaBit = (left: string, right: string): number => {
  for (let bit = 0; bit < 256; bit += 1) {
    if (binaryPatriciaKeyBit(left, bit) !== binaryPatriciaKeyBit(right, bit)) return bit;
  }
  return -1;
};
