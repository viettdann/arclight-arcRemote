import type { ToolResult, TranscriptImage } from '@arcremote/shared/session-reducer';
import {
  ArchiveIcon,
  BotIcon,
  BrainIcon,
  Loader2Icon,
  TerminalIcon,
  TriangleAlertIcon,
  WrenchIcon,
} from 'lucide-react';
import { memo, type ReactNode } from 'react';
import { type Components, Streamdown } from 'streamdown';
import { Bubble, BubbleContent } from '@/components/ui/bubble';
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
} from '@/components/ui/code-block';
import { Marker, MarkerContent, MarkerIcon } from '@/components/ui/marker';
import { Message, MessageContent } from '@/components/ui/message';
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from '@/components/ui/trace';
import { useHighlightedCode } from '@/hooks/use-highlighted-code';

// Past this size a tool output is cut for display: one huge output must not make the whole transcript slow.
const OUTPUT_CHAR_LIMIT = 20_000;

const SUBAGENT_TOOLS = new Set(['Agent', 'Task']);

// The copy button is 24 px; the pseudo-element widens its hit area to 40 px.
const COPY_HIT_AREA = "relative after:absolute after:-inset-2 after:content-['']";

const TRIGGER_CLASS = 'pointer-coarse:min-h-10';

type Loose = Record<string, unknown>;

function isObject(value: unknown): value is Loose {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function isSubagentTool(name: string): boolean {
  return SUBAGENT_TOOLS.has(name);
}

// Model output is untrusted: an image the browser fetches by itself can carry session data away in its URL, so only inline images render and the rest become links the user chooses to open.
export const MARKDOWN_COMPONENTS: Components = {
  img: ({ src, alt }) => {
    const url = typeof src === 'string' ? src : '';
    if (url.startsWith('data:image/') || url.startsWith('blob:')) {
      return <img src={url} alt={alt ?? ''} className="max-h-64 max-w-full rounded-lg border object-contain" />;
    }
    return (
      <a href={url} target="_blank" rel="noreferrer noopener" className="break-all underline">
        {alt || url}
      </a>
    );
  },
};

export function imageSrc(image: TranscriptImage): string {
  return 'url' in image ? image.url : `data:${image.mediaType};base64,${image.data}`;
}

function stringify(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2) ?? '';
  } catch {
    return String(value);
  }
}

/** A tool result's content is a string or an array of content blocks; this flattens either into text and images. */
function resultParts(content: unknown): { text: string; images: string[] } {
  if (typeof content === 'string') return { text: content, images: [] };
  if (!Array.isArray(content)) return { text: content == null ? '' : stringify(content), images: [] };
  const texts: string[] = [];
  const images: string[] = [];
  for (const block of content) {
    if (typeof block === 'string') texts.push(block);
    else if (isObject(block) && block.type === 'text') texts.push(str(block.text) ?? '');
    else if (isObject(block) && block.type === 'image' && isObject(block.source)) {
      const data = str(block.source.data);
      const url = str(block.source.url);
      if (data !== undefined) images.push(`data:${str(block.source.media_type) ?? 'image/png'};base64,${data}`);
      else if (url !== undefined) texts.push(url);
    } else texts.push(stringify(block));
  }
  return { text: texts.join('\n'), images };
}

function clip(text: string): { shown: string; hidden: number } {
  if (text.length <= OUTPUT_CHAR_LIMIT) return { shown: text, hidden: 0 };
  return { shown: text.slice(0, OUTPUT_CHAR_LIMIT), hidden: text.length - OUTPUT_CHAR_LIMIT };
}

/** A streaming tool call carries its input as partial JSON text; it parses only once complete. */
export function parseDraftInput(inputJson: string | undefined): unknown {
  if (inputJson === undefined || inputJson === '') return {};
  try {
    return JSON.parse(inputJson);
  } catch {
    return inputJson;
  }
}

const SUMMARY_KEYS = [
  'file_path',
  'path',
  'notebook_path',
  'command',
  'pattern',
  'query',
  'url',
  'description',
  'prompt',
  'skill',
];

function inputSummary(input: unknown): string {
  if (!isObject(input)) return '';
  for (const key of SUMMARY_KEYS) {
    const value = str(input[key]);
    if (value) return value.split('\n', 1)[0] ?? '';
  }
  return '';
}

function HighlightedLines({ value, language }: { value: string; language: string }) {
  const lines = useHighlightedCode(value, language);
  return lines.map((line, index) => <CodeBlockLine key={index}>{line}</CodeBlockLine>);
}

function OutputImages({ images }: { images: string[] }) {
  if (images.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-wrap gap-2">
      {images.map((src, index) => (
        <img key={index} src={src} alt="Tool output" className="max-h-64 max-w-full rounded-lg border object-contain" />
      ))}
    </div>
  );
}

