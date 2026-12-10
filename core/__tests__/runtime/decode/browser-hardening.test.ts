import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { validateBrowserVmState } from '../../../runtime/decode/browser';

const makeValidReceipt = () => ({
  transactionHash: '0x' + '11'.repeat(32),
  data: '0x',
  blockNumber: 1,
  blockHash: '0x' + '22'.repeat(32),
  from: '0x' + 'aa'.repeat(20),
  to: '0x' + 'bb'.repeat(20),
  contractAddress: null,
  status: 1,
  type: 2,
  transactionIndex: 0,
  cumulativeGasUsed: '21000',
  logsBloom: '0x00',
  logs: [
    {
      address: '0x' + 'cc'.repeat(20),
      topics: ['0x' + '33'.repeat(32)],
      data: '0x',
      blockNumber: 1,
      transactionHash: '0x' + '11'.repeat(32),
      logIndex: 0,
    },
  ],
});

const makeValidState = () => ({
  version: 1,
  chainId: 1337,
  stateRoot: '0x' + '44'.repeat(32),
  trieData: [['0x01', '0x02']],
  nonce: '0',
  entityRegistryDeploymentBlock: 0,
  chain: {
    blockHeight: 1,
    blockHash: '0x' + '22'.repeat(32),
    blockTimestamp: 1700000000,
    entityRegistryDeploymentBlock: 0,
    blockHashes: [[1, '0x' + '22'.repeat(32)]],
    blockReceiptRoots: [[1, '0x' + '55'.repeat(32)]],
    txReceipts: [['0x' + '11'.repeat(32), makeValidReceipt()]],
  },
  addresses: {
    depository: '0x' + 'dd'.repeat(20),
    entityRegistry: '0x' + 'ee'.repeat(20),
  },
});

describe('runtime/decode/browser security hardening', () => {
  it('accepts a valid BrowserVmState payload', () => {
    assert.doesNotThrow(() => validateBrowserVmState(makeValidState(), 'BVM'));
  });

  it('rejects sparse arrays in log.topics, logs, trieData, blockHashes, and tuples', () => {
    const s1 = makeValidState();
    const sparseTopics = new Array(2);
    sparseTopics[0] = '0x' + '33'.repeat(32);
    (s1.chain.txReceipts[0]![1] as ReturnType<typeof makeValidReceipt>).logs[0]!.topics = sparseTopics;
    assert.throws(() => validateBrowserVmState(s1, 'BVM'), /BVM_CHAIN_RECEIPT_0_VALUE_LOG_0_TOPICS_1_SPARSE/);

    const s2 = makeValidState();
    const sparseTrie = new Array(2);
    sparseTrie[0] = ['0x01', '0x02'];
    s2.trieData = sparseTrie;
    assert.throws(() => validateBrowserVmState(s2, 'BVM'), /BVM_TRIE_1_SPARSE/);

    const s3 = makeValidState();
    const sparseTuple = new Array(2);
    sparseTuple[0] = '0x01';
    s3.trieData = [sparseTuple];
    assert.throws(() => validateBrowserVmState(s3, 'BVM'), /BVM_TRIE_0_TUPLE/);
  });

  it('rejects negative integers in chain height, timestamp, deployment block, and blockHashes', () => {
    const sHeight = makeValidState();
    sHeight.chain.blockHeight = -1;
    assert.throws(() => validateBrowserVmState(sHeight, 'BVM'), /BVM_CHAIN_HEIGHT/);

    const sTs = makeValidState();
    sTs.chain.blockTimestamp = -5;
    assert.throws(() => validateBrowserVmState(sTs, 'BVM'), /BVM_CHAIN_TIMESTAMP/);

    const sDeploy = makeValidState();
    sDeploy.entityRegistryDeploymentBlock = -1;
    assert.throws(() => validateBrowserVmState(sDeploy, 'BVM'), /BVM_DEPLOYMENT_BLOCK/);

    const sHash = makeValidState();
    sHash.chain.blockHashes = [[-1, '0x' + '22'.repeat(32)]];
    assert.throws(() => validateBrowserVmState(sHash, 'BVM'), /BVM_CHAIN_BLOCK_HASHES_0_NUMBER/);
  });

  it('rejects negative integers in receipt blockNumber, status, type, transactionIndex, and log fields', () => {
    for (const [field, code] of [
      ['blockNumber', 'BLOCKNUMBER'],
      ['status', 'STATUS'],
      ['type', 'TYPE'],
      ['transactionIndex', 'TRANSACTIONINDEX'],
    ] as const) {
      const s = makeValidState();
      (s.chain.txReceipts[0]![1] as Record<string, unknown>)[field] = -1;
      assert.throws(() => validateBrowserVmState(s, 'BVM'), new RegExp(`BVM_CHAIN_RECEIPT_0_VALUE_${code}`));
    }

    const sLog = makeValidState();
    (sLog.chain.txReceipts[0]![1] as ReturnType<typeof makeValidReceipt>).logs[0]!.logIndex = -1;
    assert.throws(() => validateBrowserVmState(sLog, 'BVM'), /BVM_CHAIN_RECEIPT_0_VALUE_LOG_0_INDEX/);
  });

  it('ignores prototype-inherited optional fields when checking version and entityRegistryDeploymentBlock', () => {
    const s = makeValidState();
    delete (s as Record<string, unknown>)['version'];
    delete (s as Record<string, unknown>)['entityRegistryDeploymentBlock'];
    assert.doesNotThrow(() => validateBrowserVmState(s, 'BVM'));
  });
});
