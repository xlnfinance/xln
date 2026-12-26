import { cpus, totalmem } from 'node:os';
import { verifyBundledExecutable, verifyBundledFile } from '../packaging/binary-integrity.ts';
import { BRAINVAULT_NATIVE_PROGRESS_ENV, readNativeProgress } from './progress.ts';
import {
  nativeChildEnvironment, readNativeOutput, terminateNativeChildGroup,
  trackNativeChild, type NativeChild,
} from './children.ts';

const INPUT_MAGIC = 0x32435642;
const HEADER_BYTES = 24;
const SALT_BYTES = 32;
const OUTPUT_BYTES = 32;
const MEMORY_BYTES_PER_SHARD = 256 * 1024 * 1024;
const MAX_ACCELERATOR_WORKERS = 256; // Per-process input limit in both Metal and OpenCL.

export type AcceleratorEngine = 'metal' | 'metal-generic' | 'opencl';

export type AcceleratorPlan = Readonly<{
  cpuShards: number;
  cpuWorkers: number;
  acceleratorShards: number;
  acceleratorWorkers: number;
  acceleratorProcesses: number;
}>;

export type NativeHybridPaths = Readonly<{
  packageRoot: string;
  cpuExecutable: string;
  acceleratorExecutable: string;
  metalLibrary?: string;
  openclKernel?: string;
}>;

function boundedWorkers(value: number, shards: number): number {
  return Math.max(1, Math.min(value, shards));
}

/** Hardware-aware defaults; explicit benchmark flags remain available for tuning. */
export function acceleratorPlan(
  engine: AcceleratorEngine,
  shardCount: number,
  requestedCpuWorkers: number,
  cpuCount = cpus().length,
  totalMemory = totalmem(),
): AcceleratorPlan {
  if (!Number.isSafeInteger(shardCount) || shardCount < 1) {
    throw new Error(`BRAINVAULT_ACCELERATOR_SHARDS_INVALID:${shardCount}`);
  }
  if (shardCount === 1) {
    return {
      cpuShards: 0,
      cpuWorkers: 0,
      acceleratorShards: 1,
      acceleratorWorkers: 1,
      acceleratorProcesses: 1,
    };
  }
  const totalGiB = totalMemory / (1024 ** 3);
  const ultra = totalGiB >= 128 && cpuCount >= 24;
  const acceleratorProcesses = engine !== 'opencl' && ultra && shardCount >= 100 ? 8 : 1;

  if (ultra && shardCount >= 100) {
    // The measured 1,000-shard profile is exactly two 40-arena waves in each
    // of eight Metal processes. Even one extra shard can create a third wave;
    // keep the frozen split until a repeated end-to-end profile proves better.
    const acceleratorFraction = engine === 'opencl'
      ? 0.496
      // The exact level-4 profile was separately measured end to end. Do not
      // extrapolate it to unmeasured custom/level-5/level-6 shard counts.
      : engine === 'metal' && shardCount === 10_000 ? 0.80 : 0.64;
    const acceleratorShards = Math.min(shardCount - 1, Math.round(shardCount * acceleratorFraction));
    return {
      cpuShards: shardCount - acceleratorShards,
      cpuWorkers: boundedWorkers(engine === 'opencl' ? Math.min(30, requestedCpuWorkers) : requestedCpuWorkers, shardCount - acceleratorShards),
      acceleratorShards,
      acceleratorWorkers: engine === 'opencl'
        ? Math.min(248, acceleratorShards)
        : Math.min(40, Math.ceil(acceleratorShards / acceleratorProcesses)),
      acceleratorProcesses,
    };
  }

  // Measured on Apple M5 Max (18 CPU / 40 GPU / 64 GiB unified memory):
  // 4 Metal processes × 32 arenas = 32 GiB GPU (+ 4.5 GiB CPU = 36.5 GiB <= 57% RAM),
  // staying cleanly below the ~40 GiB swap cliff while saturating all 40 GPU cores.
  // 768 GPU / 232 CPU on 1,000 shards = 6 exact 128-arena waves (2.73s / 365.9 shards/s,
  // 4.8x faster than CPU-only c-neon).
  if (engine !== 'opencl' && totalGiB >= 60 && cpuCount >= 16 && shardCount >= 100) {
    const maxMetalProcesses = 4;
    const acceleratorShards = Math.min(shardCount - 1, Math.round(shardCount * 0.768));
    return {
      cpuShards: shardCount - acceleratorShards,
      cpuWorkers: boundedWorkers(requestedCpuWorkers, shardCount - acceleratorShards),
      acceleratorShards,
      acceleratorWorkers: Math.min(32, Math.ceil(acceleratorShards / maxMetalProcesses)),
      acceleratorProcesses: maxMetalProcesses,
    };
  }

  // Keep a laptop below roughly 60% of physical RAM: the CPU and GPU share it.
  const memorySlots = Math.max(2, Math.floor((totalMemory * 0.58) / MEMORY_BYTES_PER_SHARD));
  const cpuWorkers = boundedWorkers(Math.min(requestedCpuWorkers, cpuCount, Math.max(1, Math.floor(memorySlots * 0.28))), shardCount - 1);
  const acceleratorWorkers = boundedWorkers(
    Math.max(1, memorySlots - cpuWorkers),
    shardCount - 1,
  );
  const acceleratorFraction = engine === 'opencl' ? 0.50 : 0.62;
  const acceleratorShards = Math.min(shardCount - 1, Math.max(1, Math.round(shardCount * acceleratorFraction)));
  return {
    cpuShards: shardCount - acceleratorShards,
    cpuWorkers: boundedWorkers(cpuWorkers, shardCount - acceleratorShards),
    acceleratorShards,
    acceleratorWorkers: Math.min(acceleratorWorkers, acceleratorShards, MAX_ACCELERATOR_WORKERS),
    acceleratorProcesses: 1,
  };
}

