import { expect } from 'chai';
import { rejects } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import hre from 'hardhat';
import deployment from '../../scripts/deployment/prepare-court-deployment.cjs';

const { ethers } = await hre.network.getOrCreate('hardhat');
const sender = '0x1000000000000000000000000000000000000001';
const artifactPath = new URL('../../artifacts/solidity/Court.sol/Court.json', import.meta.url);
const createAddress = (nonceBytes) =>
  ethers.getAddress(ethers.dataSlice(ethers.keccak256(ethers.encodeRlp([sender, nonceBytes])), 12));

describe('unsigned first CREATE of the canonical EVM stack', function () {
  it('matches the canonical Court init code and executes its zero-argument constructor in a read-only EVM call', async () => {
    const artifact = readFileSync(artifactPath);
    const factory = await ethers.getContractFactory('Court');
    const draft = await deployment.prepareCourtDeployment({ chainId: '31337', from: sender, nonce: '0' });
    const expectedInitCode = (await factory.getDeployTransaction()).data;
    expect(factory.interface.deploy.inputs).to.have.length(0);
    expect(draft.contract).to.equal('solidity/Court.sol:Court');
    expect(draft.transaction).to.deep.equal({
      type: '0x2', chainId: '0x7a69', nonce: '0x0', from: sender, to: null, value: '0x0', data: expectedInitCode,
    });
    expect(draft.artifactSha256).to.equal(createHash('sha256').update(artifact).digest('hex'));
    expect(draft.initCodeKeccak256).to.equal(ethers.keccak256(expectedInitCode));
    expect(draft.gasQuote).to.equal(null);
    expect(draft.predictedAddress).to.equal(createAddress('0x'));
    const createdCode = await ethers.provider.call({ from: sender, data: draft.transaction.data });
    // Solidity's library deployment embeds its own address in the runtime code.
    expect(createdCode.toLowerCase()).to.include(draft.predictedAddress.slice(2).toLowerCase());
    expect(ethers.dataLength(createdCode)).to.equal(ethers.dataLength(JSON.parse(artifact).deployedBytecode));
    expect(await ethers.provider.getCode(draft.predictedAddress)).to.equal('0x');
    expect(await ethers.provider.getTransactionCount(sender)).to.equal(0);
  });

  it('binds the specified EOA nonce and chain and rejects unusable inputs', async () => {
    const inputs = { chainId: '11155111', from: sender, nonce: '7' };
    const draft = await deployment.prepareCourtDeployment(inputs);
    expect(draft.predictedAddress).to.equal(createAddress('0x07'));
    expect(draft.transaction.chainId).to.equal(ethers.toQuantity(11155111));
    expect(Object.isFrozen(draft.transaction)).to.equal(true);
    for (const change of [{ chainId: '0' }, { nonce: '-1' }, { from: ethers.ZeroAddress }]) {
      await rejects(deployment.prepareCourtDeployment({ ...inputs, ...change }));
    }
  });
});

