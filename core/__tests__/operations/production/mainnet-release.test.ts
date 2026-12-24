import { afterEach, expect, test } from 'bun:test';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const repoRoot = resolve(import.meta.dir, '../../../..');
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

/** What the deploy script sends to the host: the shared functions, then the release script. */
const hostScript = Bun.spawnSync({
  cmd: ['/bin/bash', '-c', 'source scripts/lib/start-common.sh; declare -f xln_require_free_disk; cat scripts/operations/mainnet-release.sh'], cwd: repoRoot,
}).stdout.toString();

const write = (path: string, text: string, mode = 0o644): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, mode);
};

/**
 * A real-funds host with real Git, real folders and the real web installer. Bun, PM2 and the start script only write
 * down which release called them and how. Every version pins its own Bun, record and origin.
 */
const createHost = () => {
  const home = mkdtempSync(join(tmpdir(), 'xln-mainnet-release-'));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const work = join(home, 'work');
  const releases = join(home, 'xln-releases');
  const calls = join(home, 'calls');
  const command = (cwd: string, ...cmd: string[]): string => {
    const result = Bun.spawnSync({ cmd, cwd, stdout: 'pipe', stderr: 'pipe' });
    expect(result.exitCode, `${cmd.join(' ')}\n${result.stderr.toString()}`).toBe(0);
    return result.stdout.toString().trim();
  };
  const record = `printf '%s\\n' "$(basename "$PWD") $name $*" >> "$CALLS"\ncase "$name $*" in $FAIL_AT) exit 41 ;; esac\n`;
  write(join(home, 'bin/pm2'), `#!/bin/sh\nname=pm2\n${record}case "$1" in
  pid) cat "$HOME/running" 2>/dev/null ;;
  start) echo 4242 > "$HOME/running" ;;
esac\nexit 0\n`, 0o755);
  // Free KiB, one line per question; the last line answers every later one.
  const setFree = (...kib: number[]): void => writeFileSync(join(home, 'free'), kib.map(value => `${value}\n`).join(''));
  setFree(50_000_000);
  write(join(home, 'bin/df'), `#!/bin/sh
echo 'Filesystem 1024-blocks Used Available Capacity Mounted on'
echo "/dev/disk 99999999 1 $(head -1 "$HOME/free") 1% /"
if [ "$(wc -l < "$HOME/free")" -gt 1 ]; then sed 1d "$HOME/free" > "$HOME/free.next" && mv "$HOME/free.next" "$HOME/free"; fi
`, 0o755);

  command(home, 'git', 'init', '--bare', '-b', 'main', 'origin.git');
  command(home, 'git', 'clone', 'origin.git', 'work');
  command(work, 'git', 'config', 'user.name', 'Release Test');
  command(work, 'git', 'config', 'user.email', 'release@example.invalid');
  write(join(work, '.gitignore'), 'frontend/build/\nui/dist/\njurisdictions/build-tron/\n');
  write(join(work, 'scripts/operations/start-mainnet.sh'), `name=start-mainnet.sh\n${record}`);
  write(join(work, 'scripts/lib/limit-host-logs.sh'), `name=limit-host-logs.sh\n${record}`);
  mkdirSync(join(work, 'scripts/deployment'));
  copyFileSync(join(repoRoot, 'scripts/deployment/web-artifacts.sh'), join(work, 'scripts/deployment/web-artifacts.sh'));

  const publish = (version: number): string => {
    write(join(home, `.local/share/xln/toolchains/bun-1.0.${version}/bun`), `#!/bin/sh\nname=bun-1.0.${version}\n${record}`, 0o755);
    write(join(work, 'package.json'), `{\n  "name": "xln",\n  "packageManager": "bun@1.0.${version}"\n}\n`);
    command(work, 'git', 'add', '.');
    command(work, 'git', '-c', 'commit.gpgsign=false', 'commit', '-qm', `version ${version}`);
    command(work, 'git', 'push', '-q', 'origin', 'main');
    if (!existsSync(join(home, 'xln'))) command(home, 'git', 'clone', 'origin.git', 'xln');
    return command(work, 'git', 'rev-parse', 'HEAD');
  };
  const run = (env: Record<string, string>, failAt: string) => {
    writeFileSync(calls, '');
    const result = Bun.spawnSync({
      cmd: ['/bin/sh', '-c', hostScript], cwd: home, stdout: 'pipe', stderr: 'pipe',
      env: { PATH: `${join(home, 'bin')}:${process.env['PATH']}`, HOME: home, STATE_ROOT: '/state', CALLS: calls, FAIL_AT: failAt, ...env },
    });
    return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString(), calls: readFileSync(calls, 'utf8').split('\n').filter(Boolean) };
  };
  const rollout = (version: number, commit: string, failAt = 'never') => {
    for (const app of ['frontend/build', 'ui/dist', 'ui/dist/ui2']) {
      for (const [file, text] of [['index.html', `wallet ${version}`], ['runtime.js', 'runtime'], ['account-worker.js', 'worker']] as const) {
        write(join(work, app, file), text);
      }
    }
    write(join(work, 'jurisdictions/build-tron/contracts.json'), `tron ${version}`);
    const uploads = { TVM_ARCHIVE: join(home, 'tvm'), WEB_ARCHIVE: join(home, 'web') };
    command(work, 'tar', '-czf', uploads.TVM_ARCHIVE, 'jurisdictions/build-tron');
    command(work, 'bash', 'scripts/deployment/web-artifacts.sh', 'pack', uploads.WEB_ARCHIVE);
    const result = run({ EXPECTED_DEPLOY_SHA: commit, RECORD_SHA256: `record${version}`, ORIGIN: `https://v${version}.example`, ...uploads }, failAt);
    expect(Object.values(uploads).filter(existsSync), 'uploads left on the host').toEqual([]);
    return result;
  };
  const marker = (name: string): string | null => existsSync(join(releases, name)) ? readFileSync(join(releases, name), 'utf8').trim() : null;
  return {
    home, releases, publish, rollout, marker, setFree,
    rollback: (failAt = 'never') => run({ EXPECTED_DEPLOY_SHA: '' }, failAt),
    serves: (commit: string) => ['frontend/build/index.html', 'ui/dist/index.html', 'jurisdictions/build-tron/contracts.json']
      .map(file => readFileSync(join(releases, commit, file), 'utf8')),
    folders: () => readdirSync(releases, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort(),
  };
};

