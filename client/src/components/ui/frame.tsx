import type * as React from 'react';
import { cn } from '@/lib/utils';

/** A page section: an optional `FrameHeader` over one or more `FramePanel`s. */
export function Frame({ className, ...props }: React.ComponentProps<'div'>) {
  return <div className={cn('flex min-w-0 flex-col gap-4', className)} {...props} />;
}

export function FrameHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return <div className={cn('min-w-0', className)} {...props} />;
}

export function FramePanel({ className, ...props }: React.ComponentProps<'div'>) {
  return <div className={cn('min-w-0 overflow-hidden rounded-xl border bg-background', className)} {...props} />;
}
