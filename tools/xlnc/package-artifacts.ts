import { copyFile, cp, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { STACK_ARTIFACTS } from '../../core/jurisdiction/adapter/stack-manager/artifacts';

/** Preserve all relative paths used by the packaged stack verifier. */
export async function copyStackArtifacts(source: string, target: string) {
  await mkdir(target);
  for (const { path } of Object.values(STACK_ARTIFACTS)) {
    const output = join(target, path);
    await mkdir(dirname(output), { recursive: true });
    await copyFile(join(source, path), output);
  }
  await cp(join(source, 'build-info'), join(target, 'build-info'), { recursive: true });
}

if (import.meta.main) {
  const target = Bun.argv[2];
  if (!target || Bun.argv.length !== 3) throw new Error('Usage: bun tools/xlnc/package-artifacts.ts <fresh-artifact-dir>');
  await copyStackArtifacts(join(import.meta.dir, '../../jurisdictions/artifacts'), target);
}