const started = (version: number, commit: string) => `${commit} pm2 start scripts/operations/start-mainnet.sh --name xln-mainnet --interpreter bash ` +
  `--max-memory-restart 900M --no-treekill --kill-timeout 60000 --restart-delay 5000 -- /state/records/record${version}.json record${version} https://v${version}.example`;

test('an update proves itself before the switch, and the way back is the earlier release with its own files, Bun and record', () => {
  const host = createHost();
  const first = host.publish(1);
  const initial = host.rollout(1, first);
  expect(initial.code, initial.err).toBe(0);
  const checks = (version: number, commit: string) => [
    `${commit} start-mainnet.sh --plan /state/records/record${version}.json record${version} https://v${version}.example`,
    `${commit} bun-1.0.${version} core/node/orchestrator/orchestrator.ts --preflight-jurisdictions /state/records/record${version}.json`,
    `${commit} bun-1.0.${version} -e console.log(Date.now())`,
    `${commit} pm2 pid xln-mainnet`,
  ];
  const health = (version: number, commit: string) => [
    started(version, commit),
    `${commit} pm2 save`,
    `${commit} bun-1.0.${version} scripts/deployment/watch-prod-bootstrap.ts http://127.0.0.1:28080/api/health 900000`,
  ];
  // Only an update limits the logs: the way back may lead to a release without the script.
  const updateChecks = (version: number, commit: string) => checks(version, commit).toSpliced(2, 0, `${commit} limit-host-logs.sh `);
  expect(initial.calls).toEqual([`${first} bun-1.0.1 install --frozen-lockfile`, ...updateChecks(1, first), ...health(1, first)]);

  const second = host.publish(2);
  const update = host.rollout(2, second);
  expect(update.code, update.err).toBe(0);
  expect(update.calls).toEqual([
    `${second} bun-1.0.2 install --frozen-lockfile`, ...updateChecks(2, second), `${second} pm2 delete xln-mainnet`, ...health(2, second),
  ]);
  expect(update.out).toContain(`DEPLOY_MAINNET_RELEASE ${second} record2 https://v2.example\n`);
  expect(host.serves(first)).toEqual(['wallet 1', 'wallet 1', 'tron 1']);
  expect(host.serves(second)).toEqual(['wallet 2', 'wallet 2', 'tron 2']);

  // The way back must not need GitHub.
  renameSync(join(host.home, 'origin.git'), join(host.home, 'unreachable.git'));
  const back = host.rollback();
  expect(back.code, back.err).toBe(0);
  expect(back.calls).toEqual([...checks(1, first), `${first} pm2 delete xln-mainnet`, ...health(1, first)]);
  expect(back.out).toContain(`DEPLOY_MAINNET_RELEASE ${first} record1 https://v1.example\n`);
  expect([host.marker('healthy'), host.marker('previous')]).toEqual([`${first} record1 https://v1.example`, null]);
  // The refused release keeps its folder and with it the evidence of what went wrong.
  expect(host.folders()).toEqual([first, second].sort());

  const again = host.rollback();
  expect(again.code).toBe(1);
  expect(again.err).toContain('DEPLOY_MAINNET_NO_PREVIOUS_RELEASE');
  expect(again.calls).toEqual([]);
}, 30_000);

