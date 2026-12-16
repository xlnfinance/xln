import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { safeStringify } from '../../../core/protocol/serialization';
import { executeCrossJEntityKindsGroupD } from './group-d';
import { executeCrossJRefusals } from './refusals';

const write = async (name: string, text: string): Promise<void> => {
  const target = join(import.meta.dir, name);
  await writeFile(target, text, 'utf8');
  process.stdout.write(`${target}\n`);
};
await write('group-d-v1.json', `${safeStringify(await executeCrossJEntityKindsGroupD(), 2)}\n`);
const refusals = (await executeCrossJRefusals()).map(row => safeStringify(row));
await write('refusals-v1.json', `[\n${refusals.join(',\n')}\n]\n`);
