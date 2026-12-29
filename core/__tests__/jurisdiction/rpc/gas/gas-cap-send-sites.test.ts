import { describe, expect, test } from 'bun:test';
import { Transaction, Wallet } from 'ethers';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

import {
  ClauseEvaluator__factory,
  Court__factory,
  DepositoryOps__factory,
  Depository__factory,
  ERC20Mock__factory,
  EntityRegistryOps__factory,
  EntityRegistry__factory,
  HankoVerifier__factory,
  HashLadderRegistry__factory,
} from '../../../../../jurisdictions/typechain-types/index.ts';
import { createXlnJsonRpcProvider } from '../../../../jurisdiction/adapter/kernel/factory';
import { simulationFailure } from '../../../../jurisdiction/adapter/rpc/write/rpc-batch-preflight';
import { classifyJAdapterFailure, makeJAdapterFailureResult } from '../../../../protocol/errors/j-adapter-failure';

// Invariant: no transaction this codebase broadcasts leaves without a gas limit
// proven <= the cap of the chain it is connected to, and one over the cap is
// refused by name before it is broadcast.
//
// The first test below finds every place in the adapter, the in-process
// deploy, the watchtower and the deploy script that can send a transaction. A
// site counts when it calls a state-changing function of the stack's ABIs, a
// contract creation, or a raw broadcast. Each site must be listed with the way
// its gas limit is bounded; a new or changed site fails the test until it is.
const REPO = join(import.meta.dir, '../../../../..');
const SURFACES = ['core/jurisdiction/adapter', 'core/node/watchtower', 'jurisdictions/scripts/deploy-stack.cjs'];
// BrowserVM executes in memory: nothing is broadcast to a chain.
const NOT_A_CHAIN = ['core/jurisdiction/adapter/browservm/'];

const STACK_ABIS = [
  ClauseEvaluator__factory, Court__factory, DepositoryOps__factory, Depository__factory,
  ERC20Mock__factory, EntityRegistryOps__factory, EntityRegistry__factory, HankoVerifier__factory, HashLadderRegistry__factory,
].flatMap(factory => factory.abi as readonly { type: string; name?: string; stateMutability?: string }[]);
const SEND_NAMES = new Set([
  ...STACK_ABIS
    .filter(entry => entry.type === 'function' && entry.stateMutability !== 'view' && entry.stateMutability !== 'pure')
    .map(entry => String(entry.name)),
  // A contract creation, a raw signer send, a raw broadcast, and the adapter's untyped method handles.
  'deploy', 'sendTransaction', 'broadcastTransaction', 'txMethod', 'approveFn', 'transferFn',
]);

/**
 * How a site is bounded.
 * explicit: the call's last argument carries a gas limit computed by gasLimitWithinCap
 *           (RpcChainIo.estimateGas, the deploy preflight plan, the script's two send functions).
 * guarded:  the signer fills the gas limit in, and XlnJsonRpcProvider.broadcastTransaction
 *           refuses it over the cap before the node sees it.
 * delegate: not a broadcast itself; it calls a listed site of the same name.
 * tron:     native TRON spends energy under the signer's fee limit.
 */
