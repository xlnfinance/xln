import { getNumber, isHexString, toQuantity, ZeroAddress } from 'ethers';
import { safeParse, safeStringify } from '../../../core/protocol/serialization';
import { XLNCGovernance__factory } from '../../../jurisdictions/typechain-types/factories/xlnc/XLNCGovernance__factory';
import { fields, quantity, requireFact } from '../sync/catch-up-proof';
import { loopbackPort, readPublication, type Policy } from './policy';

const governance = XLNCGovernance__factory.createInterface();

export function decodeGovernance(registryData: unknown, releaseData: unknown) {
  requireFact(isHexString(registryData, 32) && isHexString(releaseData, 160), 'RELEASE_ABI_LENGTH');
  const registry = governance.decodeFunctionResult('registry', registryData);
  const release = governance.decodeFunctionResult('release', releaseData);
  requireFact(
    governance.encodeFunctionResult('registry', registry) === registryData &&
      governance.encodeFunctionResult('release', release) === releaseData,
    'RELEASE_ABI_ENCODING',
  );
  return {
    registry: String(registry[0]).toLowerCase(),
    sequence: getNumber(release[0]),
    manifestSha256: release[1],
    publishedHeight: getNumber(release[2]),
    publishedAt: getNumber(release[3]),
    cancelled: release[4],
  };
}

function block(raw: unknown) {
  const row = fields(raw);
  const hash = row['hash'];
  requireFact(isHexString(hash, 32), 'RELEASE_BLOCK_HASH');
  return { height: quantity(row['number']), hash: hash.toLowerCase(), time: quantity(row['timestamp']) };
}

// Trust boundary: the operator must own this fully verifying, synced QBFT node.
// JSON-RPC cannot prove that its server validated seals or ran the intended client.
export async function readFromNode(policy: Policy, previous?: ReturnType<typeof readPublication>) {
  requireFact(policy.mode === 'auto', 'RELEASE_MODE');
  const url = `http://127.0.0.1:${loopbackPort(policy.rpcPort)}/`;
  const signal = AbortSignal.timeout(5000);
  async function rpc(method: string, params: unknown[] = []) {
    const response = await fetch(url, {
      method: 'POST',
      proxy: false,
      redirect: 'error',
      signal,
      headers: { 'content-type': 'application/json' },
      body: safeStringify({ id: 1, jsonrpc: '2.0', method, params }),
    });
    requireFact(response.ok, 'RELEASE_HTTP');
    const reply = fields(safeParse(await response.text()));
    requireFact(
      reply['jsonrpc'] === '2.0' && reply['id'] === 1 && 'result' in reply && !('error' in reply),
      'RELEASE_RPC',
    );
    return reply['result'];
  }
  const getBlock = async (tag: string) => block(await rpc('eth_getBlockByNumber', [tag, false]));
  const [chain, genesis, head] = await Promise.all([rpc('eth_chainId'), getBlock('0x0'), getBlock('latest')]);
  requireFact(
    quantity(chain) === policy.chainId && genesis.height === 0 && genesis.hash === policy.genesisHash,
    'RELEASE_NETWORK',
  );
  if (previous) {
    const prior = await getBlock(toQuantity(previous.headHeight));
    requireFact(
      prior.height === previous.headHeight && prior.hash === previous.headHash && prior.time === previous.headTime,
      'RELEASE_FORK',
    );
  }
  const tag = toQuantity(head.height);
  const call = (data: string) => rpc('eth_call', [{ to: policy.governance, data }, tag]);
  const [registry, release, validators] = await Promise.all([
    call(governance.encodeFunctionData('registry')),
    call(governance.encodeFunctionData('release')),
    rpc('qbft_getValidatorsByBlockNumber', [tag]),
  ]);
  requireFact(
    Array.isArray(validators) &&
      validators.length > 0 &&
      validators.length <= 31 &&
      validators.every((key: unknown) => isHexString(key, 20) && key !== ZeroAddress) &&
      new Set(validators.map((key: string) => key.toLowerCase())).size === validators.length,
    'RELEASE_QBFT',
  );
  const publication = decodeGovernance(registry, release);
  const included = await getBlock(toQuantity(publication.publishedHeight));
  requireFact(
    included.height === publication.publishedHeight && included.time === publication.publishedAt,
    'RELEASE_BLOCK_TIME',
  );
  // The node may advance while we read. Recheck the exact block used by all calls.
  const [syncing, after] = await Promise.all([rpc('eth_syncing'), getBlock(tag)]);
  requireFact(
    syncing === false && after.hash === head.hash && after.height === head.height && after.time === head.time,
    'RELEASE_UNSTABLE_HEAD',
  );
  return readPublication(
    policy,
    {
      chainId: policy.chainId,
      genesisHash: genesis.hash,
      governance: policy.governance,
      headHash: head.hash,
      headHeight: head.height,
      headTime: head.time,
      ...publication,
    },
    Math.floor(Date.now() / 1000),
  );
}
