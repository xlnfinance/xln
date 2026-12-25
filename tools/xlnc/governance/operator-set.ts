/** Snapshot only. A board Hanko is neither a QBFT commit nor an escrow receipt. */
import {
  AbiCoder,
  computeAddress,
  getAddress,
  id,
  isHexString,
  keccak256,
  toQuantity,
  ZeroAddress,
  ZeroHash,
} from 'ethers';
import { safeParse, safeStringify } from '../../../core/protocol/serialization';
import { EntityRegistry__factory, type EntityRegistry } from '../../../jurisdictions/typechain-types';
import { validatorProviders } from '../deploy';
import { agreedBlock } from '../deployment-evidence';
import { CHAIN_ID, generatorConfig, VALIDATOR_COUNT, XLNC } from '../network';
import { fields, header, requireFact, votedHead } from '../sync/catch-up-proof';
import { readVerifiedDeployment } from '../reserve-payments/tokens';

const domain = id('XLNC_QBFT_OPERATOR_BINDING_V1');
const abi = AbiCoder.defaultAbiCoder();
type Mode = 'prepare' | 'verify';
type Snapshot = { genesisHash: string; height: number; epoch: number; validators: string[] };

function keys(raw: unknown) {
  requireFact(Array.isArray(raw) && raw.length === VALIDATOR_COUNT, 'VALIDATOR_COUNT');
  const result = raw
    .map((v: unknown) => {
      requireFact(isHexString(v, 20) && v !== ZeroAddress, 'VALIDATOR_KEY');
      return getAddress(v).toLowerCase();
    })
    .sort();
  requireFact(new Set(result).size === VALIDATOR_COUNT, 'DUPLICATE_VALIDATOR');
  return result;
}

export async function boardBindings(registry: EntityRegistry, snapshot: Snapshot, raw: unknown, mode: Mode) {
  requireFact(Array.isArray(raw) && raw.length === VALIDATOR_COUNT, 'OPERATOR_COUNT');
  const operators = raw
    .map((row: unknown) => {
      const { entityId, serverKey, hanko } = fields(row);
      requireFact(isHexString(entityId, 32) && entityId !== ZeroHash, 'OPERATOR_ID');
      requireFact(isHexString(serverKey, 20), 'OPERATOR_KEY');
      return { entityId: entityId.toLowerCase(), serverKey: getAddress(serverKey).toLowerCase(), hanko };
    })
    .sort((a, b) => (a.serverKey < b.serverKey ? -1 : a.serverKey === b.serverKey ? 0 : 1));
  requireFact(new Set(operators.map(o => o.entityId)).size === VALIDATOR_COUNT, 'DUPLICATE_OPERATOR');
  requireFact(
    keys(operators.map(o => o.serverKey)).join() === keys(snapshot.validators).join(),
    'OPERATOR_SET_MISMATCH',
  );

  const at = { blockTag: snapshot.height };
  const boards = [];
  for (const { entityId, serverKey } of operators) {
    const info = await registry.getEntityInfo(entityId, at);
    requireFact(info.exists && info.currentBoardHash !== ZeroHash, 'UNREGISTERED_OPERATOR');
    const boardEpoch = await registry.boardEpochs(entityId, at);
    boards.push({ entityId, serverKey, boardHash: info.currentBoardHash, boardEpoch });
  }
  requireFact(new Set(boards.map(b => b.boardHash)).size === VALIDATOR_COUNT, 'DUPLICATE_OPERATOR_BOARD');
  // All four mappings, their active boards and the epoch are covered by every signature.
  const setHash = keccak256(
    abi.encode(
      [
        'bytes32',
        'uint256',
        'bytes32',
        'address',
        'uint256',
        'tuple(bytes32 entityId,address serverKey,bytes32 boardHash,uint256 boardEpoch)[]',
      ],
      [domain, CHAIN_ID, snapshot.genesisHash, await registry.getAddress(), snapshot.epoch, boards],
    ),
  );
  const bindings = [];
  for (const [i, board] of boards.entries()) {
    const digest = keccak256(abi.encode(['bytes32', 'bytes32', 'bytes32'], [domain, setHash, board.entityId]));
    if (mode === 'verify') {
      const hanko = operators[i]?.hanko;
      requireFact(isHexString(hanko, true) && hanko !== '0x' && hanko.length <= 2 + 2 * 65536, 'OPERATOR_HANKO');
      const proof = await registry.verifyCurrentHankoSignature(hanko, digest, at);
      requireFact(proof.success && proof.entityId === board.entityId, 'OPERATOR_UNAUTHORIZED');
    }
    bindings.push({ ...board, boardEpoch: board.boardEpoch.toString(), digest });
  }
  return { setHash, bindings, signaturesVerified: mode === 'verify' };
}