type Bound = 'explicit' | 'guarded' | 'delegate' | 'tron';
const ADAPTER = 'core/jurisdiction/adapter';
const SEND_SITES: Readonly<Record<string, readonly [count: number, bound: Bound]>> = {
  // The broadcast of bytes that were signed earlier. The guard itself has its own test below.
  [`${ADAPTER}/rpc/write/prepared/prepared-broadcast.ts#broadcastPreparedRpcTransaction#broadcastTransaction`]: [1, 'guarded'],
  // Batches, reveals, debts and EntityRegistry actions: RpcChainIo.estimateGas.
  [`${ADAPTER}/rpc/write/rpc-submission.ts#executeBatchSubmission#processBatch`]: [1, 'explicit'],
  [`${ADAPTER}/rpc/write/rpc-write-methods.ts#processRpcSignedBatch#processBatch`]: [1, 'explicit'],
  [`${ADAPTER}/rpc/write/rpc-write-methods.ts#sendTypedTx#txMethod`]: [1, 'explicit'],
  [`${ADAPTER}/rpc/write/rpc-write-methods.ts#registerHashLadderReveal#registerHashLadderReveal`]: [1, 'explicit'],
  [`${ADAPTER}/rpc/write/rpc-write-methods.ts#debugFundReserves#mint`]: [1, 'delegate'],
  [`${ADAPTER}/rpc/write/rpc-write-methods.ts#debugFundReservesBatch#mint`]: [1, 'delegate'],
  [`${ADAPTER}/rpc/write/rpc-submit-basic.ts#submitDebtEnforcement#enforceDebts`]: [1, 'delegate'],
  [`${ADAPTER}/rpc/write/rpc-submission.ts#createRpcSubmitTx#enforceDebts`]: [1, 'delegate'],
  [`${ADAPTER}/rpc/write/rpc-submit-basic.ts#submitMint#mint`]: [1, 'delegate'],
  [`${ADAPTER}/rpc/write/rpc-submit-entity-registry.ts#send#entityTransferTokens`]: [1, 'explicit'],
  [`${ADAPTER}/rpc/write/rpc-submit-entity-registry.ts#send#releaseControlShares`]: [1, 'explicit'],
  [`${ADAPTER}/rpc/write/rpc-submit-entity-registry.ts#send#cancelEntityRegistryAction`]: [1, 'explicit'],
  [`${ADAPTER}/rpc/write/rpc-submit-entity-registry.ts#submitControlBoardProposal#proposeBoard`]: [1, 'explicit'],
  [`${ADAPTER}/rpc/write/rpc-submit-entity-registry.ts#submitBoardActivation#activateBoard`]: [1, 'explicit'],
  // External-wallet transfers and approvals: the signer estimates, the guard bounds.
  [`${ADAPTER}/rpc/wallet/rpc-wallet-writes.ts#transferNative#sendTransaction`]: [1, 'guarded'],
  [`${ADAPTER}/rpc/wallet/rpc-wallet-writes.ts#approveErc20#approveFn`]: [2, 'guarded'],
  [`${ADAPTER}/rpc/write/rpc-external-deposit.ts#externalTokenToReserve#approve`]: [2, 'guarded'],
  // The in-process deploy: eight planned creations, then the binding and the dev-chain tokens.
  [`${ADAPTER}/rpc/rpc-contract-stack.ts#deployAccount#deploy`]: [1, 'explicit'],
  [`${ADAPTER}/rpc/rpc-contract-stack.ts#deployEntityRegistry#deploy`]: [3, 'explicit'],
  [`${ADAPTER}/rpc/rpc-contract-stack.ts#deployClauseEvaluator#deploy`]: [1, 'explicit'],
  [`${ADAPTER}/rpc/rpc-contract-stack.ts#deployDepository#deploy`]: [3, 'explicit'],
  [`${ADAPTER}/rpc/rpc-contract-stack.ts#deploy#bindShareDepository`]: [1, 'explicit'],
  [`${ADAPTER}/rpc/rpc-contract-stack.ts#deployBootstrapTokens#deploy`]: [1, 'explicit'],
  [`${ADAPTER}/rpc/rpc-contract-stack.ts#deployBootstrapTokens#mint`]: [1, 'explicit'],
  [`${ADAPTER}/rpc/rpc-contract-stack.ts#deployBootstrapTokens#approve`]: [1, 'explicit'],
  [`${ADAPTER}/rpc/rpc-contract-stack.ts#deployBootstrapTokens#adminRegisterExternalToken`]: [1, 'explicit'],
  [`${ADAPTER}/operations/dev-token-deployment.ts#deployMissingDefaultTokens#deploy`]: [1, 'guarded'],
  [`${ADAPTER}/operations/dev-token-deployment.ts#deployMissingDefaultTokens#approve`]: [1, 'guarded'],
  [`${ADAPTER}/operations/dev-token-deployment.ts#deployMissingDefaultTokens#adminRegisterExternalToken`]: [1, 'guarded'],
  [`${ADAPTER}/operations/foundation-token-listing.ts#foundationRegisterExternalToken#foundationRegisterExternalToken`]: [1, 'explicit'],
  // The watchtower signs with a wallet on the guarded provider. Both transformer
  // and plain counter-disputes also compute a capped gasLimit before sending.
  'core/node/watchtower/action.ts#submitCounterDisputeTx#watchtowerCounterDispute': [1, 'guarded'],
  'core/node/watchtower/action.ts#publishPaymentSecrets#processBatch': [1, 'guarded'],
  'core/node/watchtower/action.ts#broadcastDirectReveals#revealSecret': [1, 'guarded'],
  // The deploy script: nine planned creations, then the binding and the listings.
  'jurisdictions/scripts/deploy-stack.cjs#main#deploy': [9, 'explicit'],
  'jurisdictions/scripts/deploy-stack.cjs#main#bindShareDepository': [1, 'explicit'],
  'jurisdictions/scripts/deploy-stack.cjs#registerFoundationToken#foundationRegisterExternalToken': [1, 'explicit'],
};

