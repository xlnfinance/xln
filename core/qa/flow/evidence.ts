/**
 * What one recorded run of a flow looks like on disk and on the page. Plain JSON files, no database:
 *   index.json            one summary per flow and wallet, the newest run
 *   runs/<id>/run.json    the whole run; pictures and videos sit beside it
 */
import {
  requireArray, requireBoolean, requireBoundaryInteger, requireBoundaryRecord, requireString, requireStringArray,
} from '../../protocol/boundary-validation';
import { FLOWS, WALLETS, type Wallet } from './catalog';

/** One readable line about a machine, with the raw facts behind it. */
export type MachineLine = { machine: 'Runtime' | 'Entity' | 'Account' | 'Chain'; text: string; details: string[] };

export type FlowStep = {
  title: string;
  /** Offset from the start of the test. */
  startMs: number;
  durationMs: number;
  status: 'running' | 'passed' | 'failed';
  pictures: string[];
  machines: MachineLine[];
  consoleErrors: string[];
  /** What could not be recorded and why. */
  gaps: string[];
  error: string;
};

export type FlowTest = {
  /** The spec, relative to the repository. */
  file: string;
  title: string;
  /** The spec switched its video off: only its steps, times and result are kept. */
  hidden: boolean;
  startedAt: number;
  durationMs: number;
  status: 'running' | 'passed' | 'failed';
  steps: FlowStep[];
  videos: { file: string; startMs: number }[];
};

type FlowStatus = 'waiting' | 'running' | 'passed' | 'failed';

export type FlowSummary = {
  id: string;
  flow: string;
  wallet: Wallet;
  status: FlowStatus;
  startedAt: number;
  durationMs: number;
  commit: string;
  /** The recorded code had uncommitted changes. */
  dirty: boolean;
  /** The step in progress, or the one that failed. */
  step: string;
};

export type FlowRun = FlowSummary & { tests: FlowTest[]; log: string };

const code = 'FLOW_EVIDENCE_INVALID';
const integer = (value: unknown): number => requireBoundaryInteger(value, code);
const text = (value: unknown): string => {
  if (typeof value !== 'string') throw new Error(code);
  return value;
};
const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T => {
  const found = allowed.find(item => item === value);
  if (found === undefined) throw new Error(code);
  return found;
};
const RUN_ID = '[a-z0-9]+(?:-[a-z0-9]+)*';
const PICTURE_OR_VIDEO = '[a-z0-9]+(?:[-/][a-z0-9]+)*\\.(?:jpg|webm)';
/** Everything a reader may ask for, relative to the evidence root. */
export const EVIDENCE_PATH = new RegExp(`^(?:index\\.json|runs/${RUN_ID}/(?:run\\.json|${PICTURE_OR_VIDEO}))$`);

/** Files are named by the recorder; anything else could point outside the run directory. */
const file = (value: unknown): string => {
  const name = requireString(value, code);
  if (!new RegExp(`^${PICTURE_OR_VIDEO}$`).test(name)) throw new Error(code);
  return name;
};
const list = <T>(value: unknown, decode: (entry: unknown) => T): T[] => requireArray(value, code).map(decode);

const decodeMachine = (value: unknown): MachineLine => {
  const row = requireBoundaryRecord(value, code);
  return {
    machine: oneOf(row['machine'], ['Runtime', 'Entity', 'Account', 'Chain']),
    text: requireString(row['text'], code),
    details: requireStringArray(row['details'], code),
  };
};

const decodeStep = (value: unknown): FlowStep => {
  const row = requireBoundaryRecord(value, code);
  return {
    title: requireString(row['title'], code),
    startMs: integer(row['startMs']),
    durationMs: integer(row['durationMs']),
    status: oneOf(row['status'], ['running', 'passed', 'failed']),
    pictures: list(row['pictures'], file),
    machines: list(row['machines'], decodeMachine),
    consoleErrors: requireStringArray(row['consoleErrors'], code),
    gaps: requireStringArray(row['gaps'], code),
    error: text(row['error']),
  };
};

export const decodeFlowTest = (value: unknown): FlowTest => {
  const row = requireBoundaryRecord(value, code);
  const spec = requireString(row['file'], code);
  if (!/^(?:ui\/|frontend\/)?tests\/(?:[\w-]+\/)*[\w.-]+\.spec\.ts$/.test(spec)) throw new Error(code);
  return {
    file: spec,
    title: requireString(row['title'], code),
    hidden: requireBoolean(row['hidden'], code),
    startedAt: integer(row['startedAt']),
    durationMs: integer(row['durationMs']),
    status: oneOf(row['status'], ['running', 'passed', 'failed']),
    steps: list(row['steps'], decodeStep),
    videos: list(row['videos'], entry => {
      const video = requireBoundaryRecord(entry, code);
      return { file: file(video['file']), startMs: integer(video['startMs']) };
    }),
  };
};

const decodeSummary = (value: unknown): FlowSummary => {
  const row = requireBoundaryRecord(value, code);
  const id = requireString(row['id'], code);
  if (!new RegExp(`^${RUN_ID}$`).test(id)) throw new Error(code);
  return {
    id,
    flow: requireString(row['flow'], code),
    wallet: oneOf(row['wallet'], WALLETS),
    status: oneOf(row['status'], ['waiting', 'running', 'passed', 'failed']),
    startedAt: integer(row['startedAt']),
    durationMs: integer(row['durationMs']),
    commit: text(row['commit']),
    dirty: requireBoolean(row['dirty'], code),
    step: text(row['step']),
  };
};

export const decodeFlowRun = (value: unknown): FlowRun => {
  const row = requireBoundaryRecord(value, code);
  return { ...decodeSummary(value), tests: list(row['tests'], decodeFlowTest), log: text(row['log']) };
};

/** Evidence of a flow that has since left the catalogue is not shown. */
export const decodeFlowIndex = (value: unknown): FlowSummary[] =>
  list(requireBoundaryRecord(value, code)['runs'], decodeSummary)
    .filter(run => FLOWS.some(flow => flow.id === run.flow));

export const newestRun = (runs: readonly FlowSummary[], flow: string, wallet: Wallet): FlowSummary | undefined =>
  runs.filter(run => run.flow === flow && run.wallet === wallet).sort((a, b) => b.startedAt - a.startedAt)[0];
