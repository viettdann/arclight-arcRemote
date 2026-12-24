import { constants, type Stats } from 'node:fs';
import { access, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  FILE_TEXT_MAX_BYTES,
  FILES_DIR_MAX_ENTRIES,
  FILES_ZIP_MAX_BYTES,
  FILES_ZIP_MAX_ENTRIES,
  type ProjectFileEntry,
  type ProjectFilesResponse,
  type ProjectFileTextResponse,
} from '@arcremote/shared/api';
import { type ZipEntry, zipStream } from './zip';

export type ProjectFileErrorCode =
  | 'invalid_path'
  | 'path_outside_project'
  | 'file_not_found'
  | 'not_a_directory'
  | 'not_a_file'
  | 'file_too_large'
  | 'binary_file'
  | 'unsupported_file'
  | 'permission_denied'
  | 'folder_too_large';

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
  folder_too_large: 413,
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

/** The image route serves only these, each with its own type. */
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

/** The page route's types, so an HTML page's styles, scripts, fonts and media work; any other file goes out as plain bytes. */
const PAGE_TYPES: Record<string, string> = {
  ...IMAGE_TYPES,
  '.css': 'text/css; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.otf': 'font/otf',
  '.pdf': 'application/pdf',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.webm': 'video/webm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

// Listing .git shows only git's internals; the git panel covers the repository.
const SKIPPED_DIRS = new Set(['.git']);
// A folder zip also leaves out installed packages, which alone would push a project past the zip caps.
const ZIP_SKIPPED_DIRS = new Set([...SKIPPED_DIRS, 'node_modules']);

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
  return rawFileResponse(await projectFile(projectPath, input), type);
}

/** Any project file for the HTML preview frame; the server's CSP sandbox, not this, keeps a page's scripts off the app's origin. */
export async function openProjectPageFile(projectPath: string, input: string): Promise<Response> {
  const file = await projectFile(projectPath, input);
  return rawFileResponse(file, PAGE_TYPES[extname(file.relative).toLowerCase()] ?? 'application/octet-stream');
}

function rawFileResponse(file: { absolute: string; size: number }, type: string): Response {
  return new Response(Bun.file(file.absolute).stream(), {
    headers: { 'content-type': type, 'content-length': String(file.size), 'cache-control': 'no-cache' },
  });
}

/** `attachment` with an ASCII fallback and the exact UTF-8 name, so no file name can break the header. */
function attachment(name: string): string {
  const fallback = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

interface ZipSource extends ZipEntry {
  absolute: string;
}

/** Every folder and readable file under `target`, refused up front past the caps: once the zip streams, an error can only cut it short. */
async function collectZipSources(target: ResolvedProjectPath): Promise<ZipSource[]> {
  const sources: ZipSource[] = [];
  let bytes = 0;
  // Inside a node_modules the packages are what was asked for, nested node_modules included.
  const skipped = target.relative.split('/').includes('node_modules') ? SKIPPED_DIRS : ZIP_SKIPPED_DIRS;
  const tooLarge = () =>
    new ProjectFileError(
      'folder_too_large',
      `${target.relative || 'This folder'} holds more than ${FILES_ZIP_MAX_ENTRIES} files or ${FILES_ZIP_MAX_BYTES / 1024 ** 3} GiB; download a smaller folder.`,
    );
  // How an error names a path: relative to the project, as everywhere else.
  const shown = (name: string) => [target.relative, name].filter(Boolean).join('/');
  const visit = async (dir: string, prefix: string): Promise<void> => {
    const dirents = await readdir(dir, { withFileTypes: true }).catch(deniedAsError(shown(prefix.slice(0, -1))));
    dirents.sort((a, b) => nameOrder.compare(a.name, b.name));
    for (const dirent of dirents) {
      if (dirent.isDirectory() && skipped.has(dirent.name)) continue;
      const path = join(dir, dirent.name);
      const name = `${prefix}${dirent.name}`;
      const real = dirent.isSymbolicLink() ? await realpath(path).catch(() => null) : path;
      if (real === null || !inside(target.root, real)) continue;
      const info = await stat(real).catch(() => null);
      if (info === null) continue;
      if (info.isDirectory()) {
        // A linked folder is left out rather than followed: it can loop back on itself.
        if (dirent.isSymbolicLink()) continue;
        sources.push({ name, dir: true, mtime: info.mtime, mode: info.mode, absolute: real });
        if (sources.length > FILES_ZIP_MAX_ENTRIES) throw tooLarge();
        await visit(path, `${name}/`);
      } else if (info.isFile()) {
        await access(real, constants.R_OK).catch(deniedAsError(shown(name)));
        bytes += info.size;
        sources.push({ name, dir: false, mtime: info.mtime, mode: info.mode, absolute: real });
        if (sources.length > FILES_ZIP_MAX_ENTRIES || bytes > FILES_ZIP_MAX_BYTES) throw tooLarge();
      }
    }
  };
  await visit(target.absolute, '');
  return sources;
}

/** A file streams as is; a folder streams as a zip, without .git or node_modules. */
export async function downloadProjectPath(projectPath: string, input: string): Promise<Response> {
  const target = await resolveProjectPath(projectPath, input);
  const info = await stat(target.absolute).catch(deniedAsError(target.relative));
  // The name the browser used, not a symlink target's.
  const name = basename(target.relative || target.root);
  if (info.isFile()) {
    await access(target.absolute, constants.R_OK).catch(deniedAsError(target.relative));
    return new Response(Bun.file(target.absolute).stream(), {
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(info.size),
        'content-disposition': attachment(name),
        'cache-control': 'no-store',
      },
    });
  }
  if (!info.isDirectory()) throw new ProjectFileError('not_a_file', `${target.relative} is not a file or a folder.`);
  const sources = await collectZipSources(target);
  const zip = zipStream(sources, async (entry) => {
    const { absolute } = entry as ZipSource;
    // Checked again at read time: the file may have been swapped for a link out of the project since the walk.
    const real = await realpath(absolute).catch(() => null);
    if (real === null || !inside(target.root, real)) return null;
    return (await stat(real).catch(() => null))?.isFile() ? Bun.file(real).stream() : null;
  });
  return new Response(zip, {
    headers: {
      'content-type': 'application/zip',
      'content-disposition': attachment(`${name}.zip`),
      'cache-control': 'no-store',
    },
  });
}