function makeInput(
  password: Uint8Array,
  salts: readonly Uint8Array[],
  first: number,
  count: number,
  workers: number,
  memoryKiB: number,
): Buffer {
  const input = Buffer.alloc(HEADER_BYTES + password.length + (count * SALT_BYTES));
  input.writeUInt32LE(INPUT_MAGIC, 0);
  input.writeUInt32LE(count, 4);
  input.writeUInt32LE(Math.min(workers, count), 8);
  input.writeUInt32LE(password.length, 12);
  input.writeUInt32LE(0, 16);
  input.writeUInt32LE(memoryKiB, 20);
  input.set(password, HEADER_BYTES);
  for (let offset = 0; offset < count; offset += 1) {
    const salt = salts[first + offset];
    if (salt === undefined || salt.length !== SALT_BYTES) throw new Error('BRAINVAULT_ACCELERATOR_SALT_INVALID');
    input.set(salt, HEADER_BYTES + password.length + (offset * SALT_BYTES));
  }
  return input;
}

type NativeJob = Readonly<{
  first: number;
  count: number;
  workers: number;
  executable: string;
  environment?: Readonly<Record<string, string>>;
}>;

async function runJob(
  job: NativeJob,
  input: Buffer,
  children: Set<NativeChild>,
  onProgress?: (completed: number) => void,
): Promise<Readonly<{ first: number; output: Buffer }>> {
  let lastProgress = 0;
  const acceptProgress = onProgress === undefined ? undefined : (completed: number) => {
    if (!Number.isSafeInteger(completed) || completed < 1 || completed > job.count) {
      throw new Error(`BRAINVAULT_NATIVE_PROGRESS_INVALID:${completed}:${lastProgress}:${job.count}`);
    }
    // Parallel native workers can reach stderr out of order. The largest
    // observed counter is the exact completed lower bound; older lines add no
    // information and must not make aggregate progress move backwards.
    if (completed <= lastProgress) return;
    lastProgress = completed;
    onProgress(completed);
  };
  const child = trackNativeChild(Bun.spawn([job.executable], {
    env: nativeChildEnvironment({
      ...job.environment,
      ...(onProgress === undefined ? {} : { [BRAINVAULT_NATIVE_PROGRESS_ENV]: '1' }),
    }),
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  }));
  children.add(child);
  child.stdin.write(input);
  child.stdin.end();
  let output: Buffer | undefined;
  let exitCode: number;
  try {
    const [, , status] = await Promise.all([
      readNativeOutput(child.stdout, job.count * OUTPUT_BYTES).then(buf => {
        output = buf;
        return buf;
      }),
      readNativeProgress(child.stderr, acceptProgress, job.count),
      child.exited,
    ]);
    exitCode = status;
  } catch (error) {
    output?.fill(0);
    await terminateNativeChildGroup([child]);
    throw error;
  }
  if (output === undefined) {
    throw new Error('BRAINVAULT_ACCELERATOR_OUTPUT_MISSING');
  }
  if (exitCode !== 0) {
    output.fill(0);
    throw new Error(`BRAINVAULT_ACCELERATOR_CHILD_FAILED:${exitCode}`);
  }
  if (onProgress !== undefined && lastProgress !== job.count) {
    output.fill(0);
    throw new Error(`BRAINVAULT_NATIVE_PROGRESS_INCOMPLETE:${lastProgress}:${job.count}`);
  }
  const expected = job.count * OUTPUT_BYTES;
  if (output.length !== expected) {
    const actual = output.length;
    output.fill(0);
    throw new Error(`BRAINVAULT_ACCELERATOR_OUTPUT_INVALID:${actual}:${expected}`);
  }
  return { first: job.first, output };
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left[i]! ^ right[i]!;
  return diff === 0;
}

