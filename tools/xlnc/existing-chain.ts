#!/usr/bin/env bun
/**
 * Use a chain that already runs: put the xln contracts on any EVM network with an RPC and print its entry.
 * The wallet's "Put the xln contracts on a network" does the same through the same deployment and checks.
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { formatEther, isHexString, JsonRpcProvider, Wallet } from 'ethers';
import { ask } from '../../cli/lib/prompt';
import { isTronChainId, isXlncKindChainId } from '../../core/jurisdiction/adapter/chain-ids';
import {
  deployJurisdictionStack,
  probeJurisdictionStackTarget,
} from '../../core/jurisdiction/adapter/stack-manager/deploy';
import { decodeDeployJurisdictionStackRequest } from '../../core/jurisdiction/adapter/stack-manager/validation';
import { safeParse, safeStringify } from '../../core/protocol/serialization';
import { networkName } from './jurisdiction';
import { fields, requireFact } from './sync/catch-up-proof';

const USAGE = `bun run jurisdiction:deploy <name> --rpc https://... --usdt <address|test> [--currency ETH] [--explorer https://...] [--block-seconds N]
"test" deploys a test token instead of a real USDT. The key that pays is asked for, or read from DEPLOYER_PRIVATE_KEY.`;
const SAMPLE = 100;

/** The usual time between two blocks, from the chain itself. A chain that has just started needs --block-seconds. */
async function blockTimeMs(rpcUrl: string, asked: string | undefined): Promise<number> {
  if (asked !== undefined) {
    const seconds = Number(asked);
    requireFact(Number.isFinite(seconds) && seconds > 0 && seconds <= 600, 'BLOCK_SECONDS: more than 0, at most 600');
    return Math.round(seconds * 1000);
  }
  const provider = new JsonRpcProvider(rpcUrl);
  try {
    const head = await provider.getBlock('latest');
    const older = head && head.number > SAMPLE ? await provider.getBlock(head.number - SAMPLE) : null;
    requireFact(
      head && older && head.timestamp > older.timestamp,
      'BLOCK_SECONDS: the chain is new, name its block time',
    );
    return Math.round(((head.timestamp - older.timestamp) * 1000) / SAMPLE);
  } finally {
    provider.destroy();
  }
}

async function main(): Promise<void> {
  const text = { type: 'string' } as const;
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { rpc: text, usdt: text, currency: text, explorer: text, 'block-seconds': text },
  });
  if (positionals.length !== 1 || !values.rpc || !values.usdt) throw new Error(USAGE);
  const key = networkName(positionals[0]);
  const home = process.env['XLN_HOME']?.trim() || join(homedir(), '.xln');
  const configuration = join(home, 'deployed', key, 'jurisdictions.json');
  requireFact(!existsSync(configuration), `ALREADY_DEPLOYED: ${configuration}`);

  const given = (process.env['DEPLOYER_PRIVATE_KEY']?.trim() || (await ask('Private key that pays: ', true))).trim();
  const privateKey = given.startsWith('0x') ? given : `0x${given}`;
  requireFact(isHexString(privateKey, 32), 'KEY: 64 hexadecimal digits');
  const signerId = new Wallet(privateKey).address;
  const { chainId, nativeBalanceWei } = await probeJurisdictionStackTarget({ rpcUrl: values.rpc, signerId });
  requireFact(!isXlncKindChainId(chainId), 'OWN_NETWORK: its contracts come with bun run jurisdiction:new');
  requireFact(!isTronChainId(chainId), 'TRON: this command is for EVM networks');
  const request = decodeDeployJurisdictionStackRequest({
    name: key,
    key,
    rpcUrl: values.rpc,
    expectedChainId: chainId,
    blockTimeMs: await blockTimeMs(values.rpc, values['block-seconds']),
    currency: values.currency ?? 'ETH',
    explorer: values.explorer ?? '',
    signerId,
    foundationRecipient: signerId,
    stablecoin: values.usdt === 'test' ? { kind: 'test' } : { kind: 'existing', address: values.usdt },
    publication: 'local',
  });
  console.log(`Chain ${chainId}, a block every ${request.blockTimeMs / 1000} s`);
  console.log(`${signerId} pays, has ${formatEther(nativeBalanceWei)} ${request.currency}, and becomes the Foundation`);
  // Deployment costs real coins on a real network and cannot be undone.
  requireFact((await ask(`Type the chain id ${chainId} to deploy: `)) === String(chainId), 'NOT_CONFIRMED');

  process.env['XLN_JURISDICTIONS_PATH'] = configuration;
  await deployJurisdictionStack(request, {
    signerPrivateKey: Uint8Array.from(Buffer.from(privateKey.slice(2), 'hex')),
    onPhase: phase => console.log(phase),
  });
  console.log(`configuration: ${configuration}`);
  console.log(safeStringify(fields(safeParse(await Bun.file(configuration).text()))['jurisdictions'], 2));
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
process.exit(0);
