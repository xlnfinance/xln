/** How a person likes to look; kept in this browser. */

import { isUnknownRecord } from '@xln/frontend/lib/utils/boundary/index';
import type { ReserveShape } from '../graph3d/state';

export type ViewSettings = {
	theme: 'light' | 'dark';
	reserves: ReserveShape;
	bars: 'close' | 'spread';
	/** `story`: what changed, a long run in parts. `changes`: every change. `frames`: every committed frame. */
	detail: 'story' | 'changes' | 'frames';
	/** A ring in the colour of the Runtime whose record a participant is read from. */
	owners: boolean;
	turning: boolean;
};

const KEY = 'xln-network-view-v3';
export const DEFAULT_SETTINGS: ViewSettings = { theme: 'dark', reserves: 'stick', bars: 'close', detail: 'story', owners: false, turning: false };

const CHOICES: { [Name in keyof ViewSettings]: ReadonlyArray<ViewSettings[Name]> } = {
	theme: ['light', 'dark'], reserves: ['ingots', 'sphere', 'stick'], bars: ['close', 'spread'], detail: ['story', 'changes', 'frames'], owners: [false, true], turning: [false, true],
};

const isSettings = (value: unknown): value is ViewSettings => isUnknownRecord(value)
	&& Object.keys(value).length === Object.keys(CHOICES).length
	&& Object.entries(CHOICES).every(([name, allowed]) => (allowed as readonly unknown[]).includes(value[name]));

export const readSettings = (): ViewSettings => {
	const saved = localStorage.getItem(KEY);
	if (!saved) return DEFAULT_SETTINGS;
	const value: unknown = JSON.parse(saved);
	if (!isSettings(value)) throw new Error('NETWORK_VIEW_SETTINGS_INVALID');
	return value;
};
export const writeSettings = (settings: ViewSettings): void => localStorage.setItem(KEY, JSON.stringify(settings));
