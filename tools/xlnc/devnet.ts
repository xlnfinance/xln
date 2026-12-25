import { resolve } from 'node:path';
import {
  assertBesuVersion,
  fullNodeArgs,
  initializeNetwork,
  OBSERVER,
  readNetwork,
  validatorNodes,
  XLNC,
} from './network';

const [action, out, node, extra] = Bun.argv.slice(2);
const besu = process.env['XLNC_BESU_BIN'];
if (!besu || !process.env['JAVA_HOME']) throw new Error('XLNC_REQUIRES_XLNC_BESU_BIN_AND_JAVA_HOME');
const usage = 'Usage: bun --no-env-file tools/xlnc/devnet.ts init <fresh-dir> | run <dir> <number|observer>';
if (!out || extra !== undefined) throw new Error(usage);
const root = resolve(out);
if (action === 'init' && node === undefined) {
  const { validators } = await initializeNetwork(root, besu, XLNC);
  console.log(`XLNC_READY:${root} validators=${validators.join(',')}`);
} else if (action === 'run') {
  const network = await readNetwork(root);
  const index = node === OBSERVER ? OBSERVER : (await validatorNodes(root)).find(i => String(i + 1) === node);
  if (index === undefined) throw new Error(usage);
  if (!process.execve) throw new Error('XLNC_REQUIRES_EXECVE');
  await assertBesuVersion(besu);
  process.execve(besu, [besu, ...fullNodeArgs(network, root, index)], process.env);
} else {
  throw new Error(usage);
}
