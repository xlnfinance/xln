import { rejects } from 'node:assert/strict';
import { expect } from 'chai';
import hre from 'hardhat';
import { STACK_ARTIFACTS, checkRuntimeSize } from '../../../core/jurisdiction/adapter/stack-manager/artifacts.ts';

describe('Production contract sizes', function () {
  for (const { contractName } of Object.values(STACK_ARTIFACTS)) {
    it(`${contractName} leaves at least 500 bytes below EIP-170`, async function () {
      const { deployedBytecode } = await hre.artifacts.readArtifact(contractName);
      expect(checkRuntimeSize(contractName, deployedBytecode)).to.be.at.most(24_076);
    });
  }

  it('counts linked addresses as 20 bytes and rejects the first byte inside the reserve', function () {
    const code = '0x' + '00'.repeat(24_056) + '__$' + 'a'.repeat(34) + '$__';
    expect(checkRuntimeSize('Boundary', code)).to.equal(24_076);
    expect(() => checkRuntimeSize('Boundary', code + '00')).to.throw('STACK_RUNTIME_TOO_LARGE:Boundary:bytes=24077');
  });

  it('rejects missing, empty, truncated and malformed runtime objects', function () {
    for (const code of [undefined, '', '0x', '0xf', 'ffff', '0x__$123$__', '0xgg']) {
      expect(() => checkRuntimeSize('Boundary', code)).to.throw('STACK_RUNTIME_INVALID:Boundary');
    }
  });

  it('enforces the 24 KiB network limit independently of the release margin', async function () {
    const { ethers } = await hre.network.getOrCreate('hardhat');
    // PUSH2 length, PUSH1 zero, RETURN creates a runtime of exactly length zero bytes.
    const deploy = (length: number) => ethers.provider.call({ data: '0x61' + length.toString(16) + '6000f3' });
    expect(ethers.dataLength(await deploy(24_576))).to.equal(24_576);
    await rejects(deploy(24_577), /code size|code is too large/i);
  });
});