function OutputBlock({ result, title }: { result: ToolResult; title: string }) {
  const { text, images } = resultParts(result.content);
  const { shown, hidden } = clip(text);
  return (
    <>
      {text !== '' ? (
        <CodeBlock size="sm" variant={result.isError ? 'destructive' : 'default'}>
          <CodeBlockHeader>
            <CodeBlockTitle>{title}</CodeBlockTitle>
            <CodeBlockActions>
              <CodeBlockCopyButton value={text} className={COPY_HIT_AREA} />
            </CodeBlockActions>
          </CodeBlockHeader>
          <CodeBlockContent className="max-h-64">{shown}</CodeBlockContent>
          {hidden > 0 ? <ClippedNote hidden={hidden} /> : null}
        </CodeBlock>
      ) : null}
      <OutputImages images={images} />
    </>
  );
}

function ClippedNote({ hidden }: { hidden: number }) {
  return (
    <div className="px-2.5 pb-2 text-muted-foreground text-xs">
      {hidden.toLocaleString()} more characters not shown. Copy to get the full output.
    </div>
  );
}

function RunningIcon() {
  return <Loader2Icon className="size-3.5 shrink-0 animate-spin text-muted-foreground" aria-label="Running" />;
}

export const UserBlock = memo(function UserBlock({
  text,
  images,
  nested = false,
}: {
  text: string;
  images: TranscriptImage[];
  /** A user item inside a subagent is the prompt the parent passed it, not something the person typed. */
  nested?: boolean;
}) {
  return (
    <Message align={nested ? 'start' : 'end'}>
      <MessageContent>
        {images.length > 0 ? (
          <div className="flex max-w-full min-w-0 flex-wrap justify-end gap-2">
            {images.map((image, index) => (
              <img
                key={index}
                src={imageSrc(image)}
                alt={`Attachment ${index + 1}`}
                className="max-h-48 max-w-full rounded-xl border object-contain"
              />
            ))}
          </div>
        ) : null}
        {text !== '' ? (
          <Bubble variant={nested ? 'muted' : 'secondary'} align={nested ? 'start' : 'end'} className="max-w-[90%]">
            <BubbleContent className="whitespace-pre-wrap">{text}</BubbleContent>
          </Bubble>
        ) : null}
      </MessageContent>
    </Message>
  );
});

export const TextBlock = memo(function TextBlock({ text, streaming = false }: { text: string; streaming?: boolean }) {
  return (
    <Message>
      <MessageContent>
        <Bubble variant="ghost" className="w-full">
          <BubbleContent className="w-full">
            <Streamdown
              mode={streaming ? 'streaming' : 'static'}
              isAnimating={streaming}
              components={MARKDOWN_COMPONENTS}
              className="min-w-0 max-w-full wrap-break-word"
            >
              {text}
            </Streamdown>
          </BubbleContent>
        </Bubble>
      </MessageContent>
    </Message>
  );
});

export const ThinkingBlock = memo(function ThinkingBlock({
  text,
  streaming = false,
}: {
  text: string;
  streaming?: boolean;
}) {
  const line = (
    <TraceLine status={streaming ? 'running' : undefined}>
      <TraceIcon>
        <BrainIcon />
      </TraceIcon>
      <TraceTitle>{streaming ? 'Thinking' : 'Thought'}</TraceTitle>
    </TraceLine>
  );
  if (text === '') return <Trace>{line}</Trace>;
  return (
    <Trace>
      <TraceCollapsible>
        <TraceCollapsibleTrigger className={TRIGGER_CLASS}>{line}</TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
          <Streamdown
            mode={streaming ? 'streaming' : 'static'}
            components={MARKDOWN_COMPONENTS}
            className="min-w-0 max-w-full wrap-break-word text-sm"
          >
            {text}
          </Streamdown>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
});

interface ToolProps {
  name: string;
  input: unknown;
  /** Absent while the call runs, and on a call that was cut off before it answered. */
  result?: ToolResult;
  running: boolean;
}

function traceStatus(result: ToolResult | undefined, running: boolean): 'running' | 'error' | undefined {
  if (result?.isError) return 'error';
  return running ? 'running' : undefined;
}

function ToolDetails({ input, result, running }: Omit<ToolProps, 'name'>) {
  const json = stringify(input);
  return (
    <div className="flex min-w-0 flex-col gap-2 text-foreground">
      <CodeBlock size="sm">
        <CodeBlockHeader>
          <CodeBlockTitle>Input</CodeBlockTitle>
          <CodeBlockActions>
            <CodeBlockCopyButton value={json} className={COPY_HIT_AREA} />
          </CodeBlockActions>
        </CodeBlockHeader>
        <CodeBlockContent wrap className="max-h-64">
          <HighlightedLines value={json} language={typeof input === 'string' ? 'text' : 'json'} />
        </CodeBlockContent>
      </CodeBlock>
      {result ? (
        <OutputBlock result={result} title={result.isError ? 'Error' : 'Output'} />
      ) : (
        <p className="text-muted-foreground text-xs">{running ? 'Running…' : 'No output was recorded.'}</p>
      )}
    </div>
  );
}

function TerminalBlock({ input, result, running }: Omit<ToolProps, 'name'>) {
  const command = isObject(input) ? (str(input.command) ?? '') : typeof input === 'string' ? input : '';
  const description = isObject(input) ? str(input.description) : undefined;
  const output = result ? resultParts(result.content) : null;
  const clipped = output ? clip(output.text) : null;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <CodeBlock size="sm" variant={result?.isError ? 'destructive' : 'default'}>
        <CodeBlockHeader>
          <CodeBlockTitle>
            <TerminalIcon />
            {description ?? 'Terminal'}
          </CodeBlockTitle>
          {running ? <RunningIcon /> : null}
          <CodeBlockActions>
            <CodeBlockCopyButton value={command} aria-label="Copy command" className={COPY_HIT_AREA} />
          </CodeBlockActions>
        </CodeBlockHeader>
        <CodeBlockContent wrap className="max-h-40">
          <HighlightedLines value={command} language="bash" />
        </CodeBlockContent>
        {output && clipped && clipped.shown !== '' ? (
          <>
            <CodeBlockHeader className="border-t">
              <CodeBlockTitle>{result?.isError ? 'Error' : 'Output'}</CodeBlockTitle>
              <CodeBlockActions>
                <CodeBlockCopyButton value={output.text} aria-label="Copy output" className={COPY_HIT_AREA} />
              </CodeBlockActions>
            </CodeBlockHeader>
            <CodeBlockContent className="max-h-64 text-muted-foreground">{clipped.shown}</CodeBlockContent>
          </>
        ) : null}
        {clipped && clipped.hidden > 0 ? <ClippedNote hidden={clipped.hidden} /> : null}
      </CodeBlock>
      {output ? <OutputImages images={output.images} /> : null}
    </div>
  );
}

