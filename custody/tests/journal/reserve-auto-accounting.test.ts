import { expect, test } from 'bun:test';
import { registerAttribution } from './reserve-attribution.cases';
import { registerRestarts } from './reserve-restarts.cases';
import { registerRpcRecovery } from './reserve-rpc.cases';
import { registerFinality } from './reserve-finality.cases';
import { registerDomains } from './reserve-domains.cases';
import { registerLateClaims } from './reserve-late-claims.cases';
import { registerCatchUp } from './reserve-catchup.cases';

// Keep one Bun suite, in the original registration order, even when running just this file.
const suite = { expect, test };
registerAttribution(suite);
registerRestarts(suite);
registerRpcRecovery(suite);
registerFinality(suite);
registerDomains(suite);
registerLateClaims(suite);
registerCatchUp(suite);
