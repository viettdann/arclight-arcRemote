/** Half-open `[start, end)` offsets into a file name, sorted and merged. */
export interface FileMatchRange {
  start: number;
  end: number;
}

export interface FileMentionMatch {
  name: string;
  /** Project-root-relative, posix '/' separators. */
  path: string;
  /** Ranges into `name`; empty when the query only hit the directories. */
  nameMatches: FileMatchRange[];
  /** Ranges into the directory part of `path`, without its trailing slash. */
  dirMatches: FileMatchRange[];
}

const MAX_FILE_MENTIONS = 30;

const BOUNDARIES = new Set(['/', '-', '_', '.', ' ']);

// Every break in the run is paid for, so eight boundary hits across a dashed name never beat one whole word.
const RUN_BONUS = 15;
const BREAK_PENALTY = 10;

// Typing a directory name must surface what is inside it, so a whole word in the path outranks the same letters scattered through a basename.
const NAME_CONTIGUOUS = 3_000;
const DIR_CONTIGUOUS = 2_000;
const NAME_SUBSEQUENCE = 1_000;

interface Scored {
  score: number;
  ranges: FileMatchRange[];
}

interface Match {
  score: number;
  name: FileMatchRange[];
  dir: FileMatchRange[];
}

function baseNameOf(path: string): string {
  const at = path.lastIndexOf('/');
  return at < 0 ? path : path.slice(at + 1);
}

function depthOf(path: string): number {
  let depth = 0;
  for (let i = 0; i < path.length; i++) if (path[i] === '/') depth++;
  return depth;
}

// The first character of a word is what the eye searches for, so a hit there is worth more than one inside it.
function boundaryBonus(text: string, index: number): number {
  if (index === 0) return 30;
  const prev = text.charAt(index - 1);
  if (BOUNDARIES.has(prev)) return 20;
  const cur = text.charAt(index);
  if (prev === prev.toLowerCase() && cur !== cur.toLowerCase()) return 15;
  return 0;
}

// A contiguous hit reads as the word the user meant, so it outranks the same characters spread out.
function matchContiguous(text: string, lower: string, needle: string): Scored | null {
  const at = lower.indexOf(needle);
  if (at < 0) return null;
  return {
    score: 200 + boundaryBonus(text, at) - Math.min(at, 20),
    ranges: [{ start: at, end: at + needle.length }],
  };
}

function matchSubsequence(text: string, lower: string, needle: string): Scored | null {
  const ranges: FileMatchRange[] = [];
  let score = 0;
  let from = 0;
  for (const char of needle) {
    const at = lower.indexOf(char, from);
    if (at < 0) return null;
    const last = ranges.at(-1);
    if (last !== undefined && last.end === at) {
      score += RUN_BONUS;
      ranges[ranges.length - 1] = { start: last.start, end: at + 1 };
    } else {
      score += boundaryBonus(text, at) - (last === undefined ? 0 : BREAK_PENALTY);
      ranges.push({ start: at, end: at + 1 });
    }
    from = at + 1;
  }
  return { score: 100 + score, ranges };
}

// The row renders the directory without its trailing slash, so a hit that ran onto that slash must stop short of it.
function clampToDir(ranges: FileMatchRange[], dirLength: number): FileMatchRange[] {
  return ranges
    .map((range) => ({ start: range.start, end: Math.min(range.end, dirLength) }))
    .filter((range) => range.start < range.end);
}

function scorePath(path: string, name: string, depth: number, needle: string): Match | null {
  const penalty = depth * 2 + path.length / 20;
  const lowerName = name.toLowerCase();
  const exactName = matchContiguous(name, lowerName, needle);
  if (exactName !== null) {
    return { score: NAME_CONTIGUOUS + exactName.score - penalty, name: exactName.ranges, dir: [] };
  }
  // Scored with the trailing slash so a trailing-slash query ('docs/') still reads as a directory hit.
  const dir = path.slice(0, path.length - name.length);
  const inDir = dir === '' ? null : matchContiguous(dir, dir.toLowerCase(), needle);
  if (inDir !== null) {
    return {
      score: DIR_CONTIGUOUS + inDir.score - penalty,
      name: [],
      dir: clampToDir(inDir.ranges, dir.length - 1),
    };
  }
  const fuzzyName = matchSubsequence(name, lowerName, needle);
  if (fuzzyName !== null) {
    return { score: NAME_SUBSEQUENCE + fuzzyName.score - penalty, name: fuzzyName.ranges, dir: [] };
  }
  const lowerPath = path.toLowerCase();
  const inPath = matchContiguous(path, lowerPath, needle) ?? matchSubsequence(path, lowerPath, needle);
  return inPath === null ? null : { score: inPath.score - penalty, name: [], dir: [] };
}

/** The rg pre-filter and this ranking must agree on what was typed, so one function owns the rule. */
export function normalizeMentionQuery(query: string): string {
  return query.replace(/\s+/g, '').toLowerCase();
}

interface ScoredPath extends Match {
  path: string;
  baseName: string;
  depth: number;
}

export function rankFileMatches(files: readonly string[], query: string): FileMentionMatch[] {
  const needle = normalizeMentionQuery(query);
  // Nothing typed yet: the shallowest paths, so the menu opens on the project's top level.
  const scored: ScoredPath[] = [];
  for (const path of files) {
    const baseName = baseNameOf(path);
    const depth = depthOf(path);
    const found = needle === '' ? { score: 0, name: [], dir: [] } : scorePath(path, baseName, depth, needle);
    if (found === null) continue;
    scored.push({ ...found, path, baseName, depth });
  }
  scored.sort(
    (left, right) => right.score - left.score || left.depth - right.depth || left.path.localeCompare(right.path),
  );
  return scored.slice(0, MAX_FILE_MENTIONS).map((entry) => ({
    name: entry.baseName,
    path: entry.path,
    nameMatches: entry.name,
    dirMatches: entry.dir,
  }));
}
