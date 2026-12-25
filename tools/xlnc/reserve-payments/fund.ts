/** The operator of a network gives its own money away: coins to an address, or test USDC to an Entity. */
import { join } from 'node:path';
import { isAddress, isHexString, parseEther, parseUnits, toBeHex, type TransactionReceipt } from 'ethers';
import { prepareSignedBatch } from '../../../core/hanko/batch';
import { createJAdapter } from '../../../core/jurisdiction/adapter';
import {
  batchAddExternalTokenToReserve,
  batchAddReserveToCollateral,
  initJBatch,
} from '../../../core/jurisdiction/machine/batch';
import { safeParse } from '../../../core/protocol/serialization';
import { ERC20Mock__factory } from '../../../jurisdictions/typechain-types';
import { providerFor, rpcUrl } from '../deploy';
import type { Providers } from '../deployment-evidence';
import { readLocalSigner, type Network } from '../network';
import { fields, requireFact } from '../sync/catch-up-proof';
import { readVerifiedDeployment } from './tokens';

const FOUNDATION = toBeHex(1n, 32);
const SYMBOL = 'USDC';

const entity = (id: string | undefined, label: string): string => {
  const value = id?.toLowerCase();
  requireFact(isHexString(value, 32) && value !== FOUNDATION, `${label}: the id of an Entity, 0x and 64 digits`);
  return value;
};

/** An address needs coins to pay the network for its own transactions. */
export async function sendCoins(network: Network, root: string, to: string, amount: string | undefined): Promise<void> {
  requireFact(isAddress(to), 'ADDRESS');
  requireFact(
    amount && /^\d{1,6}(\.\d{1,18})?$/.test(amount) && parseEther(amount) > 0n,
    'AMOUNT: coins, for example 1',
  );
  const provider = providerFor(network, 0);
  try {
    const signer = (await readLocalSigner(root)).connect(provider);
    const receipt = await (await signer.sendTransaction({ to, value: parseEther(amount) })).wait();
    requireFact(receipt?.status === 1, 'COINS_NOT_SENT');
    console.log(`${network.name}: ${amount} coins for ${to}, block ${receipt.blockNumber}`);
  } finally {
    provider.destroy();
  }
}

/** Without an Account the money goes to the reserve of the Entity, otherwise into its Account with that hub. */
export async function fundEntity(
  network: Network,
  root: string,
  providers: Providers,
  request: Readonly<{ entityId: string | undefined; amount: string | undefined; account: string | undefined }>,
): Promise<void> {
  const owner = entity(request.entityId, 'ENTITY');
  const hub = request.account === undefined ? undefined : entity(request.account, 'ACCOUNT');
  requireFact(hub !== owner, 'ACCOUNT: an Entity has no Account with itself');
  requireFact(request.amount && /^\d{1,12}(\.\d{1,6})?$/.test(request.amount), `AMOUNT: ${SYMBOL}, for example 100`);
  const file = Bun.file(join(root, 'tokens.json'));
  requireFact(await file.exists(), 'NO_TEST_TOKENS: run the test-tokens command first');
  const listed: unknown = fields(safeParse(await file.text()))['tokens'];
  const token = Array.isArray(listed) ? listed.map(fields).find(row => row['symbol'] === SYMBOL) : undefined;
  requireFact(token, 'TOKEN_LIST');
  const tokenId = Number(token['tokenId']);
  const amount = parseUnits(request.amount, Number(token['decimals']));
  requireFact(amount > 0n, 'AMOUNT: more than zero');

  const { contracts, entityRegistryDeploymentBlock } = await readVerifiedDeployment(root, providers, network);
  const signer = await readLocalSigner(root);
  const adapter = await createJAdapter({
    mode: 'rpc',
    chainId: network.chainId,
    rpcUrl: rpcUrl(network, 0),
    privateKey: signer.privateKey,
    fromReplica: { chainId: network.chainId, contracts, entityRegistryDeploymentBlock },
    txWaitTimeoutMs: 120_000,
  });
  try {
    const contract = ERC20Mock__factory.connect(String(token['address']), adapter.signer);
    const approved: TransactionReceipt | null = await (await contract.approve(contracts.depository, amount)).wait();
    requireFact(approved?.status === 1, 'APPROVE');
    const state = initJBatch();
    const receiver = hub === undefined ? owner : FOUNDATION;
    batchAddExternalTokenToReserve(state, receiver, await contract.getAddress(), amount, 0, 0n, tokenId);
    if (hub !== undefined) batchAddReserveToCollateral(state, owner, hub, tokenId, amount);
    const batch = prepareSignedBatch(
      state.batch,
      FOUNDATION,
      signer.privateKey,
      BigInt(network.chainId),
      contracts.depository,
      await adapter.depository.entityNonces(FOUNDATION),
    );
    const result = await adapter.processBatch(FOUNDATION, batch.encodedBatch, batch.hankoData, batch.nextNonce);
    requireFact(
      result.events.some(event => event.name === 'HankoBatchProcessed'),
      'FUND_NOT_PROCESSED',
    );
    const place = hub === undefined ? 'in the reserve' : `in the Account with ${hub}`;
    console.log(`${network.name}: ${request.amount} ${SYMBOL} for ${owner}, ${place}, block ${result.blockNumber}`);
  } finally {
    await adapter.close();
    await adapter.provider.destroy();
  }
}
