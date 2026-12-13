import type { Stats } from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  FILE_TEXT_MAX_BYTES,
  FILES_DIR_MAX_ENTRIES,
  type ProjectFileEntry,
  type ProjectFilesResponse,
  type ProjectFileTextResponse,
} from '@arcremote/shared/api';

export type ProjectFileErrorCode =
  | 'invalid_path'
  | 'path_outside_project'
  | 'file_not_found'
  | 'not_a_directory'
  | 'not_a_file'
  | 'file_too_large'
  | 'binary_file'
  | 'unsupported_file'
  | 'permission_denied';

const STATUS: Record<ProjectFileErrorCode, 400 | 403 | 404 | 413 | 415> = {
  invalid_path: 400,
  path_outside_project: 403,
  file_not_found: 404,
  not_a_directory: 400,
  not_a_file: 400,
  file_too_large: 413,
  binary_file: 415,
  unsupported_file: 415,
  permission_denied: 403,
};

export class ProjectFileError extends Error {
  readonly code: ProjectFileErrorCode;
  readonly status: 400 | 403 | 404 | 413 | 415;

  constructor(code: ProjectFileErrorCode, message: string) {
    super(message);
    this.name = 'ProjectFileError';
    this.code = code;
    this.status = STATUS[code];
  }
}

/** Only these are served raw, each with its own type: nothing else may reach the browser as bytes it could sniff. */
const IMAGE_TYPES: Record<string, string> = {
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
};

// Listing .git shows only git's internals; the git panel covers the repository.
const SKIPPED_DIRS = new Set(['.git']);

const nameOrder = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

function inside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : root + sep);
}

interface ResolvedProjectPath {
  /** The project folder with every symlink followed. */
  root: string;
  /** Every symlink followed; checked to be inside the project's real folder. */
  absolute: string;
  /** As the browser named it, normalized, POSIX-shaped, `''` for the project folder. */
  relative: string;
}

/** The trust boundary for every file route: a path from the browser never reaches outside the project, through `..` or a symlink. */
export async function resolveProjectPath(projectPath: string, input: string): Promise<ResolvedProjectPath> {
  if (input.includes('\0')) throw new ProjectFileError('invalid_path', 'The path contains a NUL byte.');
  if (isAbsolute(input)) throw new ProjectFileError('invalid_path', 'The path must be relative to the folder.');
  const root = await realpath(projectPath).catch(() => {
    throw new ProjectFileError('file_not_found', `The folder ${projectPath} no longer exists.`);
  });
  const lexical = resolve(root, input);
  if (!inside(root, lexical)) throw new ProjectFileError('path_outside_project', `${input} is outside this folder.`);
  const absolute = await realpath(lexical).catch(() => {
    throw new ProjectFileError('file_not_found', `${input} does not exist.`);
  });
  if (!inside(root, absolute)) {
    throw new ProjectFileError('path_outside_project', `${input} links to a place outside this folder.`);
  }
  return { root, absolute, relative: relative(root, lexical).split(sep).join('/') };
}

function deniedAsError(path: string) {
  return (error: unknown): never => {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM') {
      throw new ProjectFileError('permission_denied', `arcremote may not read ${path || 'this folder'}.`);
    }
    if (code === 'ENOENT') throw new ProjectFileError('file_not_found', `${path} does not exist.`);
    throw error;
  };
}

async function entryKind(
  path: string,
  symlink: boolean,
  info: Stats | null,
  root: string,
): Promise<'dir' | 'file' | 'other'> {
  if (info === null) return 'other';
  if (symlink) {
    const real = await realpath(path).catch(() => null);
    if (real === null || !inside(root, real)) return 'other';
  }
  if (info.isDirectory()) return 'dir';
  return info.isFile() ? 'file' : 'other';
}

export async function listProjectDir(projectPath: string, input: string): Promise<ProjectFilesResponse> {
  const target = await resolveProjectPath(projectPath, input);
  if (!(await stat(target.absolute).catch(deniedAsError(target.relative))).isDirectory()) {
    throw new ProjectFileError('not_a_directory', `${target.relative} is not a folder.`);
  }
  const dirents = (
    await readdir(target.absolute, { withFileTypes: true }).catch(deniedAsError(target.relative))
  ).filter((dirent) => !(dirent.isDirectory() && SKIPPED_DIRS.has(dirent.name)));
  const entries: ProjectFileEntry[] = await Promise.all(
    dirents.map(async (dirent) => {
      const path = join(target.absolute, dirent.name);
      const info = await stat(path).catch(() => null);
      const kind = await entryKind(path, dirent.isSymbolicLink(), info, target.root);
      return { name: dirent.name, kind, size: kind === 'file' && info ? info.size : 0 };
    }),
  );
  entries.sort((a, b) => {
    if ((a.kind === 'dir') !== (b.kind === 'dir')) return a.kind === 'dir' ? -1 : 1;
    return nameOrder.compare(a.name, b.name);
  });
  const truncated = entries.length > FILES_DIR_MAX_ENTRIES;
  return {
    path: target.relative,
    entries: truncated ? entries.slice(0, FILES_DIR_MAX_ENTRIES) : entries,
    truncated,
  };
}

async function projectFile(projectPath: string, input: string): Promise<ResolvedProjectPath & { size: number }> {
  const target = await resolveProjectPath(projectPath, input);
  const info = await stat(target.absolute).catch(deniedAsError(target.relative));
  if (!info.isFile()) throw new ProjectFileError('not_a_file', `${target.relative || '.'} is not a file.`);
  return { ...target, size: info.size };
}

export async function readProjectTextFile(projectPath: string, input: string): Promise<ProjectFileTextResponse> {
  const file = await projectFile(projectPath, input);
  if (file.size > FILE_TEXT_MAX_BYTES) {
    throw new ProjectFileError('file_too_large', `${file.relative} is too large to show.`);
  }
  const bytes = await readFile(file.absolute).catch(deniedAsError(file.relative));
  if (bytes.includes(0)) throw new ProjectFileError('binary_file', `${file.relative} is not a text file.`);
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new ProjectFileError('binary_file', `${file.relative} is not UTF-8 text.`);
  }
  return { path: file.relative, content, size: bytes.byteLength };
}

export async function openProjectImage(projectPath: string, input: string): Promise<Response> {
  const type = IMAGE_TYPES[extname(input).toLowerCase()];
  if (type === undefined) throw new ProjectFileError('unsupported_file', `${input} is not an image this viewer shows.`);
  const file = await projectFile(projectPath, input);
  return new Response(Bun.file(file.absolute).stream(), {
    headers: { 'content-type': type, 'content-length': String(file.size), 'cache-control': 'no-cache' },
  });
}
