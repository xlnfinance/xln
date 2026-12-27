import { describe, expect, test } from 'bun:test';
import {
  keyBoundedValueChunk,
  keyCertifiedBoardPathNode,
  keyEntityContextPayload,
  keyFrame,
  keyLiveAccount,
  keyLiveAccountBranch,
  keyLiveAccountField,
  keyLiveAccountLeaf,
  keyLiveBook,
  keyLiveBookBranch,
  keyLiveBookLeaf,
  keyLiveEntity,
  keyLiveEntityBranch,
  keyLiveEntityField,
  keyLiveEntityLeaf,
  keyLiveReplicaMeta,
  keyRuntimeMachineBranch,
  keyRuntimeMachineLeaf,
  keyRuntimeOutputBody,
  keyRuntimeOutputIndex,
  keySnapshotGraph,
  keySnapshotManifest,
} from '@xln/core/node/storage/keys';
import { ENTITY_COLLECTION_NAMESPACE_TAG } from '@xln/core/node/storage/schema/entity/graph-codec';
import { ACCOUNT_TREE_NAMESPACE_TAG } from '@xln/core/node/storage/schema/account-graph-codec';
import { decodeStorageKeyLabel } from '../storage-decoder';
import {
  parentNodeIdFromBreadcrumbs,
  parseExplorerHeightParam,
  resolveQuickJumpNodeId,
  shortMerkleHash,
} from './merkle-helpers';

const ENTITY_A = `0x${'11'.repeat(32)}`;
const ENTITY_B = `0x${'22'.repeat(32)}`;
const SIGNER = `0x${'aa'.repeat(20)}`;

describe('Schema v12 storage-decoder key labels', () => {
  test('decodes every active Schema v12 prefix accurately', () => {
    expect(decodeStorageKeyLabel(Uint8Array.from([0x00]))).toBe('activity-view/head');
    const markerKey = new Uint8Array(9);
    markerKey[0] = 0x01;
    new DataView(markerKey.buffer).setBigUint64(1, 42n, false);
    expect(decodeStorageKeyLabel(markerKey)).toBe('activity-view/frame-marker/42');
    const eventKey = new Uint8Array(13);
    eventKey[0] = 0x02;
    new DataView(eventKey.buffer).setBigUint64(1, 42n, false);
    new DataView(eventKey.buffer).setUint32(9, 7, false);
    expect(decodeStorageKeyLabel(eventKey)).toBe('activity-view/frame-event/42#7');
    expect(decodeStorageKeyLabel(Uint8Array.from([0x20]))).toBe('head');
    expect(decodeStorageKeyLabel(keyFrame(42))).toBe('frame/42');
    expect(decodeStorageKeyLabel(keySnapshotManifest(100))).toBe('snapshot/manifest/100');
    expect(decodeStorageKeyLabel(keyRuntimeOutputIndex(7))).toBe('runtime-output-index/7');
    expect(decodeStorageKeyLabel(keyRuntimeOutputBody(7, 2))).toBe('runtime-output-body/7#2');
    expect(decodeStorageKeyLabel(keyEntityContextPayload(7, `${ENTITY_A}:${SIGNER}:1`, 'manifest', 0)))
      .toBe(`entity-context/7/${ENTITY_A}:${SIGNER}:1/manifest#0`);
    expect(decodeStorageKeyLabel(keyBoundedValueChunk(keyFrame(42), 3))).toBe('bounded-chunk/frame/42#3');
    expect(decodeStorageKeyLabel(keyRuntimeMachineBranch([1, 2]))).toContain('runtime-machine/branch/');
    expect(decodeStorageKeyLabel(keyRuntimeMachineLeaf(Buffer.from([0xde, 0xad])))).toBe('runtime-machine/leaf/dead');
    expect(decodeStorageKeyLabel(keyLiveEntity(ENTITY_A))).toBe(`live/entity/${ENTITY_A}`);
    expect(decodeStorageKeyLabel(keyLiveAccount(ENTITY_A, ENTITY_B))).toBe(`live/account/${ENTITY_A}/${ENTITY_B}`);
    expect(decodeStorageKeyLabel(keyLiveBook(ENTITY_A, '1/2'))).toBe(`live/book/${ENTITY_A}/1/2`);
    expect(decodeStorageKeyLabel(keyLiveAccountField(ENTITY_A, ENTITY_B, 1))).toBe(`live/account-field/${ENTITY_A}/${ENTITY_B}/state.leftEntity`);
    expect(decodeStorageKeyLabel(keyLiveEntityField(ENTITY_A, 21))).toBe(`live/entity-field/${ENTITY_A}/profile`);
    expect(decodeStorageKeyLabel(keyLiveReplicaMeta(ENTITY_A, SIGNER))).toBe(`live/replica-meta/${ENTITY_A}/${SIGNER}`);
    expect(decodeStorageKeyLabel(keyCertifiedBoardPathNode(ENTITY_A, { kind: 'leaf', key: ENTITY_B }))).toContain(`certified-board/${ENTITY_A}/leaf/`);
    expect(decodeStorageKeyLabel(keyLiveBookBranch(ENTITY_A, '1/2', 0, [3]))).toContain(`live/book-branch/${ENTITY_A}/1/2/bid/`);
    expect(decodeStorageKeyLabel(keyLiveBookLeaf(ENTITY_A, '1/2', 1, Buffer.from([0x01, 0x02])))).toBe(`live/book-leaf/${ENTITY_A}/1/2/ask/0102`);
    expect(decodeStorageKeyLabel(keySnapshotGraph(100, keyLiveBookLeaf(ENTITY_A, '1/2', 1, Buffer.from([0x01, 0x02])))))
      .toBe(`snapshot/graph/100/live/book-leaf/${ENTITY_A}/1/2/ask/0102`);
  });

  test('stays in sync with Entity and Account Patricia namespace tags', () => {
    for (const [ns, tag] of Object.entries(ENTITY_COLLECTION_NAMESPACE_TAG)) {
      expect(decodeStorageKeyLabel(keyLiveEntityBranch(ENTITY_A, tag, [0]))).toContain(`/${ns}/`);
      expect(decodeStorageKeyLabel(keyLiveEntityLeaf(ENTITY_A, tag, Buffer.from([0x01])))).toContain(`/${ns}/`);
    }
    for (const [ns, tag] of Object.entries(ACCOUNT_TREE_NAMESPACE_TAG)) {
      expect(decodeStorageKeyLabel(keyLiveAccountBranch(ENTITY_A, ENTITY_B, tag, [0]))).toContain(`/${ns}/`);
      expect(decodeStorageKeyLabel(keyLiveAccountLeaf(ENTITY_A, ENTITY_B, tag, Buffer.from([0x01])))).toContain(`/${ns}/`);
    }
  });

  test('returns null for retired 0x7e, 0x2b, and 0x2c tags', () => {
    expect(decodeStorageKeyLabel(Uint8Array.from([0x7e, 0x00, 0x01, 0x20, 0x00]))).toBeNull();
    expect(decodeStorageKeyLabel(new Uint8Array(33).fill(0x2b))).toBeNull();
    expect(decodeStorageKeyLabel(new Uint8Array(33).fill(0x2c))).toBeNull();
  });
});