describe('unsigned EVM deployment through the Foundation registry', function () {
  const cli = fileURLToPath(new URL('../../scripts/deployment/prepare-court-deployment.cjs', import.meta.url));
  for (const custom of [false, true]) {
    it(`matches three actual CREATEs and the installed ${custom ? 'weighted' : 'default'} Foundation board`, async () => {
      const [deployer, recipient, secondMember] = await ethers.getSigners();
      const from = deployer.address;
      const nonce = await deployer.getNonce();
      const board = custom
        ? { entityIds: [recipient.address, secondMember.address], votingThreshold: 3,
            votingPowers: [2, 1], boardChangeDelay: 7, controlChangeDelay: 11, dividendChangeDelay: 13 }
        : { entityIds: [recipient.address], votingThreshold: 1,
            votingPowers: [1], boardChangeDelay: 0, controlChangeDelay: 0, dividendChangeDelay: 0 };
      const dir = mkdtempSync(join(tmpdir(), 'xln-unsigned-board-'));
      let packet;
      try {
        const args = [cli, '--chain-id', '31337', '--from', from, '--nonce', String(nonce), '--foundation', recipient.address];
        if (custom) {
          const boardFile = join(dir, 'board.json');
          writeFileSync(boardFile, JSON.stringify(board));
          args.push('--foundation-board', boardFile);
        }
        // No node URL or signing key; even an ambient deployment board cannot override the draft.
        packet = JSON.parse(execFileSync(process.execPath, args, {
          env: { XLN_FOUNDATION_BOARD_JSON: 'invalid ambient board' }, encoding: 'utf8',
        }));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      const boardBytes = ethers.AbiCoder.defaultAbiCoder().encode(
        ['tuple(uint16,bytes32[],uint16[],uint32,uint32,uint32)'], [[
          board.votingThreshold, board.entityIds.map(id => ethers.zeroPadValue(id, 32)), board.votingPowers,
          board.boardChangeDelay, board.controlChangeDelay, board.dividendChangeDelay,
        ]]);
      const hash = ethers.keccak256(boardBytes);
      expect(packet.scope).to.equal('first_four_evm_creates');
      expect(packet.genesis.foundationRecipient).to.equal(recipient.address);
      expect(packet.genesis.boardHash).to.equal(hash);
      expect(packet.drafts).to.have.length(4);
      const court = await (await ethers.getContractFactory('Court', deployer)).deploy();
      await court.waitForDeployment();
      const verifier = await (await ethers.getContractFactory('HankoVerifier', deployer)).deploy();
      await verifier.waitForDeployment();
      const registryOps = await (await ethers.getContractFactory('EntityRegistryOps', deployer)).deploy();
      await registryOps.waitForDeployment();
      const factory = await ethers.getContractFactory('EntityRegistry', {
        libraries: {
          HankoVerifier: await verifier.getAddress(),
          EntityRegistryOps: await registryOps.getAddress(),
        },
        signer: deployer,
      });
      const registry = await factory.deploy(recipient.address, boardBytes);
      await registry.waitForDeployment();

      for (const [index, contract] of [court, verifier, registryOps, registry].entries()) {
        const draft = packet.drafts[index];
        const tx = contract.deploymentTransaction();
        expect(draft.transaction).to.deep.equal({
          type: '0x2', chainId: ethers.toQuantity(tx.chainId), nonce: ethers.toQuantity(nonce + index),
          from: tx.from, to: tx.to, value: ethers.toQuantity(tx.value), data: tx.data,
        });
        expect(tx.nonce).to.equal(nonce + index);
        expect(draft.initCodeKeccak256).to.equal(ethers.keccak256(tx.data));
        expect(draft.predictedAddress).to.equal(await contract.getAddress());
        expect(await ethers.provider.getCode(draft.predictedAddress)).not.to.equal('0x');
        expect(draft.gasQuote).to.equal(null);
      }
      const foundationId = ethers.toBeHex(await registry.FOUNDATION_ENTITY(), 32);
      expect(await registry.foundationDeployer()).to.equal(recipient.address);
      expect((await registry.getEntityInfo(foundationId)).currentBoardHash).to.equal(hash);
      expect(await registry.boardChangeDelays(hash)).to.equal(BigInt(board.boardChangeDelay));
      expect(await registry.shareDepository()).to.equal(ethers.ZeroAddress);
    });
  }

  it('refuses unusable genesis authority and overflow of the third CREATE nonce', async () => {
    const inputs = { chainId: 31337, from: sender, nonce: 0, foundation: sender };
    for (const change of [
      { foundation: ethers.ZeroAddress }, { boardJson: '' }, { nonce: (1n << 64n) - 3n },
      { boardJson: JSON.stringify({ entityIds: [sender], votingPowers: [1], votingThreshold: 2 }) },
    ]) await rejects(deployment.prepareFoundationDeployments({ ...inputs, ...change }));
  });
});

describe('unsigned full EVM graph matches the ordinary deployment CLI', function () {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const cli = join(root, 'scripts/deployment/prepare-court-deployment.cjs');
  const hardhatManifest = new URL(import.meta.resolve('hardhat/package.json'));
  const hardhat = fileURLToPath(new URL(JSON.parse(readFileSync(hardhatManifest, 'utf8')).bin.hardhat, hardhatManifest));

  for (const testStable of [false, true]) {
    it(`matches mined CREATEs, binding and listings with ${testStable ? 'a new test stablecoin' : 'three existing assets'}`, async function () {
      this.timeout(45_000);
      const dir = mkdtempSync(join(root, '.unsigned-graph-'));
      const server = await hre.network.createServer('hardhat', '127.0.0.1', 0);
      let provider;
      try {
        const { address, port } = await server.listen();
        const url = `http://${address}:${port}`;
        provider = new ethers.JsonRpcProvider(url, undefined, { cacheTimeout: -1 });
        const signer = await provider.getSigner(0);
        const from = await signer.getAddress();
        const factory = (await ethers.getContractFactory('ERC20Mock')).connect(signer);
        const deployToken = async (symbol, decimals) => {
          const token = await factory.deploy(symbol, symbol, decimals, 1n);
          await token.waitForDeployment();
          return { symbol, decimals, address: await token.getAddress() };
        };
        const tokens = testStable
          ? [{ symbol: 'USDT', decimals: 6, deployTestToken: true }]
          : [await deployToken('USDT', 6), await deployToken('WETH', 18), await deployToken('USDC', 6)];
        const start = await signer.getNonce();
        const tokensFile = join(dir, 'tokens.json');
        writeFileSync(tokensFile, JSON.stringify(tokens));
        const packet = JSON.parse(execFileSync(process.execPath, [
          cli, '--chain-id', '31337', '--from', from, '--nonce', String(start), '--foundation', from, '--full-stack', tokensFile,
        ], { env: {}, encoding: 'utf8', maxBuffer: 1024 * 1024 }));
        expect(packet.drafts).to.have.length(testStable ? 10 : 9);
        expect(packet.drafts[5].contract).to.equal('solidity/DepositoryOps.sol:DepositoryOps');
        expect(packet.drafts[8].method).to.equal('bindShareDepository');
        expect(packet.listings).to.have.length(tokens.length);

        // Use unlocked EDR accounts and an isolated port. Run the actual Hardhat entry point in a clean process.
        const config = join(dir, 'hardhat.config.mjs');
        writeFileSync(config, `import base from '../hardhat.config.ts';
export default { ...base, paths: { artifacts: ${JSON.stringify(join(root, 'artifacts'))} }, networks: { parity: { type: 'http', url: ${JSON.stringify(url)} } } };
`);
        const record = join(dir, 'deployment.json');
        const firstBlock = (await provider.getBlockNumber()) + 1;
        await promisify(execFile)(process.execPath, [hardhat, '--config', config, '--network', 'parity', 'run',
          '--no-compile', join(root, 'scripts/deploy-stack.cjs')], {
          cwd: root, timeout: 30_000, env: {
            PATH: process.env.PATH, HOME: dir, HARDHAT_DISABLE_TELEMETRY: '1', XLN_DEPLOY_OUTPUT: record,
            XLN_LISTED_TOKENS: JSON.stringify(tokens),
          },
        });
        const result = JSON.parse(readFileSync(record, 'utf8'));
        const stack = ['account', 'hankoVerifier', 'entityRegistryOps', 'entityRegistry', 'clauseEvaluator', 'depositoryOps', 'hashLadderRegistry', 'depository'];
        expect(result.contracts).to.deep.equal(
          Object.fromEntries(stack.map((name, i) => [name, packet.drafts[i].predictedAddress])),
        );
        const txs = [];
        const lastBlock = await provider.getBlockNumber();
        for (let i = firstBlock; i <= lastBlock; i++) txs.push(...(await provider.getBlock(i, true)).prefetchedTransactions);
        expect(txs.length).to.equal(packet.drafts.length + packet.listings.length);
        for (const [i, draft] of packet.drafts.entries()) {
          const tx = txs[i];
          expect(draft.transaction).to.deep.equal({
            type: ethers.toQuantity(tx.type), chainId: ethers.toQuantity(tx.chainId), nonce: ethers.toQuantity(tx.nonce),
            from: tx.from, to: tx.to, value: ethers.toQuantity(tx.value), data: tx.data,
          });
          expect(tx.nonce).to.equal(start + i);
          expect(draft.gasQuote).to.equal(null);
          if (tx.to === null) {
            const receipt = await provider.getTransactionReceipt(tx.hash);
            expect(draft.predictedAddress).to.equal(receipt.contractAddress);
            expect(draft.initCodeKeccak256).to.equal(ethers.keccak256(tx.data));
            expect(await provider.getCode(draft.predictedAddress)).not.to.equal('0x');
          } else {
            expect(draft.method).to.equal('bindShareDepository');
            expect(draft.calldataKeccak256).to.equal(ethers.keccak256(tx.data));
          }
        }
        const registry = await ethers.getContractAt('EntityRegistry', result.contracts.entityRegistry, signer);
        const depository = await ethers.getContractAt('Depository', result.contracts.depository, signer);
        expect(await depository.entityRegistry()).to.equal(await registry.getAddress());
        expect(await depository.clauseEvaluator()).to.equal(result.contracts.clauseEvaluator);
        expect(await registry.shareDepository()).to.equal(await depository.getAddress());
        const foundation = ethers.toBeHex(await registry.FOUNDATION_ENTITY(), 32);
        expect((await registry.getEntityInfo(foundation)).currentBoardHash).to.equal(packet.genesis.boardHash);
        expect(await registry.entityActionNonces(foundation)).to.equal(BigInt(packet.listings.length));
        for (const [i, intent] of packet.listings.entries()) {
          const tx = txs[packet.drafts.length + i];
          expect(intent.status).to.equal('foundation_hanko_required');
          expect(intent).not.to.have.property('transaction');
          expect(intent.registry).to.equal(tx.to);
          expect(intent.sender).to.equal(tx.from);
          expect(intent.reservedEoaNonce).to.equal(ethers.toQuantity(tx.nonce));
          expect(intent.foundationEntityId).to.equal(foundation);
          expect(intent.actionType).to.equal(await registry.FOUNDATION_REGISTER_TOKEN());
          const args = registry.interface.decodeFunctionData(intent.method, tx.data);
          expect(registry.interface.encodeFunctionData(intent.method, [
            intent.depository, intent.tokenType, intent.contractAddress, intent.externalTokenId, args[4], intent.actionNonce,
          ])).to.equal(tx.data);
          expect(await registry.computeFoundationActionHash(intent.actionType, intent.argumentsHash, intent.actionNonce)).to.equal(intent.actionHash);
          expect(await registry.verifyCurrentHankoSignature(args[4], intent.actionHash)).to.deep.equal([foundation, true]);
          const listed = result.registeredTokens[tokens[i].symbol];
          expect(listed).to.deep.equal({ address: intent.contractAddress, tokenId: intent.expectedTokenId, decimals: intent.expectedDecimals });
          expect((await depository._tokens(listed.tokenId)).contractAddress).to.equal(intent.contractAddress);
        }
      } finally {
        provider?.destroy();
        await server.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it('refuses unusable binding, token policy and unreservable listing nonces', async () => {
    const usdt = { symbol: 'USDT', decimals: 6, address: sender };
    const weth = { symbol: 'WETH', decimals: 18, address: ethers.getCreateAddress({ from: sender, nonce: 0 }) };
    const inputs = { chainId: 31337, from: sender, nonce: 0, foundation: sender, tokens: [usdt, weth] };
    for (const [change, reason] of [
      [{ foundation: ethers.ZeroAddress }, /BINDING_SIGNER_MISMATCH/],
      [{ chainId: 1, tokens: [{ symbol: 'USDT', decimals: 6, deployTestToken: true }] }, /TOKEN_ADDRESS_REQUIRED:USDT/],
      [{ tokens: [usdt, { symbol: 'WETH', decimals: 18, deployTestToken: true }] }, /TOKEN_ADDRESS_REQUIRED:WETH/],
      [{ tokens: [{ ...usdt, decimals: 18 }] }, /USDT_FIRST_REQUIRED/],
      [{ tokens: [weth, usdt] }, /USDT_FIRST_REQUIRED/],
      [{ tokens: [{ ...usdt, address: ethers.ZeroAddress }] }, /TOKEN_ADDRESS_INVALID:USDT/],
      [{ tokens: [{ ...usdt, deployTestToken: true }] }, /TOKEN_FIELDS_INVALID:USDT/],
      [{ tokens: [usdt, { ...weth, address: sender }] }, /TOKEN_DUPLICATE:WETH/],
      [{ tokens: [usdt, weth, { ...weth, address: weth.address.toLowerCase(), symbol: 'USDC' }] }, /TOKEN_DUPLICATE:USDC/],
      [{}, /EXISTING_TOKEN_COLLIDES_WITH_CREATE/],
      [{ nonce: (1n << 64n) - 11n }, /NONCE_INVALID/],
    ]) await rejects(deployment.prepareStackDeployment({ ...inputs, ...change }), reason);
    // Eight CREATEs, one binding and two listings consume eleven consecutive nonces.
    const edge = await deployment.prepareStackDeployment({ ...inputs, nonce: (1n << 64n) - 12n });
    expect(BigInt(edge.listings[1].reservedEoaNonce)).to.equal((1n << 64n) - 2n);
  });
});
