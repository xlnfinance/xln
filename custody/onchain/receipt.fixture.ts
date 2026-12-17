import { Bloom } from '@ethereumjs/vm';
import { computeAddress, encodeRlp, getBytes, hexlify, id, SigningKey, toQuantity, ZeroHash } from 'ethers';
import { emptyEntityAccountMap } from '../../core/__tests__/helpers/entity-account-map';
import { sealedHeader } from '../../core/__tests__/helpers/jurisdiction/sealed-header';
import type { EntityState } from '../../core/entity/types';
import { XLNC_CHAIN_ID, XLNC_GAS_LIMIT } from '../../core/jurisdiction/adapter/chain-ids';
import {
  ethereumHeaderHash,
  jurisdictionHeaderHash,
} from '../../core/jurisdiction/adapter/rpc/state-anchor/rpc-header-hash';
import { advanceCertifiedBoardFinality } from '../../core/jurisdiction/machine/board-registry';
import { getJurisdictionStackId } from '../../core/jurisdiction/machine/jurisdiction-stack';
import {
  computeCanonicalReceiptsRoot,
  createCanonicalReceiptProofs,
} from '../../core/jurisdiction/machine/receipt-codec';
import { Depository__factory } from '../../jurisdictions/typechain-types/factories/Depository.sol/Depository__factory';
import type { HankoReceiptEvidence } from './receipt';

type Input = {
  issuer: string;
  batchHash: string;
  nonce: bigint;
  chainId: number;
  depository: string;
  height: number;
  observerEntityId?: string;
  timestamp?: number;
  entityRegistryAddress?: string;
  state?: EntityState;
  status?: number;
  type?: number;
  emitter?: string;
};

export function createReceiptObserver(entityId = id('custody-observer')): EntityState {
  const signer = '0x' + '91'.repeat(20);
  return {
    entityId,
    height: 1,
    timestamp: 0,
    nonces: new Map(),
    proposals: new Map(),
    reserves: new Map(),
    config: { mode: 'proposer-based', validators: [signer], shares: { [signer]: 1n }, threshold: 1n },
    accounts: emptyEntityAccountMap(entityId),
    lastFinalizedJHeight: 0,
    entityEncryptionPublicKey: SigningKey.computePublicKey(id('custody-observer-test')),
    profile: { name: 'Custody', isHub: false, avatar: '', bio: '', website: '' },
    paybook: { entries: new Map(), feesEarned: 0n },
  };
}

export async function hankoReceiptFixture(input: Input): Promise<[EntityState, HankoReceiptEvidence]> {
  const { issuer, batchHash, nonce, chainId, depository, height } = input;
  const abi = Depository__factory.createInterface();
  const receipt = {
    transactionIndex: 0,
    type: input.type ?? 2,
    status: input.status ?? 1,
    cumulativeGasUsed: 100_000,
    logsBloom: '',
    logs: [
      { address: depository, ...abi.encodeEventLog(abi.getEvent('ReserveUpdated'), [issuer, 1n, 10n]) },
      {
        address: input.emitter ?? depository,
        ...abi.encodeEventLog(abi.getEvent('HankoBatchProcessed'), [issuer, batchHash, nonce]),
      },
    ],
  };
  const bloom = new Bloom();
  for (const log of receipt.logs) for (const value of [log.address, ...log.topics]) bloom.add(getBytes(value));
  receipt.logsBloom = hexlify(bloom.bitvector);
  const receiptsRoot = await computeCanonicalReceiptsRoot([receipt]);
  const proof = (await createCanonicalReceiptProofs([receipt], receiptsRoot)).get(0);
  if (!proof) throw new Error('MISSING_TEST_RECEIPT');
  const header = sealedHeader({
    number: height,
    parentHash: id('custody-parent'),
    stateRoot: id('custody-state'),
    receiptsRoot,
  });
  header['logsBloom'] = receipt.logsBloom;
  header['gasUsed'] = toQuantity(receipt.cumulativeGasUsed);
  header['timestamp'] = toQuantity(input.timestamp ?? height);
  if (chainId === XLNC_CHAIN_ID) {
    const keys = [1, 2, 3, 4].map(i => new SigningKey(id('receipt-test-qbft-' + i)));
    const validators = keys.map(key => computeAddress(key.publicKey).toLowerCase());
    const extra = (seals: string[]) => encodeRlp([ZeroHash, validators, [], '0x', seals]);
    header['gasLimit'] = toQuantity(XLNC_GAS_LIMIT);
    header['mixHash'] = '0x63746963616c2062797a616e74696e65206661756c7420746f6c6572616e6365';
    header['extraData'] = extra([]);
    const digest = ethereumHeaderHash(header);
    header['extraData'] = extra(keys.slice(0, 3).map(key => key.sign(digest).serialized));
  }
  header.hash = jurisdictionHeaderHash(header, chainId);
  const state = input.state ?? createReceiptObserver(input.observerEntityId);
  const registry =
    input.entityRegistryAddress ?? state.config.jurisdiction?.entityRegistryAddress ?? '0x' + 'ab'.repeat(20);
  const jurisdiction = {
    address: 'browservm://',
    name: 'custody',
    chainId,
    depositoryAddress: depository,
    entityRegistryAddress: registry,
  };
  state.config.jurisdiction = jurisdiction;
  const eventHistoryRoot = id('custody-events');
  state.lastFinalizedJHeight = height;
  state.jHistoryFinality = {
    jurisdictionRef: getJurisdictionStackId(jurisdiction),
    baseHeight: 0,
    finalizedThroughHeight: height,
    tipBlockHash: header.hash,
    eventHistoryRoot,
    proposerSignerId: state.config.validators[0] ?? '',
    proposerSignature: '0x',
    entityHeight: 1,
  };
  state.certifiedBoardState = advanceCertifiedBoardFinality(
    state.certifiedBoardState,
    jurisdiction,
    height,
    header.hash,
    eventHistoryRoot,
  );
  return [state, { header, proof: { ...proof, receiptLogIndex: 1 } }];
}
