import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import { hexlify, JsonRpcProvider, parseEther, Wallet } from 'ethers';
import { deriveSignerKeySync } from '../../../core/account/crypto';
import { createUsdcFixture } from '../../../core/__tests__/market/startup/usdc-session/fixture';
import { deriveRuntimeAdapterCapabilityToken } from '../../../core/api/runtime-adapter/security/auth';
import { generateLazyEntityId } from '../../../core/entity/factory';
import { prepareSignedBatch } from '../../../core/hanko/batch';
import { createEmptyBatch } from '../../../core/jurisdiction/machine/batch';
import { Depository__factory } from '../../../jurisdictions/typechain-types';
import { readVaultSeed } from '../../../jurisdictions/scripts/usdc-cross-j-preflight/identities';
import { sepoliaCeilings } from '../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/hosted/authority';
import { observeRpc } from '../rpc-observer';

type Fixture = Awaited<ReturnType<typeof createUsdcFixture>>;

const targetBacking = async (fixture: Fixture, seed: string, sepoliaLimits: boolean) => {
  const [, chain] = fixture.chains;
  const hub = fixture.identities.find(identity => identity.role === 'hub')?.chains[1];
  const rpc = fixture.rpcUpstreams.get('/rpc2');
  assert(chain && rpc && hub && 'signerLabel' in hub && hub.signerLabel);
  const provider = new JsonRpcProvider(rpc, chain.chainId, { cacheTimeout: -1 });
  const sponsor = Wallet.fromPhrase('test test test test test test test test test test test junk');
  const wallet = sponsor.connect(provider);
  const hubKey = hexlify(deriveSignerKeySync(seed, hub.signerLabel));
  const sponsorEntity = generateLazyEntityId([sponsor.address], 1n).toLowerCase();
  const depos = Depository__factory.connect(chain.contracts.depository, wallet);
  try {
    await provider.send('anvil_nodeInfo', []);
    assert.equal(new Wallet(hubKey).address.toLowerCase(), hub.signerId);
    assert.equal(
      (
        await (
          await wallet.sendTransaction({
            to: hub.signerId,
            value: parseEther(sepoliaLimits ? '0.0001' : '0.1'),
            ...(sepoliaLimits && { maxFeePerGas: 50_000_000n, maxPriorityFeePerGas: 0n }),
          })
        ).wait()
      )?.status,
      1,
    );
    return {
      provider,
      change: (amount: bigint) =>
        moveBacking(depos, chain, hub.entityId, hubKey, sponsorEntity, sponsor.privateKey, amount),
    };
  } catch (error) {
    provider.destroy();
    throw error;
  }
};

const moveBacking = async (
  depos: ReturnType<typeof Depository__factory.connect>,
  chain: Fixture['chains'][number],
  hub: string,
  hubKey: string,
  sponsor: string,
  sponsorKey: string,
  amount: bigint,
) => {
  const batch = createEmptyBatch();
  assert(amount !== 0n);
  const [sender, receiver, key] = amount > 0n ? [sponsor, hub, sponsorKey] : [hub, sponsor, hubKey];
  batch.reserveToReserve.push({
    receivingEntity: receiver,
    tokenId: chain.tokens.USDC.tokenId,
    amount: amount > 0n ? amount : -amount,
  });
  const signed = prepareSignedBatch(
    batch,
    sender,
    key,
    BigInt(chain.chainId),
    chain.contracts.depository,
    await depos.entityNonces(sender),
  );
  assert.equal(
    (await (await depos.processBatch(signed.encodedBatch, signed.hankoData, signed.nextNonce)).wait())?.status,
    1,
  );
  return depos._reserves(hub, chain.tokens.USDC.tokenId);
};

export const startJourneyOperators = async (sepoliaLimits: boolean) => {
  const fixture = await createUsdcFixture({ operators: 'defer', sepoliaFees: sepoliaLimits });
  let backing: Awaited<ReturnType<typeof targetBacking>> | undefined;
  let observer: ReturnType<typeof observeRpc> | undefined;
  try {
    const seed = readVaultSeed(join(fixture.root, 'hub'));
    const authKey = deriveRuntimeAdapterCapabilityToken(seed, 'inspect', Date.now() + 600_000, {
      audience: 'poc-usdc',
    });
    const hubWsUrl = `ws://127.0.0.1:${fixture.hubPort}/rpc`;
    const targetRpc = fixture.rpcUpstreams.get('/rpc2');
    const targetHub = fixture.identities.find(identity => identity.role === 'hub')?.chains[1];
    assert(targetRpc && targetHub);
    backing = await targetBacking(fixture, seed, sepoliaLimits);
    const targetUpstream = (observer = observeRpc(targetRpc));
    fixture.rpcUpstreams.set('/rpc2', targetUpstream.rpc);
    await fixture.startOperators();
    return {
      ...fixture,
      targetRpc,
      targetUpstream,
      targetHub,
      changeTargetBacking: backing.change,
      close: async () => {
        try {
          await fixture.close();
        } finally {
          backing?.provider.destroy();
          targetUpstream.close();
        }
      },
      catalogPath: join(fixture.root, 'jurisdictions.json'),
      relayUrl: fixture.apiBase.replace('http', 'ws') + '/relay',
      operatorEnv: {
        XLN_HOSTED_WALLET_HUB_WS_URL: hubWsUrl,
        XLN_HOSTED_WALLET_HUB_INSPECT_KEY: authKey,
        XLN_HOSTED_WALLET_MM_HEALTH_URL: `http://127.0.0.1:${fixture.mmPort}/api/health`,
        XLN_HOSTED_WALLET_FEE_CEILINGS_JSON: JSON.stringify(
          sepoliaLimits
            ? sepoliaCeilings
            : Object.fromEntries(
                ['source', 'target', 'cover'].map(payer => [
                  payer,
                  { maxFeePerGasWei: '10000000000', maxPriorityFeePerGasWei: '2000000000' },
                ]),
              ),
        ),
      },
    };
  } catch (error) {
    try {
      await fixture.close();
    } finally {
      backing?.provider.destroy();
      observer?.close();
    }
    throw error;
  }
};
