// Compile a disposable candidate from the real Depository and its pinned build input.
import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import solc from 'solc';
import { getBytes, Interface, keccak256, toUtf8Bytes, type InterfaceAbi } from 'ethers';

const jurisdictions = join(import.meta.dir, '../../../jurisdictions');
const domainType = 'EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)';
const batchType = 'DepositoryBatch(bytes32 entityId,uint256 nonce,bytes32 encodedBatchHash)';
type LinkReferences = Record<string, Record<string, Array<{ start: number; length: number }>>>;
type ContractArtifact = {
  abi: InterfaceAbi;
  buildInfoId: string;
  inputSourceName: string;
  deployedBytecode: string;
  deployedLinkReferences: LinkReferences;
};

function replaceOnce(source: string, before: string, after: string) {
  const first = source.indexOf(before);
  assert(first >= 0 && first === source.lastIndexOf(before), `Depository source anchor changed: ${before.trim()}`);
  return source.replace(before, after);
}

function applyBatchChange(source: string): string {
  let patched = replaceOnce(source,
    'bytes32 public constant DOMAIN_SEPARATOR = keccak256("XLN_DEPOSITORY_HANKO_V1");',
    `function DOMAIN_SEPARATOR() public view returns (bytes32) {
    return keccak256(abi.encode(keccak256("${domainType}"), keccak256("XLN"), keccak256("1"), block.chainid, address(this)));
  }`);
  patched = replaceOnce(patched, 'Batch memory batch = abi.decode(encodedBatch, (Batch));',
    '(bytes32 entityId, Batch memory batch) = abi.decode(encodedBatch, (bytes32, Batch));');
  patched = replaceOnce(patched,
    `bytes32 batchHash = Account.computeBatchHankoHash(DOMAIN_SEPARATOR, encodedBatch, nonce);
    (bytes32 entityId, bool hankoValid) =`,
    `bytes32 structHash = keccak256(abi.encode(keccak256("${batchType}"), entityId, nonce, keccak256(encodedBatch)));
    bytes32 batchHash = keccak256(abi.encodePacked(hex"1901", DOMAIN_SEPARATOR(), structHash));
    (bytes32 certifiedEntity, bool hankoValid) =`);
  return replaceOnce(patched, 'if (!hankoValid || entityId == bytes32(0)) revert E4();',
    'if (!hankoValid || entityId == bytes32(0) || certifiedEntity != entityId) revert E4();');
}

async function assertCurrentSources(sources: Record<string, { content: string }>) {
  for (const [name, { content }] of Object.entries(sources)) {
    if (!name.startsWith('project/contracts/')) continue;
    const live = await Bun.file(join(jurisdictions, name.replace(/^project\//, ''))).text();
    assert(live === content, `Canonical build input is stale for ${name}`);
  }
}

export async function compileCandidate() {
  const artifact = await Bun.file(join(jurisdictions, 'artifacts/contracts/Depository.sol/Depository.json')).json() as ContractArtifact;
  const info = await Bun.file(join(jurisdictions, 'artifacts/build-info', `${artifact.buildInfoId}.json`)).json();
  const input = info.input;
  const sourceName = artifact.inputSourceName;
  assert(solc.version().startsWith(info.solcLongVersion), `Unexpected solc: ${solc.version()}`);
  await assertCurrentSources(input.sources);
  const patched = applyBatchChange(input.sources[sourceName].content);
  input.sources[sourceName] = { content: patched };
  input.settings.outputSelection = { [sourceName]: { Depository: ['abi', 'evm.bytecode', 'evm.deployedBytecode'] } };
  const output = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = output.errors?.filter((item: { severity: string }) => item.severity === 'error') ?? [];
  assert(errors.length === 0, errors.map((item: { formattedMessage: string }) => item.formattedMessage).join('\n'));
  const contract = output.contracts[sourceName].Depository;
  const abi = contract.abi as InterfaceAbi;
  assert.equal(new Interface(abi).getFunction('processBatch')!.selector, '0x7a4ef025');
  const candidateRuntime = contract.evm.deployedBytecode.object as string;
  const candidateBytes = candidateRuntime.length / 2;
  assert(candidateBytes <= 24_576, `Depository candidate is ${candidateBytes} bytes`);
  return { abi, bytecode: `0x${contract.evm.bytecode.object}`, deployedLinkReferences: artifact.deployedLinkReferences,
    review: { compiler: solc.version(), baseRuntimeBytes: getBytes(artifact.deployedBytecode.replace(/__\$[0-9a-f]{34}\$__/gi, '0'.repeat(40))).length,
      candidateRuntimeBytes: candidateBytes, candidateSourceHash: keccak256(toUtf8Bytes(patched)) } };
}

if (import.meta.main) console.log(JSON.stringify((await compileCandidate()).review, null, 2));
