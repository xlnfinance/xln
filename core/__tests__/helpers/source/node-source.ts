import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Source of the node processes for wiring tests. A process split over files reads as one text. */
const ORCHESTRATOR_ROOT = join(import.meta.dir, '../../../node/orchestrator');

const readJoined = (files: readonly string[]): string =>
  files.map(file => readFileSync(join(ORCHESTRATOR_ROOT, file), 'utf8')).join('\n');

export const readMarketMakerNodeModule = (file: string): string => readJoined([file]);

export const readMarketMakerNodeSource = (): string =>
  readJoined([
    'mm-node.ts',
    'market-maker/node/mm-node-core.ts',
    'market-maker/node/mm-node-health.ts',
    'market-maker/node/mm-node-run.ts',
  ]);

// hub-node.ts goes last so declaration-order slices keep ending inside it.
export const readHubNodeSource = (): string =>
  readJoined([
    'hub/node/token-catalog.ts',
    'hub/node/hub-jurisdiction-binding.ts',
    'hub/node/hub-mesh-plan.ts',
    'hub/node/hub-reserves.ts',
    'hub/node/hub-http.ts',
    'hub-node.ts',
  ]);
