import { chmodSync, copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { ARCREMOTE_TARGETS, ArcremoteManifest, type ArcremoteTarget, formatManifest } from '@arcremote/shared/release';

export type ArcremoteManifestEntry = NonNullable<ArcremoteManifest['targets'][ArcremoteTarget]>;

const SCRIPT = basename(Bun.main, '.ts');

export const arcremoteDir = resolve(import.meta.dir, '..');
export const repoRoot = resolve(arcremoteDir, '..');
const releaseDir = join(arcremoteDir, '.release');
const installSh = join(arcremoteDir, 'release', 'install.sh');
const envExample = join(arcremoteDir, 'release', '.env.example');

export function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

export function run(cmd: string[], cwd: string): void {
  const result = Bun.spawnSync(cmd, { cwd, stdout: 'inherit', stderr: 'inherit' });
  if (result.exitCode !== 0) fail(`${SCRIPT}: command failed (exit ${result.exitCode}): ${cmd.join(' ')}`);
}

/** The targets named on the command line, in ARCREMOTE_TARGETS order; all of them when none is named. */
export function parseArcremoteTargets(args: string[]): readonly ArcremoteTarget[] {
  const invalid = args.filter((arg) => !(ARCREMOTE_TARGETS as readonly string[]).includes(arg));
  if (invalid.length > 0) {
    fail(`unknown target: ${invalid.join(', ')}\nvalid targets: ${ARCREMOTE_TARGETS.join(', ')}`);
  }
  return args.length > 0 ? ARCREMOTE_TARGETS.filter((target) => args.includes(target)) : ARCREMOTE_TARGETS;
}

export function prepareArcremoteBuild(): void {
  if (Bun.semver.order(Bun.version, '1.3.14') < 0) fail('Bun >= 1.3.14 required');
  const sdkManifest = join(arcremoteDir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'manifest.json');
  if (!existsSync(sdkManifest)) fail(`${sdkManifest} not found: run bun install first`);
  for (const file of [installSh, envExample]) {
    if (!existsSync(file)) fail(`${SCRIPT}: missing ${file}`);
  }
  mkdirSync(releaseDir, { recursive: true });
  copyFileSync(sdkManifest, join(releaseDir, 'claude-manifest.json'));
}

/** Compiles one target, packs it into `<outDir>/arcremote-<version>-<target>.tar.gz` and prints the tarball path. */
export async function buildArcremoteTarball(opts: {
  version: string;
  target: ArcremoteTarget;
  outDir: string;
}): Promise<ArcremoteManifestEntry> {
  const { version, target, outDir } = opts;
  const targetDir = join(releaseDir, target);
  const packDir = join(targetDir, 'arcremote');
  rmSync(targetDir, { recursive: true, force: true });

  run(
    [
      process.execPath,
      'build',
      '--compile',
      '--minify',
      // Bytecode skips parsing at startup; main.ts has top-level await, so it needs ESM.
      '--bytecode',
      '--format=esm',
      `--target=bun-${target}`,
      '--no-compile-autoload-dotenv',
      '--no-compile-autoload-bunfig',
      '--asset',
      '.release/claude-manifest.json',
      '--asset',
      'release/install.sh',
      '--define',
      `ARCREMOTE_VERSION=${JSON.stringify(version)}`,
      'src/main.ts',
      '--outfile',
      `.release/${target}/arcremote/arcremote`,
    ],
    arcremoteDir,
  );

  copyFileSync(envExample, join(packDir, '.env.example'));
  chmodSync(join(packDir, '.env.example'), 0o644);

  mkdirSync(outDir, { recursive: true });
  const tarball = join(outDir, `arcremote-${version}-${target}.tar.gz`);
  run(['tar', '--owner=0', '--group=0', '--numeric-owner', '-czf', tarball, '-C', targetDir, 'arcremote'], repoRoot);
  const bytes = await Bun.file(tarball).bytes();
  const hasher = new Bun.CryptoHasher('sha256');
  hasher.update(bytes);
  console.log(tarball);
  return { file: basename(tarball), sha256: hasher.digest('hex'), size: bytes.byteLength };
}

/** Writes `<outDir>/manifest.json`, keeping the targets of an existing manifest of the same version, and prints its path. */
export async function writeArcremoteManifest(
  outDir: string,
  version: string,
  built: ArcremoteManifest['targets'],
): Promise<ArcremoteManifest['targets']> {
  const manifestPath = join(outDir, 'manifest.json');
  let existing: ArcremoteManifest['targets'] = {};
  if (existsSync(manifestPath)) {
    try {
      const parsed = ArcremoteManifest.safeParse(JSON.parse(await Bun.file(manifestPath).text()));
      if (parsed.success && parsed.data.version === version) existing = parsed.data.targets;
    } catch {
      // unparseable manifest: replaced below
    }
  }
  const targets = { ...existing, ...built };
  const manifestText = formatManifest({ version, targets });
  ArcremoteManifest.parse(JSON.parse(manifestText));
  await Bun.write(manifestPath, manifestText);
  console.log(manifestPath);
  return targets;
}

export function copyInstallScript(outDir: string): void {
  copyFileSync(installSh, join(outDir, 'install.sh'));
  chmodSync(join(outDir, 'install.sh'), 0o755);
}
