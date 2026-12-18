import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { safeStringify } from '../../../core/protocol/serialization';
import { executeUsdReferenceAnchorVector } from './usd-reference-anchor';

const target = join(import.meta.dir, 'usd-reference-anchor-v1.json');
await writeFile(target, `${safeStringify(executeUsdReferenceAnchorVector(), 2)}\n`, 'utf8');
process.stdout.write(`${target}\n`);
