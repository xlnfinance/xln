// Public GitHub data only. Reject incomplete responses instead of accepting an older success.
const repository = 'xlnfinance/xln';
const workflow = 'build-and-test.yml';
const api = `https://api.github.com/repos/${repository}`;

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function readRun(value: unknown, sha: string) {
  if (!record(value) || !positive(value.run_number) || !positive(value.run_attempt) ||
    !record(value.repository) || value.repository.full_name !== repository ||
    !record(value.head_repository) || value.head_repository.full_name !== repository ||
    value.path !== `.github/workflows/${workflow}` || value.event !== 'push' ||
    value.head_branch !== 'main' || value.head_sha !== sha) {
    throw new Error('DEPLOY_CI_IDENTITY_MISMATCH');
  }
  return {
    number: value.run_number, attempt: value.run_attempt, status: value.status, conclusion: value.conclusion,
    updatedAt: value.updated_at,
  };
}

type PushOptions = { allowAncestor?: boolean; compare?: unknown };

export function latestGreenPush(
  sha: string,
  tip: unknown,
  response: unknown,
  options?: PushOptions,
) {
  if (!/^[0-9a-f]{40}$/.test(sha) || !record(tip) || typeof tip.sha !== 'string') {
    throw new Error('DEPLOY_CI_NOT_MAIN_TIP');
  }
  if (tip.sha !== sha) {
    if (!options?.allowAncestor) throw new Error('DEPLOY_CI_NOT_MAIN_TIP');
    const compare = options.compare;
    const isAncestor = record(compare) && compare.status === 'ahead' && positive(compare.ahead_by);
    if (!isAncestor) throw new Error('DEPLOY_CI_NOT_MAIN_ANCESTOR');
  }
  if (!record(response) || !Array.isArray(response.workflow_runs) || !positive(response.total_count) ||
    response.total_count !== response.workflow_runs.length) throw new Error('DEPLOY_CI_MISSING_OR_INCOMPLETE');
  const runs = response.workflow_runs.map((item: unknown) => readRun(item, sha));
  runs.sort((a, b) => b.number - a.number || b.attempt - a.attempt);
  const latest = runs[0];
  if (!latest || (runs[1]?.number === latest.number && runs[1].attempt === latest.attempt)) {
    throw new Error('DEPLOY_CI_AMBIGUOUS');
  }
  const label = `${sha} run=${latest.number} attempt=${latest.attempt}`;
  if (latest.status !== 'completed' || latest.conclusion !== 'success') {
    throw new Error(`DEPLOY_CI_NOT_GREEN ${label} status=${String(latest.status)} result=${String(latest.conclusion)}`);
  }
  return { label, updatedAt: latest.updatedAt };
}

export function requireGreenPush(sha: string, tip: unknown, response: unknown, options?: PushOptions): string {
  return `DEPLOY_CI_OK ${latestGreenPush(sha, tip, response, options).label}`;
}

async function github(path: string): Promise<unknown> {
  const token = process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim();
  const response = await fetch(api + path, {
    headers: {
      Accept: 'application/vnd.github+json',
      'Cache-Control': 'no-cache',
      'User-Agent': 'xln-deploy',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    signal: AbortSignal.timeout(15_000), redirect: 'error',
  });
  if (!response.ok) throw new Error(`DEPLOY_CI_GITHUB_HTTP_${response.status}`);
  return response.json();
}

if (import.meta.main) {
  let allowAncestor = false;
  let sha = '';
  for (const arg of process.argv.slice(2)) {
    if (arg === '--allow-ancestor') {
      allowAncestor = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`DEPLOY_CI_ARG_INVALID:${arg}`);
    } else if (!sha) {
      sha = arg;
    } else {
      throw new Error(`DEPLOY_CI_ARG_INVALID:${arg}`);
    }
  }
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('DEPLOY_CI_HEAD_INVALID');
  const query = `branch=main&event=push&head_sha=${sha}&per_page=100`;
  const [tip, runs] = await Promise.all([
    github('/commits/main'),
    github(`/actions/workflows/${workflow}/runs?${query}`),
  ]);
  const compare =
    allowAncestor && record(tip) && typeof tip.sha === 'string' && tip.sha !== sha
      ? await github(`/compare/${sha}...main`)
      : undefined;
  console.log(requireGreenPush(sha, tip, runs, { allowAncestor, compare }));
}
