import { safeStringify } from '../../../core/protocol/serialization';
import { executeEntityRoutingSemanticVectors } from './cases';

// Reserve stdout for the exact JSON oracle, including when J finality logs.
process.env['XLN_LOG_LEVEL'] = 'error';
process.stdout.write(`${safeStringify(await executeEntityRoutingSemanticVectors(), 2)}\n`);

