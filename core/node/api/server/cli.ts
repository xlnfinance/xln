#!/usr/bin/env bun
/**
 * XLN CLI - Minimal REPL for testing J-Machine operations
 *
 * Usage:
 *   bun core/node/api/server/cli.ts                    # local anvil
 *   bun core/node/api/server/cli.ts remote             # xln.finance/rpc
 */
import { toEntityId } from '../../../protocol/identity';


import * as readline from 'readline';
import { createXlnJsonRpcProvider } from '../../../jurisdiction/adapter';
import { ethers } from 'ethers';
import { createProviderScopedEntityId } from '../../../entity/id';
import { createEmptyBatch, batchAddReserveToReserve, encodeJBatch } from '../../../jurisdiction/machine/batch';
import { loadCliJurisdiction, type CliJurisdiction } from '../../../jurisdiction/adapter/kernel/cli-jurisdiction';
import { getTokenInfo } from '../../../account/utils';

const REMOTE_RPC = process.env['XLN_CLI_REMOTE_RPC'] || 'https://xln.finance/rpc';
const LOCAL_RPC = process.env['XLN_CLI_LOCAL_RPC'] || 'http://localhost:8545';
const DEFAULT_DEV_PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

type CliJAdapter = {
  chainId: number;
  provider: ethers.JsonRpcProvider;
  addresses: CliJurisdiction['contracts'];
  getReserves(entityId: string, tokenId: number): Promise<bigint>;
  getEntityNonce(entityId: string): Promise<bigint>;
  reserveToReserve(
    from: string,
    to: string,
    tokenId: number,
    amount: bigint,
    options: { entityRegistry?: string; hankoData: string; nonce: bigint },
  ): Promise<unknown[]>;
};

let jAdapter: CliJAdapter;
let activeJurisdiction: CliJurisdiction;

async function init(remote: boolean) {
  const requestedRpcUrl = remote ? REMOTE_RPC : LOCAL_RPC;
  activeJurisdiction = await loadCliJurisdiction({
    rpcUrl: requestedRpcUrl,
    remote,
    jurisdictionKey: process.env['XLN_CLI_JURISDICTION'],
    jurisdictionsUrl: process.env['XLN_CLI_JURISDICTIONS_URL'],
  });
  const rpcUrl = activeJurisdiction.rpcUrl;
  console.log(`Connecting to ${rpcUrl} (${activeJurisdiction.key})...`);

  // Create provider and signer directly for connecting to existing contracts
  const provider = createXlnJsonRpcProvider(rpcUrl);
  const signer = new ethers.Wallet(
    process.env['XLN_CLI_PRIVATE_KEY'] || DEFAULT_DEV_PRIVATE_KEY,
    provider
  );

  // Connect to existing contracts
  const { Depository__factory } = await import('../../../../jurisdictions/typechain-types/index.ts');

  const depository = Depository__factory.connect(activeJurisdiction.contracts.depository, signer);

  // Create minimal adapter object for queries
  jAdapter = {
    chainId: activeJurisdiction.chainId,
    provider,
    addresses: activeJurisdiction.contracts,
    async getReserves(entityId: string, tokenId: number) {
      const entityAddress = createProviderScopedEntityId(activeJurisdiction.contracts.entityRegistry, toEntityId(entityId));
      return depository._reserves(entityAddress, tokenId);
    },
    async getEntityNonce(entityId: string) {
      const entityAddress = createProviderScopedEntityId(activeJurisdiction.contracts.entityRegistry, toEntityId(entityId));
      return depository.entityNonces(entityAddress);
    },
    async reserveToReserve(from: string, to: string, tokenId: number, amount: bigint, options?: { entityRegistry?: string; hankoData?: string; nonce?: bigint }) {
      if (!options?.hankoData || options.nonce === undefined) {
        throw new Error('reserveToReserve requires hankoData and nonce');
      }
      const providerAddr = options.entityRegistry || activeJurisdiction.contracts.entityRegistry;
      const fromAddr = createProviderScopedEntityId(providerAddr, toEntityId(from));
      const toAddr = createProviderScopedEntityId(providerAddr, toEntityId(to));
      console.log(`Submitting reserveToReserve from ${fromAddr} to ${toAddr}`);
      const batch = createEmptyBatch();
      batchAddReserveToReserve(
        { batch, jurisdiction: null, lastBroadcast: 0, broadcastCount: 0, failedAttempts: 0, status: 'empty' },
        toAddr,
        tokenId,
        amount,
      );
      const encodedBatch = encodeJBatch(batch);
      const tx = await depository.processBatch(fromAddr, encodedBatch, options.hankoData, options.nonce);
      await tx.wait();
      return [];
    },
  };

  const block = await provider.getBlockNumber();
  console.log(`Connected. Block: ${block}`);
  console.log(`Jurisdiction: ${activeJurisdiction.name} (${activeJurisdiction.key})`);
  console.log(`Depository: ${activeJurisdiction.contracts.depository}`);
}

