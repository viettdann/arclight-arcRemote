import { WrapTextIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { setWrapLines, useWrapLines } from '@/lib/wrap-lines';

export function WrapLinesButton() {
  const wrap = useWrapLines();
  return (
    <Button
      variant={wrap ? 'secondary' : 'ghost'}
      size="icon"
      className="size-10 shrink-0 md:size-8"
      title="Wrap"
      onClick={() => setWrapLines(!wrap)}
    >
      <WrapTextIcon />
    </Button>
  );
}