/** Verify one real shard per accelerator process against CPU output. */
export function verifyAcceleratorSamples(
  shards: readonly Uint8Array[],
  sampleIndices: readonly number[],
  cpuSamples: readonly Uint8Array[],
): void {
  if (sampleIndices.length !== cpuSamples.length) {
    throw new Error(`BRAINVAULT_ACCELERATOR_PARITY_MISMATCH:${sampleIndices.length}:${cpuSamples.length}`);
  }
  for (let i = 0; i < sampleIndices.length; i += 1) {
    const shardIndex = sampleIndices[i]!;
    const got = shards[shardIndex];
    const expected = cpuSamples[i];
    if (got === undefined || expected === undefined || !bytesEqual(got, expected)) {
      throw new Error(`BRAINVAULT_ACCELERATOR_PARITY_MISMATCH:${shardIndex}`);
    }
  }
}

export async function deriveHybridNativeShards(options: Readonly<{
  engine: AcceleratorEngine;
  password: Uint8Array;
  salts: readonly Uint8Array[];
  memoryKiB: number;
  requestedCpuWorkers: number;
  paths: NativeHybridPaths;
  onProgress?: (completed: number, total: number) => void;
}>): Promise<Readonly<{ shards: Uint8Array[]; plan: AcceleratorPlan }>> {
  const { engine, password, salts, memoryKiB, requestedCpuWorkers, paths, onProgress } = options;
  if (memoryKiB !== 262144) throw new Error(`BRAINVAULT_ACCELERATOR_MEMORY_UNSUPPORTED:${memoryKiB}`);
  const shardCount = salts.length;
  const plan = acceleratorPlan(engine, shardCount, requestedCpuWorkers);
  const cpuExecutable = verifyBundledExecutable(paths.cpuExecutable, paths.packageRoot);
  const acceleratorExecutable = verifyBundledExecutable(paths.acceleratorExecutable, paths.packageRoot);
  if (engine === 'opencl') {
    if (paths.openclKernel === undefined) throw new Error('BRAINVAULT_OPENCL_KERNEL_MISSING');
    verifyBundledFile(paths.openclKernel, paths.packageRoot);
  } else {
    if (paths.metalLibrary === undefined) throw new Error('BRAINVAULT_METAL_LIBRARY_MISSING');
    verifyBundledFile(paths.metalLibrary, paths.packageRoot);
  }

  const jobs: NativeJob[] = [];
  if (plan.cpuShards > 0) {
    jobs.push({
      first: 0,
      count: plan.cpuShards,
      workers: plan.cpuWorkers,
      executable: cpuExecutable,
    });
  }
  let first = plan.cpuShards;
  for (let processIndex = 0; processIndex < plan.acceleratorProcesses; processIndex += 1) {
    const count = Math.floor(plan.acceleratorShards / plan.acceleratorProcesses)
      + (processIndex < plan.acceleratorShards % plan.acceleratorProcesses ? 1 : 0);
    const simdgroups = count >= 4 ? 4 : count >= 2 ? 2 : 1;
    jobs.push({
      first,
      count,
      workers: Math.min(plan.acceleratorWorkers, count),
      executable: acceleratorExecutable,
      environment: engine === 'opencl' ? {
        BRAINVAULT_OPENCL_BATCH: String(Math.min(plan.acceleratorWorkers, count)),
        BRAINVAULT_OPENCL_JOBS_PER_BLOCK: '1',
        BRAINVAULT_OPENCL_KERNEL_DIR: paths.openclKernel!.slice(0, paths.openclKernel!.lastIndexOf('/')),
      } : {
        BRAINVAULT_METAL_KERNEL: engine === 'metal' ? 'v1special' : 'modern64',
        BRAINVAULT_METAL_PRIVATE: '1',
        BRAINVAULT_METAL_SIMDGROUPS: String(simdgroups),
      },
    });
    first += count;
  }

  const inputs: Buffer[] = [];
  try {
    for (const job of jobs) inputs.push(makeInput(password, salts, job.first, job.count, job.workers, memoryKiB));
  } catch (error) {
    for (const input of inputs) input.fill(0);
    throw error;
  }
  let totalCompleted = 0;
  const children = new Set<NativeChild>();
  let inputsWiped = false;
  const wipeInputs = (): void => {
    if (inputsWiped) return;
    inputsWiped = true;
    for (const input of inputs) input.fill(0);
  };
  let failureRecorded = false;
  let firstFailure: unknown;
  let cancellation: Promise<void> | undefined;
  const tasks = jobs.map((job, index) => {
    let jobCompleted = 0;
    return runJob(job, inputs[index]!, children, onProgress === undefined ? undefined : completed => {
      totalCompleted += completed - jobCompleted;
      jobCompleted = completed;
      onProgress(totalCompleted, shardCount);
    }).catch(async error => {
      if (!failureRecorded) {
        failureRecorded = true;
        firstFailure = error;
        wipeInputs();
        cancellation = terminateNativeChildGroup(children);
      }
      await cancellation;
      throw error;
    });
  });
  let settled: PromiseSettledResult<Readonly<{ first: number; output: Buffer }>>[];
  try {
    settled = await Promise.allSettled(tasks);
  } finally {
    wipeInputs();
  }
  if (failureRecorded) {
    for (const result of settled) if (result.status === 'fulfilled') result.value.output.fill(0);
    throw firstFailure;
  }
  const runs = settled.map(result => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  }).sort((left, right) => left.first - right.first);
  const shards: Uint8Array[] = [];
  try {
    for (const run of runs) {
      for (let offset = 0; offset < run.output.length; offset += OUTPUT_BYTES) {
        shards.push(new Uint8Array(run.output.subarray(offset, offset + OUTPUT_BYTES)));
      }
    }
  } finally {
    for (const run of runs) run.output.fill(0);
  }
  if (shards.length !== shardCount) {
    for (const shard of shards) shard.fill(0);
    throw new Error(`BRAINVAULT_ACCELERATOR_SHARD_COUNT_INVALID:${shards.length}:${shardCount}`);
  }
  const sampleIndices = jobs.filter(job => job.executable === acceleratorExecutable).map(job => job.first);
  if (sampleIndices.length > 0) {
    const sampleSalts = sampleIndices.map(index => salts[index]!);
    const sampleInput = makeInput(password, sampleSalts, 0, sampleSalts.length, Math.min(plan.cpuWorkers || 1, sampleSalts.length), memoryKiB);
    let sampleRun: Readonly<{ first: number; output: Buffer }> | undefined;
    try {
      sampleRun = await runJob(
        { first: 0, count: sampleSalts.length, workers: Math.min(Math.max(1, plan.cpuWorkers), sampleSalts.length), executable: cpuExecutable },
        sampleInput,
        children,
      );
      const cpuSamples: Uint8Array[] = [];
      for (let i = 0; i < sampleIndices.length; i += 1) {
        cpuSamples.push(sampleRun.output.subarray(i * OUTPUT_BYTES, (i + 1) * OUTPUT_BYTES));
      }
      verifyAcceleratorSamples(shards, sampleIndices, cpuSamples);
    } catch (error) {
      for (const shard of shards) shard.fill(0);
      throw error;
    } finally {
      sampleInput.fill(0);
      sampleRun?.output.fill(0);
    }
  }
  return { shards, plan };
}
