import { safeStringify } from '../../../core/protocol/serialization';
import { executeMeshVector } from './mesh';

await Bun.write(`${import.meta.dir}/mesh-v1.json`, `${safeStringify(await executeMeshVector(), 1)}\n`);
