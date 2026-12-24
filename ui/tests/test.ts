import { expect, test as base } from '@playwright/test';
import { flowStep, recordFlows } from '../../tests/utils/flow/recorder.mts';

/** The wallet tests, recorded step by step when the QA page asks for it. */
export const test = recordFlows(base);
export { expect, flowStep };
export type { Browser, BrowserContext, Locator, Page, WebSocket } from '@playwright/test';
