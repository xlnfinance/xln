import {
  getAddress,
  isHexString,
  keccak256,
  toBeHex,
  toQuantity,
  ZeroAddress,
  ZeroHash,
  type JsonRpcProvider,
} from 'ethers';
import { entityTreasuryAddress } from '../../core/entity/factory';
import { encodeSingleSignerFoundationBoardPayload } from '../../core/hanko/onchain-domain';
import { XLNC_CHAIN_ID, XLNC_GAS_LIMIT } from '../../core/jurisdiction/adapter/chain-ids';
import { createXlnJsonRpcProvider } from '../../core/jurisdiction/adapter/kernel/factory';
import { safeStringify } from '../../core/protocol/serialization';
import { Depository__factory, EntityRegistry__factory } from '../../jurisdictions/typechain-types';
import type { FoundationBootstrappedEvent } from '../../jurisdictions/typechain-types/EntityRegistry';

type Stack = { entityRegistry: string; depository: string };
const entityId = toBeHex(1n, 32);
const treasury = entityTreasuryAddress(1n);
const control = 1n;
const dividend = (1n << 255n) | control;
const supply = 100_000_000_000n;

export function assertGenesisShares(
  events: readonly { args: FoundationBootstrappedEvent.OutputObject; transactionHash: string }[],
  balances: readonly bigint[],
  recipient: string,
  boardHash: string,
) {
  const [event] = events;
  if (events.length !== 1 || !event || event.args.recipient !== recipient || event.args.boardHash !== boardHash)
    throw new Error('XLNC_FOUNDATION_BOOTSTRAP_MISMATCH');
  if (event.args.controlTokenId !== control || event.args.dividendTokenId !== dividend)
    throw new Error('XLNC_FOUNDATION_TOKEN_IDS');
  if (balances.length !== 2 || balances[0] !== supply || balances[1] !== supply)
    throw new Error('XLNC_FOUNDATION_TREASURY_MISMATCH');
  return {
    bootstrapTx: event.transactionHash,
    treasury,
    control: balances[0].toString(),
    dividend: balances[1].toString(),
  };
}

/** Fresh stack only. The expected deployer and genesis board must be supplied independently of RPC. */
async function verifyFoundation(
  provider: JsonRpcProvider,
  height: number,
  addresses: Stack,
  expectedDeployer: string,
  expectedBoardHash: string,
  chainId: number,
) {
  const recipient = getAddress(expectedDeployer);
  const entityRegistry = getAddress(addresses.entityRegistry);
  const depository = getAddress(addresses.depository);
  const boardHash = expectedBoardHash.toLowerCase();
  if (
    !Number.isSafeInteger(height) ||
    height < 1 ||
    !isHexString(boardHash, 32) ||
    boardHash === ZeroHash ||
    [recipient, entityRegistry, depository].includes(ZeroAddress) ||
    entityRegistry === depository
  )
    throw new Error('XLNC_FOUNDATION_INVALID_INPUT');
  const block = await provider.getBlock(height);
  if (
    !block?.hash ||
    block.number !== height ||
    block.gasLimit !== BigInt(XLNC_GAS_LIMIT) ||
    (await provider.send('eth_chainId', [])) !== toQuantity(chainId)
  )
    throw new Error('XLNC_FOUNDATION_CHAIN_MISMATCH');

  const registry = EntityRegistry__factory.connect(entityRegistry, provider);
  const vault = Depository__factory.connect(depository, provider);
  const at = { blockTag: height };
  const [id, next, entity, epoch, deployer, bound, linked, balances] = await Promise.all([
    registry.FOUNDATION_ENTITY(at),
    registry.nextNumber(at),
    registry.entities(entityId, at),
    registry.boardEpochs(entityId, at),
    registry.foundationDeployer(at),
    registry.shareDepositories(at),
    vault.entityRegistry(at),
    registry.balanceOfBatch([treasury, treasury], [control, dividend], at),
  ]);
  if (id !== 1n || next !== 2n || entity.registrationBlock < 1n || entity.registrationBlock > BigInt(height))
    throw new Error('XLNC_FOUNDATION_REGISTRATION');
  if (
    epoch !== 0n ||
    deployer !== recipient ||
    entity.currentBoardHash !== boardHash ||
    entity.previousBoardHash !== ZeroHash ||
    entity.proposedBoardHash !== ZeroHash ||
    entity.activateAt !== 0n
  )
    throw new Error('XLNC_FOUNDATION_BOARD_MISMATCH');
  const { controlDelay, dividendDelay, foundationDelay } = entity.articles;
  if (controlDelay !== 86_400n || dividendDelay !== 259_200n || foundationDelay !== 0n)
    throw new Error('XLNC_FOUNDATION_ARTICLES_MISMATCH');
  if (bound.length !== 1 || bound[0] !== depository || linked !== entityRegistry)
    throw new Error('XLNC_FOUNDATION_BINDING_MISMATCH');

  const registered = Number(entity.registrationBlock);
  const events = await registry.queryFilter(registry.filters.FoundationBootstrapped(), registered, registered);
  const shares = assertGenesisShares(events, balances, recipient, boardHash);
  const receipt = await provider.getTransactionReceipt(shares.bootstrapTx);
  if (
    receipt?.status !== 1 ||
    receipt.blockNumber !== registered ||
    receipt.contractAddress !== entityRegistry ||
    receipt.from !== recipient
  )
    throw new Error('XLNC_FOUNDATION_DEPLOYMENT_MISMATCH');
  if ((await provider.getBlock(height))?.hash !== block.hash) throw new Error('XLNC_FOUNDATION_BLOCK_CHANGED');
  return {
    height,
    blockHash: block.hash,
    entityRegistry,
    depository,
    entityId,
    registered,
    recipient,
    boardHash,
    ...shares,
  };
}

/** Only the disposable prototype uses a single deployer as its genesis board. */
export const verifyPrototypeFoundation = (
  provider: JsonRpcProvider,
  height: number,
  stack: Stack,
  deployer: string,
  chainId: number,
) =>
  verifyFoundation(
    provider,
    height,
    stack,
    deployer,
    keccak256(encodeSingleSignerFoundationBoardPayload(deployer)),
    chainId,
  );

if (import.meta.main) {
  const [url, height, entityRegistry, depository, deployer, hash] = Bun.argv.slice(2);
  if (Bun.argv.length !== 8 || !url || !height || !entityRegistry || !depository || !deployer || !hash)
    throw new Error('Usage: bun tools/xlnc/foundation.ts RPC HEIGHT REGISTRY DEPOSITORY DEPLOYER BOARD_HASH');
  const provider = createXlnJsonRpcProvider(url, XLNC_CHAIN_ID);
  try {
    console.log(
      safeStringify(
        await verifyFoundation(provider, Number(height), { entityRegistry, depository }, deployer, hash, XLNC_CHAIN_ID),
      ),
    );
  } finally {
    provider.destroy();
  }
}
