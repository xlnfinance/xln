import { deserializeTaggedJson, safeStringify } from '../../protocol/serialization';
import { requireBoundaryRecord } from '../../protocol/boundary-validation';
import type { CompiledClause } from './types';
import { compileCustomContract } from './compiler';

/** The wallet gives up after 30 seconds; the compiler stops before that. */
const COMPILE_LIMIT_MS = 25_000;

/**
 * solc is one long synchronous call, and its input comes from anybody. It runs in a process of its own, so the server
 * keeps answering meanwhile and can end it. That process gets no environment of the server, hence none of its secrets.
 */
export const compileInProcess = async (
  source: string,
  contractName: string,
  limitMs = COMPILE_LIMIT_MS,
): Promise<CompiledClause> => {
  const child = Bun.spawn([process.execPath, import.meta.path], {
    env: {}, stdin: new Blob([safeStringify({ source, contractName })]), stdout: 'pipe', stderr: 'pipe',
  });
  let late = false;
  const timer = setTimeout(() => { late = true; child.kill('SIGKILL'); }, limitMs);
  try {
    const [answer, diagnostic, exitCode] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    if (late) throw new Error(`CLAUSE_COMPILE_TIMEOUT:${limitMs}`);
    if (exitCode !== 0) throw new Error(`CLAUSE_COMPILER_EXITED:${exitCode}:${diagnostic.slice(-500)}`);
    const reply = requireBoundaryRecord(deserializeTaggedJson(answer), 'CLAUSE_COMPILER_REPLY');
    if (typeof reply['error'] === 'string') throw new Error(reply['error']);
    return requireBoundaryRecord(reply['artifact'], 'CLAUSE_COMPILER_ARTIFACT') as CompiledClause;
  } finally {
    clearTimeout(timer);
  }
};

if (import.meta.main) {
  const job = requireBoundaryRecord(deserializeTaggedJson(await Bun.stdin.text()), 'CLAUSE_COMPILER_JOB');
  const reply = await compileCustomContract(String(job['source']), String(job['contractName'])).then(
    artifact => ({ artifact }),
    (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
  );
  await Bun.write(Bun.stdout, safeStringify(reply));
}
