export interface DiffLine {
  kind: 'same' | 'added' | 'removed';
  text: string;
}

// The LCS table holds one cell per pair of changed lines; past this the change shows as all removed, then all added.
const LINE_DIFF_MAX_CELLS = 1_000_000;

function lines(text: string): string[] {
  return text === '' ? [] : text.replace(/\r\n/g, '\n').split('\n');
}

/** A line-level diff of two texts, the way the CLI shows an `Edit`. */
export function diffTextLines(before: string, after: string): DiffLine[] {
  const a = lines(before);
  const b = lines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const out: DiffLine[] = a.slice(0, start).map((text) => ({ kind: 'same', text }));
  const x = a.slice(start, endA);
  const y = b.slice(start, endB);
  const n = x.length;
  const m = y.length;
  if (n * m > LINE_DIFF_MAX_CELLS) {
    for (const text of x) out.push({ kind: 'removed', text });
    for (const text of y) out.push({ kind: 'added', text });
  } else {
    const width = m + 1;
    const lcs = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i * width + j] =
          x[i] === y[j]
            ? (lcs[(i + 1) * width + j + 1] ?? 0) + 1
            : Math.max(lcs[(i + 1) * width + j] ?? 0, lcs[i * width + j + 1] ?? 0);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && x[i] === y[j]) {
        out.push({ kind: 'same', text: x[i] ?? '' });
        i++;
        j++;
      } else if (i < n && (j === m || (lcs[(i + 1) * width + j] ?? 0) >= (lcs[i * width + j + 1] ?? 0))) {
        out.push({ kind: 'removed', text: x[i] ?? '' });
        i++;
      } else {
        out.push({ kind: 'added', text: y[j] ?? '' });
        j++;
      }
    }
  }
  for (const text of a.slice(endA)) out.push({ kind: 'same', text });
  return out;
}
