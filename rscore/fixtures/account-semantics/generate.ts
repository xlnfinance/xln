import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { safeStringify } from '../../../core/protocol/serialization';
import { executeLendingAccountSemanticVector } from './lending';
import { executeCreditRequestAccountSemanticVector } from './credit-request';
import { executeCrossJAccountSemanticVector } from './cross-j';
import { executeCrossJRouteHashAccountSemanticVector } from './cross-j-route-hash';
import { executeRebalanceSettlementAccountSemanticVector } from './rebalance-settlement';
import { executeSwapOfferIdAccountSemanticVector } from './swap-offer-id';
import { executeAccountRefusalSemanticVector } from './refusals';
import { executeAccountDoorVector } from './door';

const fixtures = [
  ['lending-v1.json', await executeLendingAccountSemanticVector()],
  ['credit-request-v1.json', await executeCreditRequestAccountSemanticVector()],
  ['cross-j-v1.json', await executeCrossJAccountSemanticVector()],
  ['cross-j-route-hash-v1.json', await executeCrossJRouteHashAccountSemanticVector()],
  ['rebalance-settlement-v1.json', await executeRebalanceSettlementAccountSemanticVector()],
  ['swap-offer-id-v1.json', await executeSwapOfferIdAccountSemanticVector()],
  ['refusals-v1.json', await executeAccountRefusalSemanticVector()],
  ['door-v1.json', executeAccountDoorVector()],
] as const;
for (const [name, fixture] of fixtures) {
  const target = join(import.meta.dir, name);
  await writeFile(target, `${safeStringify(fixture, 2)}\n`, 'utf8');
  process.stdout.write(`${target}\n`);
}