export const ToolBlock = memo(function ToolBlock({ name, input, result, running }: ToolProps) {
  if (name === 'Bash') return <TerminalBlock input={input} result={result} running={running} />;
  const summary = inputSummary(input);
  return (
    <Trace>
      <TraceCollapsible>
        <TraceCollapsibleTrigger className={TRIGGER_CLASS}>
          <TraceLine status={traceStatus(result, running)}>
            <TraceIcon>
              <WrenchIcon />
            </TraceIcon>
            <TraceTitle>
              <span className="font-medium">{name}</span>
              {summary !== '' ? ` ${summary}` : null}
            </TraceTitle>
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
          <ToolDetails input={input} result={result} running={running} />
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
});

/** An `Agent`/`Task` call: `children` are the subagent's own blocks, already rendered by the transcript. */
export function SubagentBlock({ name, input, result, running, children }: ToolProps & { children?: ReactNode }) {
  const type = isObject(input) ? str(input.subagent_type) : undefined;
  const description = isObject(input) ? str(input.description) : undefined;
  const hasChildren = Array.isArray(children) ? children.length > 0 : Boolean(children);
  // The subagent's own text already ends with its answer, so the result is shown only when it is all there is.
  const showResult = result?.isError === true || !hasChildren;
  return (
    <Trace>
      <TraceCollapsible defaultOpen={running}>
        <TraceCollapsibleTrigger className={TRIGGER_CLASS}>
          <TraceLine status={traceStatus(result, running)}>
            <TraceIcon>
              <BotIcon />
            </TraceIcon>
            <TraceTitle>
              <span className="font-medium">{type ?? (isSubagentTool(name) ? 'Subagent' : name)}</span>
              {description ? ` ${description}` : null}
            </TraceTitle>
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
          <div className="flex min-w-0 flex-col gap-3 text-foreground">
            {hasChildren ? children : null}
            {result && showResult ? <OutputBlock result={result} title={result.isError ? 'Error' : 'Result'} /> : null}
            {!result && !hasChildren ? (
              <p className="text-muted-foreground text-xs">{running ? 'Starting…' : 'No output was recorded.'}</p>
            ) : null}
          </div>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
}

export const ErrorBlock = memo(function ErrorBlock({ text }: { text: string }) {
  return (
    <Message>
      <MessageContent>
        <Bubble variant="destructive" className="max-w-full">
          <BubbleContent className="flex items-start gap-2">
            <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 whitespace-pre-wrap wrap-break-word">{text}</span>
          </BubbleContent>
        </Bubble>
      </MessageContent>
    </Message>
  );
});

export function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  return tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens);
}

export const CompactionBlock = memo(function CompactionBlock({
  trigger,
  preTokens,
}: {
  trigger: string | null;
  preTokens: number | null;
}) {
  const details = [trigger, preTokens !== null ? `${formatTokens(preTokens)} tokens before` : null].filter(Boolean);
  return (
    <Marker variant="separator">
      <MarkerIcon>
        <ArchiveIcon />
      </MarkerIcon>
      <MarkerContent>Conversation compacted{details.length > 0 ? ` (${details.join(', ')})` : ''}</MarkerContent>
    </Marker>
  );
});