test('whatever refuses an update does so while the old release runs from an untouched folder', () => {
  const host = createHost();
  const first = host.publish(1);
  expect(host.rollout(1, first).code).toBe(0);
  const second = host.publish(2);
  for (const refusal of ['*install --frozen-lockfile', 'start-mainnet.sh --plan*', '*--preflight-jurisdictions*', 'limit-host-logs.sh*', 'pm2 delete*']) {
    const update = host.rollout(2, second, refusal);
    expect(update.code, refusal).toBe(41);
    expect(update.calls.filter(call => call.includes(' pm2 start ')), refusal).toEqual([]);
    expect(host.serves(first), refusal).toEqual(['wallet 1', 'wallet 1', 'tron 1']);
  }
  writeFileSync(join(host.releases, second, 'package.json'), '{}\n');
  const edited = host.rollout(2, second);
  expect(edited.err).toContain('REMOTE_DEPLOY_DIRTY_SOURCE');
  host.publish(3);
  const overtaken = host.rollout(2, second);
  expect(overtaken.err).toContain('REMOTE_DEPLOY_NOT_MAIN_TIP');
  for (const refused of [edited, overtaken]) {
    expect(refused.code).toBe(1);
    expect(refused.calls).toEqual([]);
  }
}, 30_000);

test('a release that never became healthy is neither a way back nor kept after the next healthy one', () => {
  const host = createHost();
  const commits = [1, 2, 3].map(version => {
    const commit = host.publish(version);
    const result = host.rollout(version, commit, version === 2 ? '*watch-prod-bootstrap.ts*' : 'never');
    expect(result.code, result.err).toBe(version === 2 ? 41 : 0);
    if (version === 2) expect([host.marker('healthy'), host.marker('previous')?.split(' ')[1]]).toEqual([null, 'record1']);
    return commit;
  });
  expect([host.marker('healthy'), host.marker('previous')]).toEqual([
    `${commits[2]} record3 https://v3.example`, `${commits[0]} record1 https://v1.example`,
  ]);
  expect(host.folders()).toEqual([commits[0]!, commits[2]!].sort());

  // A way back that fails its own health check stays the way back.
  expect(host.rollback('*watch-prod-bootstrap.ts*').code).toBe(41);
  expect(host.marker('previous')).toBe(`${commits[0]} record1 https://v1.example`);
}, 30_000);

