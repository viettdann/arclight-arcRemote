import { z } from 'zod';

export const ARCREMOTE_TARGETS = ['linux-x64', 'linux-arm64', 'darwin-arm64'] as const;
export type ArcremoteTarget = (typeof ARCREMOTE_TARGETS)[number];

export const ARCREMOTE_VERSION_HEADER = 'x-arcremote-version';
export const ARCREMOTE_TARGET_HEADER = 'x-arcremote-target';

/** A binary built from a release, as opposed to `dev` (run from source); only those take part in updates. */
export function isReleaseVersion(version: string): boolean {
  return /^\d+\.\d+\.\d+/.test(version);
}

/** Compares major.minor.patch only; a build that is not a release runs from source and counts as the newest. */
export function isVersionAtLeast(version: string, min: string): boolean {
  if (!isReleaseVersion(version)) return true;
  const have = version.split(/[.-]/, 3).map(Number);
  const want = min.split('.', 3).map(Number);
  for (let i = 0; i < 3; i++) {
    const a = have[i] ?? 0;
    const b = want[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

export const ArcremoteManifest = z.object({
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  targets: z.partialRecord(
    z.enum(ARCREMOTE_TARGETS),
    z.object({
      file: z.string().regex(/^[A-Za-z0-9._-]+$/),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      size: z.number().int().positive(),
    }),
  ),
});
export type ArcremoteManifest = z.infer<typeof ArcremoteManifest>;

export function isArcremoteTarget(s: string): s is ArcremoteTarget {
  return (ARCREMOTE_TARGETS as readonly string[]).includes(s);
}

/** The manifest.json text: one line per target in ARCREMOTE_TARGETS order, so a rebuild of one target changes one line. */
export function formatManifest(m: ArcremoteManifest): string {
  const lines = ARCREMOTE_TARGETS.flatMap((target) => {
    const entry = m.targets[target];
    if (!entry) return [];
    const fields = [
      `"file": ${JSON.stringify(entry.file)}`,
      `"sha256": ${JSON.stringify(entry.sha256)}`,
      `"size": ${JSON.stringify(entry.size)}`,
    ].join(', ');
    return [`    ${JSON.stringify(target)}: {${fields}}`];
  });
  return `{\n  "version": ${JSON.stringify(m.version)},\n  "targets": {\n${lines.join(',\n')}\n  }\n}\n`;
}

export const UpdateArcremoteErrorCode = z.enum([
  'not_supervised',
  'update_in_progress',
  'up_to_date',
  'no_target',
  'download_failed',
  'size_mismatch',
  'checksum_mismatch',
  'upgrade_refused',
  'turns_running',
]);
export type UpdateArcremoteErrorCode = z.infer<typeof UpdateArcremoteErrorCode>;

export const UpdateArcremoteError = z.object({ code: UpdateArcremoteErrorCode, message: z.string() });
export type UpdateArcremoteError = z.infer<typeof UpdateArcremoteError>;

export const UpdateArcremoteResponse = z.object({ version: z.string() });
export type UpdateArcremoteResponse = z.infer<typeof UpdateArcremoteResponse>;
