export function DiffStats({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="shrink-0 font-mono text-xs tabular-nums">
      {added > 0 ? <span className="text-emerald-600 dark:text-emerald-400">+{added}</span> : null}
      {added > 0 && removed > 0 ? ' ' : null}
      {removed > 0 ? <span className="text-destructive">−{removed}</span> : null}
    </span>
  );
}

export function PathLabel({ path }: { path: string }) {
  const slash = path.lastIndexOf('/');
  return (
    <span className="min-w-0 font-mono text-xs wrap-anywhere">
      {slash >= 0 ? <span className="text-muted-foreground">{path.slice(0, slash + 1)}</span> : null}
      <span className="text-foreground">{path.slice(slash + 1)}</span>
    </span>
  );
}