test('a disk below what the next start requires refuses an update and a way back while the old release runs', () => {
  const host = createHost();
  const commits = [1, 2].map(version => {
    const commit = host.publish(version);
    expect(host.rollout(version, commit).code).toBe(0);
    return commit;
  });
  const markers = [`${commits[1]} record2 https://v2.example`, `${commits[0]} record1 https://v1.example`];
  const enough = 5 * 1024 * 1024;
  const third = host.publish(3);

  host.setFree(enough - 1);
  const refused = host.rollout(3, third);
  expect([refused.code, refused.calls]).toEqual([1, []]);
  expect(refused.err).toContain(`INSUFFICIENT_DISK_FREE available_kb=${enough - 1} required_kb=${enough}`);
  // Nothing of the new release may take the last space of a serving one.
  expect(host.folders()).toEqual([...commits].sort());

  // Installing the release took the space.
  host.setFree(enough, enough - 1);
  const filled = host.rollout(3, third);
  host.setFree(enough - 1);
  const back = host.rollback();
  for (const late of [filled, back]) {
    expect(late.code).toBe(1);
    expect(late.err).toContain('INSUFFICIENT_DISK_FREE');
    expect(late.calls.some(call => call.includes('--preflight-jurisdictions'))).toBe(true);
    expect(late.calls.filter(call => call.includes(' pm2 '))).toEqual([]);
  }
  expect([host.marker('healthy'), host.marker('previous')]).toEqual(markers);

  host.setFree(enough);
  expect(host.rollout(3, third).code).toBe(0);
}, 30_000);

test('the log limits are written once, and a host that refuses them is named before a rollout ends anything', () => {
  const home = mkdtempSync(join(tmpdir(), 'xln-log-limits-'));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  for (const name of ['systemctl', 'journalctl', 'pm2']) write(join(home, 'bin', name), `#!/bin/sh\necho "${name} $*" >> "$CALLS"\n`, 0o755);
  // The script of the host with /etc moved into the test, beside the one file that it reads.
  const program = join(home, 'scripts/lib/limit-host-logs.sh');
  write(program, readFileSync(join(repoRoot, 'scripts/lib/limit-host-logs.sh'), 'utf8').replace('etc=/etc', `etc=${home}/etc`));
  const rotation = readFileSync(join(repoRoot, 'scripts/deployment/nginx/logrotate.conf'), 'utf8');
  write(join(home, 'scripts/deployment/nginx/logrotate.conf'), rotation);
  const run = () => {
    const calls = join(home, 'calls');
    writeFileSync(calls, '');
    const result = Bun.spawnSync({ cmd: ['/bin/bash', '-c', 'umask 077; exec bash "$0"', program], stdout: 'pipe', stderr: 'pipe', env: { PATH: `${join(home, 'bin')}:/usr/bin:/bin`, CALLS: calls } });
    return { code: result.exitCode, err: result.stderr.toString(), calls: readFileSync(calls, 'utf8').split('\n').filter(Boolean) };
  };
  writeFileSync(join(home, 'etc'), 'not a folder');
  const refused = run();
  expect([refused.code, refused.calls]).toEqual([1, []]);
  // The copy that refuses is the one to run: another checkout on the host can hold older limits.
  expect(refused.err).toContain('HOST_LOG_LIMIT_NOT_WRITTEN:');
  expect(refused.err).toContain(`sudo -H bash ${program}\n`);
  rmSync(join(home, 'etc'));

  const first = run();
  expect(first.code, first.err).toBe(0);
  expect(readFileSync(join(home, 'etc/systemd/journald.conf.d/xln-limits.conf'), 'utf8')).toStartWith('[Journal]\nSystemMaxUse=200M\n');
  expect(readFileSync(join(home, 'etc/xln/nginx-logrotate.conf'), 'utf8')).toBe(rotation);
  expect(rotation).toContain('size 100M');
  const minutely = join(home, 'etc/cron.d/xln-nginx-logrotate');
  expect(readFileSync(minutely, 'utf8')).toMatch(/^\* \* \* \* \* root \/usr\/sbin\/logrotate .* \/etc\/xln\/nginx-logrotate\.conf\n$/);
  // The operator without root has to read what root wrote, or every rollout would ask for root again.
  expect(statSync(minutely).mode & 0o777).toBe(0o644);
  expect(first.calls).toContain('systemctl restart systemd-journald');
  expect(first.calls).toContain('pm2 set pm2-logrotate:max_size 20M');
  expect(run().calls).not.toContain('systemctl restart systemd-journald');
}, 30_000);