async function inspect(root: string, mode?: Mode, path?: string) {
  const providers = validatorProviders();
  try {
    const stack = await readVerifiedDeployment(root, providers);
    const validators = keys(stack.validators);
    const votes = await Promise.all(
      providers.map(async provider => {
        const info = fields(await provider.send('admin_nodeInfo', []));
        const enode = info['enode'];
        const publicKey = typeof enode === 'string' && /^enode:\/\/([a-f0-9]{128})@/i.exec(enode)?.[1];
        requireFact(publicKey, 'VALIDATOR_ENODE');
        const signer = computeAddress('0x04' + publicKey).toLowerCase();
        requireFact(validators.includes(signer), 'UNKNOWN_VALIDATOR');
        return { signer, head: header(await provider.send('eth_getBlockByNumber', ['latest', false])) };
      }),
    );
    const head = votedHead(votes, Date.now());
    const height = head.number;
    const identity = await agreedBlock(providers, height);
    requireFact(
      height >= stack.height && identity.hash === head.hash && identity.stateRoot === head.stateRoot,
      'OPERATOR_FORK',
    );
    for (const provider of providers) {
      const current = await provider.send('qbft_getValidatorsByBlockNumber', [toQuantity(height)]);
      requireFact(keys(current).join() === validators.join(), 'VALIDATOR_SET_CHANGED');
    }
    const period = generatorConfig(stack.deployer, XLNC).genesis.config.qbft.epochlength;
    const snapshot = { genesisHash: stack.genesisHash, height, validators, epoch: Math.floor(height / period) };
    const registry = stack.contracts.entityRegistry;
    let result: Awaited<ReturnType<typeof boardBindings>> | undefined;
    if (mode && path) {
      const input = safeParse(await Bun.file(path).text());
      const replies = await Promise.all(
        providers.map(p => boardBindings(EntityRegistry__factory.connect(registry, p), snapshot, input, mode)),
      );
      result = replies[0];
      requireFact(result && replies.every(r => r.setHash === result?.setHash), 'OPERATOR_BINDING_MISMATCH');
    }
    requireFact((await agreedBlock(providers, height)).hash === head.hash, 'OPERATOR_FORK');
    // Even four signed bindings cannot authorize a rotation, prove a new validator signed a block, or unlock stake.
    return {
      ...snapshot,
      ...identity,
      registry,
      ...(result ?? { signaturesVerified: false }),
      rotationAuthorized: false,
      stakeReleaseAuthorized: false,
    };
  } finally {
    await Promise.all(providers.map(p => p.destroy()));
  }
}

if (import.meta.main) {
  const [root, mode, path] = Bun.argv.slice(2);
  if (
    !root ||
    (mode !== undefined && mode !== 'prepare' && mode !== 'verify') ||
    (mode !== undefined && (Bun.argv.length !== 5 || !path))
  )
    throw new Error('Usage: bun --no-env-file tools/xlnc/governance/operator-set.ts DIR [prepare|verify bindings.json]');
  console.log(safeStringify(await inspect(root, mode, path), 2));
}