async function cmd(line: string) {
  const [command, ...args] = line.trim().split(/\s+/);

  switch (command) {
    case 'help':
      console.log(`
Commands:
  status                     - Show connection info
  reserves <entityId>        - Get reserves for entity
  r2r <from> <to> <amount> <nonce> <hankoData> [provider]   - Reserve to reserve transfer (Hanko)
  nonce <entityId>           - Get entity nonce
  help                       - Show this help
  exit                       - Exit CLI
`);
      break;

    case 'status': {
      const block = await jAdapter.provider.getBlockNumber();
      console.log(`Block: ${block}`);
      console.log(`ChainId: ${jAdapter.chainId}`);
      console.log(`Jurisdiction: ${activeJurisdiction.name} (${activeJurisdiction.key})`);
      console.log(`Depository: ${jAdapter.addresses.depository}`);
      break;
    }

    case 'reserves': {
      if (!args[0]) { console.log('Usage: reserves <entityId>'); break; }
      const entityId = args[0].startsWith('0x') ? args[0] : '0x' + args[0].padStart(64, '0');
      const reserves = await jAdapter.getReserves(entityId, 1); // tokenId 1 = USDC
      console.log(`Reserves: ${ethers.formatUnits(reserves, getTokenInfo(1).decimals)} USDC`);
      break;
    }

    case 'r2r': {
      const [from, to, amountStr, nonceStr, hankoData, providerAddr] = args;
      if (!from || !to || !amountStr || !nonceStr || !hankoData) {
        console.log('Usage: r2r <from> <to> <amount> <nonce> <hankoData> [provider]');
        break;
      }
      const fromId = from.startsWith('0x') ? from : '0x' + from.padStart(64, '0');
      const toId = to.startsWith('0x') ? to : '0x' + to.padStart(64, '0');
      const amount = ethers.parseUnits(amountStr, getTokenInfo(1).decimals);
      const nonce = BigInt(nonceStr);
      const provider = providerAddr || activeJurisdiction.contracts.entityRegistry;
      console.log(`R2R: ${fromId.slice(0,10)}... -> ${toId.slice(0,10)}... : ${amountStr} USDC`);
      const events = await jAdapter.reserveToReserve(fromId, toId, 1, amount, { entityRegistry: provider, hankoData, nonce });
      console.log(`Done. Events: ${events.length}`);
      break;
    }

    case 'nonce': {
      if (!args[0]) { console.log('Usage: nonce <entityId>'); break; }
      const eid = args[0].startsWith('0x') ? args[0] : '0x' + args[0].padStart(64, '0');
      const nonce = await jAdapter.getEntityNonce(eid);
      console.log(`Nonce: ${nonce}`);
      break;
    }


    default:
      if (command) console.log(`Unknown command: ${command}. Type 'help' for commands.`);
      break;

    case 'exit':
    case 'quit':
      process.exit(0);
  }
}

async function main() {
  const remote = process.argv[2] === 'remote';
  await init(remote);

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: 'xln> ',
  });

  rl.prompt();
  rl.on('line', async (line) => {
    try {
      await cmd(line);
    } catch (e: unknown) {
      console.error(`Error: ${e instanceof Error ? e.message : String(e)}`);
    }
    rl.prompt();
  });
}

if (import.meta.main) {
  main().catch(console.error);
}
