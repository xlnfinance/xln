/** The recordings anyone may open: the public list, one of its files, or a file from disk. */

import type { RecordingEntry, RecordingCard } from '@xln/core/scenarios/recording';
import { decodeRecording, isRecordingKind, RECORDING_EXTENSION } from '@xln/core/scenarios/recording';
import { decodeNetworkTrail, type NetworkTrail } from '@xln/frontend/lib/network3d/timeline/networkTimelineSource';
import { siteOrigin } from '@xln/core/support/site-origin';
import { isUnknownRecord } from '@xln/frontend/lib/utils/boundary/index';
import { publishedCatalog } from './recording-catalog';

export type RecordingCatalog = ReadonlyMap<number, { symbol: string; decimals: number }>;
export type OpenRecording = RecordingCard & {
	runtimes: Array<{ name: string; trail: NetworkTrail }>;
	readonly catalog?: RecordingCatalog;
	/** A live window can identify a particular balance even when it has no shared unit. */
	readonly catalogFor?: (source: string) => RecordingCatalog | undefined;
};
export type { RecordingEntry };

/** Served from the root of the site, beside the wallet and not inside it; an installed wallet reads the same public files from the site. */
const FOLDER = '/recordings';
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

const isEntry = (value: unknown): value is RecordingEntry => isUnknownRecord(value)
	&& typeof value['id'] === 'string' && ID.test(value['id'])
	&& typeof value['title'] === 'string' && typeof value['see'] === 'string'
	&& isRecordingKind(value['kind'])
	&& ['runtimes', 'participants', 'frames', 'bytes'].every(key => Number.isSafeInteger(value[key]));

const fetched = async (path: string): Promise<Response> => {
	const response = await fetch(`${siteOrigin()}${FOLDER}/${path}`);
	if (!response.ok) throw new Error(`RECORDING_UNAVAILABLE:${path}:${response.status}`);
	return response;
};

export const parseRecordingList = (list: unknown): RecordingEntry[] => {
	if (!Array.isArray(list) || !list.every(isEntry)) throw new Error('RECORDING_LIST_INVALID');
	return list;
};

export const listRecordings = async (): Promise<RecordingEntry[]> => parseRecordingList(await (await fetched('index.json')).json());

export const readRecording = async (bytes: Uint8Array): Promise<OpenRecording> => {
	const recording = await decodeRecording(bytes, decodeNetworkTrail);
	const catalog = publishedCatalog(bytes);
	// The encoder copies enumerable card fields. Keep viewer metadata outside the file.
	if (catalog) Object.defineProperty(recording, 'catalog', { value: catalog });
	return recording;
};

export const fetchRecording = async (id: string): Promise<OpenRecording> => {
	if (!ID.test(id)) throw new Error(`RECORDING_ID_INVALID:${id}`);
	return readRecording(new Uint8Array(await (await fetched(`${id}${RECORDING_EXTENSION}`)).arrayBuffer()));
};
