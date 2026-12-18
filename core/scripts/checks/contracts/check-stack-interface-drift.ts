/**
 * frontend/src/lib/stack/stack-interface.json must describe the current contract stack.
 *
 * Always: the part derived from compiled artifacts is rebuilt and must match byte for byte,
 * and the hash of everything the gas measurements depend on (Solidity sources, Foundry
 * tests and profile, the generator) must equal the hash recorded with the measurements.
 * With `--measure`: forge and anvil are run again and every measured number must match;
 * this needs the forge version recorded in the file.
 *
 * Requires fresh artifacts, which `bun run contracts:sync` (the artifact drift check that
 * runs just before this one) leaves behind.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  OUTPUT_PATH, ROOT, buildStatic, measure, measurementInputsHash, serialize, type StackInterface,
} from '../../../../jurisdictions/scripts/stack-interface/generate';

const REGENERATE = 'run `bun run contracts:stack-interface` and commit the result';
const { measured, ...committedStatic } = JSON.parse(readFileSync(join(ROOT, OUTPUT_PATH), 'utf8')) as StackInterface;

const staticPart = await buildStatic();
if (serialize(staticPart) !== serialize(committedStatic)) {
  throw new Error(`STACK_INTERFACE_DRIFT:interface: ${OUTPUT_PATH} no longer matches the compiled stack; ${REGENERATE}`);
}
const inputsSha256 = measurementInputsHash();
if (measured.inputsSha256 !== inputsSha256) {
  throw new Error(
    `STACK_INTERFACE_DRIFT:measurements: gas was measured on inputs ${measured.inputsSha256}, the tree has ${inputsSha256}; ${REGENERATE}`,
  );
}
if (process.argv.includes('--measure')) {
  const fresh = await measure(staticPart);
  if (serialize(fresh) !== serialize(measured)) {
    throw new Error(
      `STACK_INTERFACE_DRIFT:remeasured: numbers differ from the committed ones (committed forge ${measured.toolchain.forge}, ` +
      `local ${fresh.toolchain.forge}); ${REGENERATE}`,
    );
  }
  console.log('STACK_INTERFACE_DRIFT_OK: interface, measurement inputs and re-measured gas match');
} else {
  console.log('STACK_INTERFACE_DRIFT_OK: interface and measurement inputs match');
}
