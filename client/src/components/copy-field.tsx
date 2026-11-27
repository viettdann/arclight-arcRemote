import { CheckIcon, CopyIcon } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/ui/toast';
import { cn } from '@/lib/utils';

/** Users paste this into a terminal on the machine, so the string is a contract with `install.sh`. */
export function installCommand(key: string): string {
  return `curl -fsSL ${window.location.origin}/install.sh | ARCREMOTE_SERVER_KEY=${key} bash`;
}

export function CopyButton({
  value,
  what,
  children,
  className,
  variant = 'ghost',
}: {
  value: string;
  /** Names the copied thing in the tooltip, e.g. "key". */
  what: string;
  /** With a label the button is a text button; without one it is an icon button. */
  children?: ReactNode;
  className?: string;
  variant?: 'ghost' | 'outline' | 'default';
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timeout = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timeout);
  }, [copied]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      toast.add({ type: 'error', title: 'Could not copy', description: 'Select the text and copy it by hand.' });
    }
  };

  return (
    <Button
      variant={variant}
      size={children === undefined ? 'icon' : 'default'}
      className={cn('shrink-0', children === undefined ? 'size-10 md:size-8' : 'h-10 md:h-8', className)}
      title={copied ? 'Copied' : `Copy ${what}`}
      onClick={copy}
    >
      {copied ? <CheckIcon /> : <CopyIcon />}
      {children === undefined ? null : copied ? 'Copied' : children}
    </Button>
  );
}

/** A value meant to be taken elsewhere: shown in full, selectable, with its copy button. */
export function CopyField({
  value,
  what,
  label,
  className,
}: {
  value: string;
  what: string;
  /** Text for the copy button when copying is the main thing to do with the value. */
  label?: string;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'flex min-w-0 items-start justify-end gap-1 rounded-lg border bg-muted/50 p-1 pl-3',
        // A labeled button drops under the value on a narrow screen instead of squeezing it into a column.
        label !== undefined && 'flex-wrap',
        className,
      )}
    >
      <code
        className={cn(
          'wrap-anywhere min-w-0 flex-1 select-all py-2.5 font-mono text-xs leading-relaxed md:py-1.5',
          label !== undefined && 'basis-64',
        )}
      >
        {value}
      </code>
      <CopyButton value={value} what={what} variant={label === undefined ? 'ghost' : 'outline'}>
        {label}
      </CopyButton>
    </div>
  );
}