const EXPLICIT_LAST_ARGUMENT = /gasLimit|^plan\.\w+\.send$|^creationSend\(|^cappedSend\(|^cappedOverrides\(/;

const filesOf = (path: string): string[] => {
  const absolute = join(REPO, path);
  if (statSync(absolute).isFile()) return [path];
  return readdirSync(absolute).flatMap(entry => filesOf(join(path, entry)));
};

const sourceFiles = SURFACES.flatMap(filesOf)
  .map(path => relative(REPO, join(REPO, path)))
  .filter(path => /\.(ts|cjs)$/.test(path) && !NOT_A_CHAIN.some(prefix => path.startsWith(prefix)));

const enclosingName = (node: ts.Node): string => {
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current)) return current.name?.getText() ?? 'anonymous';
    if (ts.isVariableDeclaration(current) && current.initializer
      && (ts.isArrowFunction(current.initializer) || ts.isFunctionExpression(current.initializer))) {
      return current.name.getText();
    }
    if (ts.isPropertyAssignment(current) && (ts.isArrowFunction(current.initializer) || ts.isFunctionExpression(current.initializer))) {
      return current.name.getText();
    }
  }
  return 'module';
};

type Site = { key: string; lastArgument: string };
const findSites = (path: string): Site[] => {
  const source = ts.createSourceFile(path, readFileSync(join(REPO, path), 'utf8'), ts.ScriptTarget.Latest, true);
  const sites: Site[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = ts.isPropertyAccessExpression(node.expression)
        ? node.expression.name.text
        : ts.isIdentifier(node.expression) ? node.expression.text : '';
      if (SEND_NAMES.has(callee)) {
        const last = node.arguments.at(-1);
        const text = last ? (ts.isAwaitExpression(last) ? last.expression : last).getText() : '';
        sites.push({ key: `${path}#${enclosingName(node)}#${callee}`, lastArgument: text });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return sites;
};

describe('every send site is bounded by the chain gas cap', () => {
  const sites = sourceFiles.flatMap(findSites);

  test('each place that can send a transaction is listed with its bound', () => {
    const found: Record<string, number> = {};
    for (const { key } of sites) found[key] = (found[key] ?? 0) + 1;
    const listed = Object.fromEntries(Object.entries(SEND_SITES).map(([key, [count]]) => [key, count]));
    expect(found).toEqual(listed);
  });

  test('only the guard hands signed bytes to a node', () => {
    const broadcasts = sourceFiles.flatMap(path =>
      [...readFileSync(join(REPO, path), 'utf8').matchAll(/method: 'broadcastTransaction'|send\(\s*'eth_sendRawTransaction'/g)].map(match => `${path}: ${match[0]}`));
    expect(broadcasts).toEqual(["core/jurisdiction/adapter/kernel/factory.ts: method: 'broadcastTransaction'"]);
  });

  test('an explicit site passes its checked gas limit as the last argument', () => {
    const uncapped = sites.filter(({ key, lastArgument }) =>
      SEND_SITES[key]?.[1] === 'explicit' && !EXPLICIT_LAST_ARGUMENT.test(lastArgument));
    expect(uncapped).toEqual([]);
  });

  test('a guarded site can only reach a provider built with the broadcast guard', () => {
    // The surfaces construct a JSON-RPC provider in three places. One is the
    // guarded class itself; the Stack Manager's two only read (probe, verify).
    const constructions = sourceFiles.flatMap(path =>
      [...readFileSync(join(REPO, path), 'utf8').matchAll(/new (?:ethers\.)?\w*JsonRpcProvider\(/g)].map(match => `${path}: ${match[0]}`));
    expect(constructions.sort()).toEqual([
      'core/jurisdiction/adapter/kernel/factory.ts: new XlnJsonRpcProvider(',
      'core/jurisdiction/adapter/stack-manager/deploy.ts: new JsonRpcProvider(',
      'core/jurisdiction/adapter/stack-manager/deploy.ts: new JsonRpcProvider(',
    ]);
    // The watchtower builds its provider with the same factory and signs only on a JSON-RPC provider.
    const watchtower = readFileSync(join(REPO, 'core/node/watchtower/action.ts'), 'utf8');
    expect(watchtower).toContain('|| ((rpcUrl: string, chainId: number) => createXlnJsonRpcProvider(rpcUrl, chainId));');
    expect(watchtower).toContain("throw new Error('WATCHTOWER_JSON_RPC_PROVIDER_REQUIRED');");
    const guardedFiles = new Set(Object.entries(SEND_SITES)
      .filter(([, [, bound]]) => bound === 'guarded').map(([key]) => String(key.split('#')[0])));
    expect([...guardedFiles].filter(path => path.includes('stack-manager/deploy.ts'))).toEqual([]);
  });
});

describe('the broadcast guard', () => {
  const KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
  const guardedWallet = (chainId: number, blockGasLimit: bigint) => {
    const provider = createXlnJsonRpcProvider('http://127.0.0.1:1', chainId);
    const asked: string[] = [];
    provider.send = async (method: string, params: unknown[]) => {
      asked.push(method);
      if (method === 'eth_getBlockByNumber') return { gasLimit: `0x${blockGasLimit.toString(16)}`, number: '0x10' };
      if (method === 'eth_sendRawTransaction') return Transaction.from(String(params[0])).hash;
      throw new Error(`TEST_PROVIDER_UNANSWERED:${method}`);
    };
    const send = (gasLimit: bigint) => new Wallet(KEY, provider).sendTransaction({
      to: `0x${'22'.repeat(20)}`, value: 1n, nonce: 0, gasLimit, chainId, type: 2, maxFeePerGas: 9n, maxPriorityFeePerGas: 1n,
    });
    return { send, asked, close: () => provider.destroy() };
  };

  test.each([
    [1, 60_000_000n, 16_777_216n],
    [42431, 500_000_000n, 30_000_000n],
    [391337, 6_000_000n, 6_000_000n],
    // An unlisted chain is held to its block.
    [31337, 8_000_000n, 8_000_000n],
    // No rule is assumed for a chain that published none: 20M and 30M fit a 30M block.
    [137, 30_000_000n, 30_000_000n],
  ] as const)('on chain %s with a %s gas block, a transaction over %s gas is refused before the node sees it', async (chainId, block, cap) => {
    const wallet = guardedWallet(chainId, block);
    try {
      await expect(wallet.send(cap + 1n)).rejects.toThrow(`J_GAS_LIMIT_OVER_CAP:gasLimit=${cap + 1n}:cap=${cap}:chainId=${chainId}`);
      expect(wallet.asked).not.toContain('eth_sendRawTransaction');
      await wallet.send(cap);
      expect(wallet.asked.filter(method => method === 'eth_sendRawTransaction')).toHaveLength(1);
    } finally {
      await wallet.close();
    }
  });

  test('a chain that reports no block gas limit broadcasts nothing', async () => {
    const wallet = guardedWallet(1, 0n);
    try {
      await expect(wallet.send(21_000n)).rejects.toThrow('J_BLOCK_GAS_LIMIT_INVALID:0');
      expect(wallet.asked).not.toContain('eth_sendRawTransaction');
    } finally {
      await wallet.close();
    }
  });
});

// A gas estimate and a block gas limit come from one unauthenticated RPC. A
// refusal built on them must stay retryable everywhere, as a simulated revert does.
test.each([
  'J_GAS_ESTIMATE_OVER_CAP:estimate=16777217:cap=16777216',
  'J_GAS_ESTIMATE_INVALID:0',
  'J_GAS_LIMIT_OVER_CAP:gasLimit=16777217:cap=16777216:chainId=1',
  'J_BLOCK_GAS_LIMIT_INVALID:0',
  'J_CHAIN_BLOCK_GAS_LIMIT_INVALID:undefined',
])('%s is reported by name and stays retryable', message => {
  const expected = { category: 'transient', code: 'J_ADAPTER_TRANSIENT', message };
  expect(classifyJAdapterFailure(new Error(message))).toEqual(expected);
  expect(makeJAdapterFailureResult(new Error(message))).toEqual({ success: false, error: message, failure: expected });
  expect(simulationFailure(new Error(message))).toEqual({ success: false, error: message, failure: expected });
});
