import { join } from 'node:path';
import type { ArcremoteManifest } from '@arcremote/shared/release';
import {
  arcremoteDir,
  buildArcremoteTarball,
  copyInstallScript,
  parseArcremoteTargets,
  prepareArcremoteBuild,
  repoRoot,
  writeArcremoteManifest,
} from './build-arcremote-tarball';

const distDir = join(repoRoot, 'dist');

const targets = parseArcremoteTargets(process.argv.slice(2));
const { version } = (await Bun.file(join(arcremoteDir, 'package.json')).json()) as { version: string };
prepareArcremoteBuild();

const built: ArcremoteManifest['targets'] = {};
for (const target of targets) {
  built[target] = await buildArcremoteTarball({ version, target, outDir: distDir });
}

await writeArcremoteManifest(distDir, version, built);
copyInstallScript(distDir);