describe('Merkle Explorer pure navigation helpers', () => {
  test('resolves quick jumps, parent breadcrumbs, and height URL params', () => {
    expect(resolveQuickJumpNodeId(ENTITY_A)).toBe(`entity:${ENTITY_A}`);
    expect(resolveQuickJumpNodeId(`book:${ENTITY_A}:1%2F2`)).toBe(`book:${ENTITY_A}:1%2F2`);
    expect(resolveQuickJumpNodeId('machine')).toBe('machine');
    expect(resolveQuickJumpNodeId('root-foo')).toBeNull();
    expect(resolveQuickJumpNodeId('not-a-node')).toBeNull();

    expect(parentNodeIdFromBreadcrumbs([{ nodeId: 'root', label: 'Root', kind: 'runtime-root', hash: null }])).toBeNull();
    expect(parentNodeIdFromBreadcrumbs([
      { nodeId: 'root', label: 'Root', kind: 'runtime-root', hash: null },
      { nodeId: 'entities', label: 'Entities', kind: 'section', hash: null },
      { nodeId: `entity:${ENTITY_A}`, label: '0x11…', kind: 'manifest', hash: ENTITY_B },
    ])).toBe('entities');

    expect(parseExplorerHeightParam(null)).toBeNull();
    expect(parseExplorerHeightParam('live')).toBeNull();
    expect(parseExplorerHeightParam('0')).toBeNull();
    expect(parseExplorerHeightParam('100')).toBe(100);
    expect(shortMerkleHash(ENTITY_A, 8, 4)).toBe('0x111111…1111');
    expect(shortMerkleHash(null)).toBe('—');
  });
});
