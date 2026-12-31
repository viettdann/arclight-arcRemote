import { type ImageRef, imageOf, type ToolResult, type TranscriptImage } from '@arcremote/shared/session-reducer';
import {
  AlarmClockIcon,
  BlocksIcon,
  BrainIcon,
  CircleStopIcon,
  FilePenLineIcon,
  FileTextIcon,
  GlobeIcon,
  LinkIcon,
  ListTreeIcon,
  MessageCircleQuestionMarkIcon,
  MessagesSquareIcon,
  PlugIcon,
  RadarIcon,
  ScrollTextIcon,
  SearchIcon,
  SendIcon,
  TerminalIcon,
  TriangleAlertIcon,
  UsersIcon,
  WrenchIcon,
} from 'lucide-react';
import { createContext, memo, type MouseEvent, type ReactNode, use, useState } from 'react';
import { type Components, defaultComponents, Streamdown } from 'streamdown';
import { DiffStats, PathLabel } from '@/components/file-labels';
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
import { Marker, MarkerContent } from '@/components/ui/marker';
import { Message, MessageContent } from '@/components/ui/message';
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from '@/components/ui/trace';
import { useHighlightedCode } from '@/hooks/use-highlighted-code';
import { type DiffLine, diffTextLines } from '@/lib/line-diff';
import { cn } from '@/lib/utils';
import {
  type ActivityEntry,
  activitySummary,
  DIFF_EDIT_TOOLS,
  isEditTool,
  isObject,
  mcpToolName,
  PLURAL,
  questionAnswers,
  SCHEDULE_TOOLS,
  SEARCH_TOOLS,
  str,
  TASK_OUTPUT_TOOLS,
  TASK_STOP_TOOLS,
  type ToolTitle,
  toolTitle,
} from './tool-activity';

// Past this size a tool output is cut for display: one huge output must not make the whole transcript slow.
const OUTPUT_CHAR_LIMIT = 20_000;
// An opened output starts this tall; the rest is one click away instead of a scroll area inside the scrolling chat.
const OUTPUT_LINE_LIMIT = 16;

// The copy button is 24 px; the pseudo-element widens its hit area to 40 px.
const COPY_HIT_AREA = "relative after:absolute after:-inset-2 after:content-['']";

const TRIGGER_CLASS = 'min-h-6 pointer-coarse:min-h-10';

/** A hardened URL as rehype-harden 1.1.9 left it: null for a bare relative URL, root-relative for `./` and `../`; 1.1.12 keeps both as links into this web app. */
function chatUrlOf(url: string): string | null {
  if (url === '' || url.startsWith('/') || url.startsWith('#') || URL.canParse(url)) return url;
  if (!url.startsWith('./') && !url.startsWith('../')) return null;
  const { pathname, search, hash } = new URL(url, 'http://example.com');
  return `${pathname}${search}${hash}`;
}

// Model output is untrusted: an image the browser fetches by itself can carry session data away in its URL, so only inline images render and the rest become links the user chooses to open.
export const MARKDOWN_COMPONENTS: Components = {
  img: ({ src, alt }) => {
    const url = typeof src === 'string' ? chatUrlOf(src) : '';
    if (url === null) {
      return (
        <span className="inline-block bg-muted text-muted-foreground px-3 py-1 rounded text-sm">
          [Image blocked: {alt || 'No description'}]
        </span>
      );
    }
    if (url.startsWith('data:image/') || url.startsWith('blob:')) {
      return <img src={url} alt={alt ?? ''} className="max-h-64 max-w-full rounded-lg border object-contain" />;
    }
    return (
      <a href={url} target="_blank" rel="noreferrer noopener" className="wrap-anywhere text-link underline">
        {alt || url}
      </a>
    );
  },
  a: (props) => {
    const href = typeof props.href === 'string' ? chatUrlOf(props.href) : props.href;
    if (href === null) {
      return (
        <span title={`Blocked URL: ${props.href}`} className="text-muted-foreground">
          {props.children} [blocked]
        </span>
      );
    }
    return <defaultComponents.a {...props} href={href} className="text-link" />;
  },
};

/** The address of an image the machine sent as a reference; the session page provides it. */
export const ImageUrlContext = createContext<(image: ImageRef) => string>(() => '');

function ChatImage({ image, alt, className }: { image: TranscriptImage; alt: string; className?: string }) {
  const urlOf = use(ImageUrlContext);
  const [settled, setSettled] = useState(false);
  const src =
    'data' in image ? `data:${image.mediaType};base64,${image.data}` : 'url' in image ? image.url : urlOf(image);
  const settle = () => setSettled(true);
  return (
    <img
      src={src}
      alt={alt}
      loading="lazy"
      onLoad={settle}
      onError={settle}
      // Lazy images with no size yet would all count as in view and load at once.
      className={cn('max-w-full border object-contain', !settled && 'min-h-32 min-w-32 bg-muted', className)}
    />
  );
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
function resultParts(content: unknown): { text: string; images: TranscriptImage[] } {
  if (typeof content === 'string') return { text: content, images: [] };
  if (!Array.isArray(content)) return { text: content == null ? '' : stringify(content), images: [] };
  const texts: string[] = [];
  const images: TranscriptImage[] = [];
  for (const block of content) {
    if (typeof block === 'string') texts.push(block);
    else if (isObject(block) && block.type === 'text') texts.push(str(block.text) ?? '');
    else if (isObject(block) && block.type === 'tool_reference') texts.push(str(block.tool_name) ?? '');
    else if (isObject(block) && block.type === 'image' && isObject(block.source)) {
      const image = imageOf(block);
      // A tool names the address, so it is shown as text and never fetched.
      if (image !== null && 'url' in image) texts.push(image.url);
      else if (image !== null) images.push(image);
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

// A tool named here has its whole input in the title line, so its details show only the output; a failed file edit shows its input.
const TOOL_VERBS: Record<string, string> = {
  Read: 'Read',
  Edit: 'Edited',
  MultiEdit: 'Edited',
  Write: 'Wrote',
  Grep: 'Searched',
  Glob: 'Searched',
  WebSearch: 'Searched web',
  WebFetch: 'Fetched',
  Skill: 'Skill',
};

// Past this many lines a diff is cut for display, like a tool output.
const DIFF_LINE_LIMIT = 500;

function toolIcon(name: string): ReactNode {
  if (name === 'Read') return <FileTextIcon />;
  if (isEditTool(name)) return <FilePenLineIcon />;
  if (SEARCH_TOOLS.includes(name)) return <SearchIcon />;
  if (name === 'WebSearch') return <GlobeIcon />;
  if (name === 'WebFetch') return <LinkIcon />;
  if (SCHEDULE_TOOLS.includes(name)) return <AlarmClockIcon />;
  if (name === 'ToolSearch') return <BlocksIcon />;
  if (name === 'Monitor') return <RadarIcon />;
  if (name === 'SendMessage') return <SendIcon />;
  if (name === 'ListAgents') return <UsersIcon />;
  if (TASK_STOP_TOOLS.includes(name)) return <CircleStopIcon />;
  if (TASK_OUTPUT_TOOLS.includes(name)) return <ScrollTextIcon />;
  if (mcpToolName(name)) return <PlugIcon />;
  return <WrenchIcon />;
}

const PATH_KEYS = new Set(['file_path', 'path', 'notebook_path']);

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

/** The folder of the project the transcript belongs to; file paths under it show relative to it. */
export const ProjectPathContext = createContext<string | null>(null);

/** Task id to the description of that background task, for rows that name a task only by id. */
export const TaskNamesContext = createContext<ReadonlyMap<string, string>>(new Map());

function relativePath(path: string, root: string | null): string {
  if (!root) return path;
  const base = root.replace(/[\\/]+$/, '');
  const next = path[base.length];
  return path.startsWith(base) && (next === '/' || next === '\\') ? path.slice(base.length + 1) : path;
}

function useDisplayPath(): (path: string) => string {
  const root = use(ProjectPathContext);
  return (path) => relativePath(path, root);
}

function inputSummary(name: string, input: unknown, displayPath: (path: string) => string): string {
  if (!isObject(input)) return '';
  if (SEARCH_TOOLS.includes(name)) {
    const pattern = str(input.pattern) ?? '';
    const path = str(input.path);
    const scope = path !== undefined ? displayPath(path) : name === 'Grep' ? str(input.glob) : undefined;
    return scope ? `${pattern} in ${scope}` : pattern;
  }
  for (const key of SUMMARY_KEYS) {
    const value = str(input[key]);
    if (value) return PATH_KEYS.has(key) ? displayPath(value) : (value.split('\n', 1)[0] ?? '');
  }
  return '';
}

export function HighlightedLines({ value, language }: { value: string; language: string }) {
  const lines = useHighlightedCode(value, language);
  return lines.map((line, index) => <CodeBlockLine key={index}>{line}</CodeBlockLine>);
}

function OutputImages({ images }: { images: TranscriptImage[] }) {
  if (images.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-wrap gap-2">
      {images.map((image, index) => (
        <ChatImage key={index} image={image} alt="Tool output" className="max-h-64 rounded-lg" />
      ))}
    </div>
  );
}

/** Output text cut to `OUTPUT_LINE_LIMIT` lines until asked for, and to `OUTPUT_CHAR_LIMIT` characters always. */
function OutputText({ text, className }: { text: string; className?: string }) {
  const [expanded, setExpanded] = useState(false);
  const { shown, hidden } = clip(text);
  // A trailing newline is not a line of output to offer.
  const lines = shown.replace(/\n+$/, '').split('\n');
  const extra = lines.length - OUTPUT_LINE_LIMIT;
  return (
    <>
      <CodeBlockContent className={className}>
        {extra > 0 && !expanded ? lines.slice(0, OUTPUT_LINE_LIMIT).join('\n') : lines.join('\n')}
      </CodeBlockContent>
      {extra > 0 ? (
        <button
          type="button"
          className="mx-2.5 mb-2 w-fit rounded-sm text-muted-foreground text-xs underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-10"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded
            ? 'Show fewer lines'
            : `Show ${extra.toLocaleString()} more ${PLURAL.select(extra) === 'one' ? 'line' : 'lines'}`}
        </button>
      ) : null}
      {hidden > 0 && (expanded || extra <= 0) ? <ClippedNote hidden={hidden} /> : null}
    </>
  );
}

export function OutputBlock({ result, title }: { result: ToolResult; title: string }) {
  const { text, images } = resultParts(result.content);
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
          <OutputText text={text} />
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
              <ChatImage key={index} image={image} alt={`Attachment ${index + 1}`} className="max-h-48 rounded-xl" />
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

function ToolDetails({
  input,
  result,
  running,
  showInput,
  body,
}: Omit<ToolProps, 'name'> & { showInput: boolean; body?: ToolTitle['body'] }) {
  const json = showInput ? stringify(input) : '';
  return (
    <div className="flex min-w-0 flex-col gap-2 text-foreground">
      {body ? (
        <CodeBlock size="sm">
          <CodeBlockHeader>
            <CodeBlockTitle>{body.title}</CodeBlockTitle>
            <CodeBlockActions>
              <CodeBlockCopyButton value={body.text} className={COPY_HIT_AREA} />
            </CodeBlockActions>
          </CodeBlockHeader>
          {body.language ? (
            <CodeBlockContent wrap className="max-h-64">
              <HighlightedLines value={body.text} language={body.language} />
            </CodeBlockContent>
          ) : (
            <OutputText text={body.text} className="whitespace-pre-wrap" />
          )}
        </CodeBlock>
      ) : null}
      {showInput ? (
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
      ) : null}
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
  const output = result ? resultParts(result.content) : null;
  return (
    <div className="flex min-w-0 flex-col gap-2 text-foreground">
      <CodeBlock size="sm" variant={result?.isError ? 'destructive' : 'default'}>
        <CodeBlockHeader>
          <CodeBlockTitle>Command</CodeBlockTitle>
          <CodeBlockActions>
            <CodeBlockCopyButton value={command} aria-label="Copy command" className={COPY_HIT_AREA} />
          </CodeBlockActions>
        </CodeBlockHeader>
        <CodeBlockContent wrap className="max-h-40">
          <HighlightedLines value={command} language="bash" />
        </CodeBlockContent>
        {output && output.text !== '' ? (
          <>
            <CodeBlockHeader className="border-t">
              <CodeBlockTitle>{result?.isError ? 'Error' : 'Output'}</CodeBlockTitle>
              <CodeBlockActions>
                <CodeBlockCopyButton value={output.text} aria-label="Copy output" className={COPY_HIT_AREA} />
              </CodeBlockActions>
            </CodeBlockHeader>
            <OutputText text={output.text} className="text-muted-foreground" />
          </>
        ) : null}
      </CodeBlock>
      {output ? <OutputImages images={output.images} /> : null}
      {output && output.text === '' && output.images.length === 0 ? (
        <p className="text-muted-foreground text-xs">The command printed nothing.</p>
      ) : null}
      {!result ? (
        <p className="text-muted-foreground text-xs">{running ? 'Running…' : 'No output was recorded.'}</p>
      ) : null}
    </div>
  );
}

interface NumberedLine extends DiffLine {
  oldNo?: number;
  newNo?: number;
}

type EditLine = NumberedLine | { kind: 'gap' };

/** The lines of a finished `Edit`, `MultiEdit` or `Write`: numbered from the CLI's patch when the result has one, otherwise diffed from the input. */
function editLines(name: string, input: unknown, result: ToolResult): EditLine[] {
  if (result.patch) {
    return result.patch.flatMap((hunk, index) => {
      const out: EditLine[] = index > 0 ? [{ kind: 'gap' }] : [];
      let oldNo = hunk.oldStart;
      let newNo = hunk.newStart;
      for (const line of hunk.lines) {
        const text = line.slice(1);
        if (line.startsWith('+')) out.push({ kind: 'added', text, newNo: newNo++ });
        else if (line.startsWith('-')) out.push({ kind: 'removed', text, oldNo: oldNo++ });
        else if (!line.startsWith('\\')) out.push({ kind: 'same', text, oldNo: oldNo++, newNo: newNo++ });
      }
      return out;
    });
  }
  if (!isObject(input)) return [];
  if (name === 'Write') {
    const content = str(input.content) ?? '';
    return diffTextLines('', content).map((line, index) => ({ ...line, newNo: index + 1 }));
  }
  const edits = name === 'MultiEdit' && Array.isArray(input.edits) ? input.edits : [input];
  return edits.flatMap((edit, index): EditLine[] => {
    const before = isObject(edit) ? str(edit.old_string) : undefined;
    const after = isObject(edit) ? str(edit.new_string) : undefined;
    if (before === undefined || after === undefined) return [];
    return [...(index > 0 ? [{ kind: 'gap' as const }] : []), ...diffTextLines(before, after)];
  });
}

const DIFF_ROW_CLASS: Record<DiffLine['kind'], string> = {
  same: '',
  added: 'bg-diff-added',
  removed: 'bg-diff-removed',
};

const DIFF_NUMBER_CLASS: Record<DiffLine['kind'], string> = {
  same: 'text-muted-foreground',
  added: 'bg-diff-added-number',
  removed: 'bg-diff-removed-number',
};

const DIFF_MARK_CLASS: Record<DiffLine['kind'], string> = {
  same: '',
  added: 'text-success',
  removed: 'text-destructive',
};

const DIFF_MARK: Record<DiffLine['kind'], string> = { same: ' ', added: '+', removed: '−' };

function lineCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

// Read output numbers every line `cat -n` style; anything after the file (a reminder) has no number.
const READ_LINE_NUMBER = /^\s*(\d+)(?:\t|→)/gm;

/** The lines a partial read returned, from the numbers on its output; while it runs, the lines it asked for. Empty for a whole-file read or output with no numbers. */
function readRange(input: unknown, result: ToolResult | undefined): string {
  if (!isObject(input)) return '';
  const offset = lineCount(input.offset);
  const limit = lineCount(input.limit);
  if (offset === undefined && limit === undefined) return '';
  if (!result) {
    const first = offset ?? 1;
    return limit === undefined ? `:${first}-` : `:${first}-${first + limit - 1}`;
  }
  const numbers = Array.from(resultParts(result.content).text.matchAll(READ_LINE_NUMBER), (match) => match[1]);
  return numbers.length > 0 ? `:${numbers[0]}-${numbers[numbers.length - 1]}` : '';
}

function EditDiff({ path, lines }: { path: string; lines: EditLine[] }) {
  const shown = lines.slice(0, DIFF_LINE_LIMIT);
  const hidden = lines.length - shown.length;
  const numbered = shown.some((line) => line.kind !== 'gap' && (line.oldNo !== undefined || line.newNo !== undefined));
  // Only the lines on screen are known, so the copy is the new side of those lines, not the whole file.
  const excerpt = shown
    .filter((line): line is NumberedLine => line.kind === 'same' || line.kind === 'added')
    .map((line) => line.text)
    .join('\n');
  const slash = path.lastIndexOf('/');
  return (
    <CodeBlock size="sm" className="text-foreground">
      <CodeBlockHeader className="flex-col items-stretch gap-0.5 border-b pb-2">
        <div className="flex min-w-0 items-center gap-2">
          <CodeBlockTitle className="font-mono">
            <FileTextIcon />
            {path.slice(slash + 1)}
          </CodeBlockTitle>
          <CodeBlockActions>
            <CodeBlockCopyButton value={excerpt} aria-label="Copy new lines" className={COPY_HIT_AREA} />
          </CodeBlockActions>
        </div>
        {slash >= 0 ? <span className="font-mono text-muted-foreground text-xs wrap-anywhere">{path}</span> : null}
      </CodeBlockHeader>
      <div className="scrollbar-thin max-h-96 overflow-auto font-mono text-xs leading-relaxed">
        <table className="w-full border-collapse">
          <tbody>
            {shown.map((line, index) =>
              line.kind === 'gap' ? (
                <tr key={index} className="text-muted-foreground">
                  <td colSpan={numbered ? 4 : 2} className="py-0.5 text-center">
                    ⋯
                  </td>
                </tr>
              ) : (
                <tr key={index} className={DIFF_ROW_CLASS[line.kind]}>
                  {numbered ? (
                    <>
                      <td
                        className={cn(
                          'w-px select-none whitespace-nowrap px-2 text-right align-top tabular-nums max-sm:hidden',
                          DIFF_NUMBER_CLASS[line.kind],
                        )}
                      >
                        {line.oldNo ?? ''}
                      </td>
                      <td
                        className={cn(
                          'w-px select-none whitespace-nowrap px-2 text-right align-top tabular-nums',
                          DIFF_NUMBER_CLASS[line.kind],
                        )}
                      >
                        {line.kind === 'removed' ? <span className="sm:hidden">{line.oldNo}</span> : null}
                        {line.newNo ?? ''}
                      </td>
                    </>
                  ) : null}
                  <td className={cn('w-4 select-none pl-1 text-center align-top', DIFF_MARK_CLASS[line.kind])}>
                    {DIFF_MARK[line.kind]}
                  </td>
                  <td className="whitespace-pre-wrap py-px pr-3 pl-1 wrap-anywhere">{line.text || '\n'}</td>
                </tr>
              ),
            )}
          </tbody>
        </table>
      </div>
      {hidden > 0 ? (
        <div className="border-t px-2.5 py-2 text-muted-foreground text-xs">
          {hidden.toLocaleString()} more lines not shown.
        </div>
      ) : null}
    </CodeBlock>
  );
}

function FileEditBlock({ name, input, result, running }: ToolProps) {
  const displayPath = useDisplayPath();
  const path = displayPath(isObject(input) ? (str(input.file_path) ?? '') : '');
  const lines = result && !result.isError ? editLines(name, input, result) : [];
  const verb = TOOL_VERBS[name] ?? name;
  const title = (
    <TraceLine status={traceStatus(result, running)}>
      <TraceIcon>{toolIcon(name)}</TraceIcon>
      {/* An edit is what the turn leaves behind, so its row reads stronger than the commands around it. */}
      <TraceTitle className={cn('flex items-baseline gap-2 whitespace-normal', !result?.isError && 'text-foreground')}>
        <span className="shrink-0 font-medium">{verb}</span>
        <PathLabel path={path} />
        {lines.length > 0 ? (
          <DiffStats
            added={lines.filter((line) => line.kind === 'added').length}
            removed={lines.filter((line) => line.kind === 'removed').length}
          />
        ) : null}
      </TraceTitle>
    </TraceLine>
  );
  if (lines.length === 0 && result?.isError !== true) return <Trace>{title}</Trace>;
  return (
    <Trace>
      <TraceCollapsible>
        <TraceCollapsibleTrigger className={TRIGGER_CLASS}>{title}</TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
          {lines.length > 0 ? (
            <EditDiff path={path} lines={lines} />
          ) : (
            <ToolDetails input={input} result={result} running={running} showInput />
          )}
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
}

export const ToolBlock = memo(function ToolBlock({ name, input, result, running }: ToolProps) {
  const displayPath = useDisplayPath();
  if (DIFF_EDIT_TOOLS.includes(name))
    return <FileEditBlock name={name} input={input} result={result} running={running} />;
  const terminal = name === 'Bash';
  const titled = toolTitle(name, input);
  const verb = titled?.verb ?? TOOL_VERBS[name];
  const mcp = mcpToolName(name);
  const taskNames = use(TaskNamesContext);
  const taskName = titled?.taskId !== undefined ? (taskNames.get(titled.taskId) ?? titled.taskId) : undefined;
  // A command's description says what it is for; the command itself is one click away.
  const summary =
    taskName ??
    titled?.summary ??
    (terminal && isObject(input) ? str(input.description) : undefined) ??
    inputSummary(name, input, displayPath);
  const line = (
    <TraceLine status={traceStatus(result, running)}>
      <TraceIcon>{terminal ? <TerminalIcon /> : toolIcon(name)}</TraceIcon>
      {/* A read has no details to expand, so its path wraps instead of losing the file name. */}
      <TraceTitle
        className={cn(
          name === 'Read' && 'flex items-baseline gap-2 whitespace-normal',
          isEditTool(name) && !result?.isError && 'text-foreground',
        )}
      >
        {mcp && verb === undefined ? (
          <span className="shrink-0">
            <span className="text-muted-foreground">{mcp.server} · </span>
            <span className="font-medium">{mcp.tool}</span>
          </span>
        ) : (
          <span className="shrink-0 font-medium">{verb ?? name}</span>
        )}
        {name === 'Read' ? (
          <PathLabel path={summary + readRange(input, result)} />
        ) : summary !== '' ? (
          ` ${summary}`
        ) : null}
      </TraceTitle>
    </TraceLine>
  );
  // A read that did not fail says all it needs in its title line.
  if (name === 'Read' && result?.isError !== true) return <Trace>{line}</Trace>;
  return (
    <Trace>
      <TraceCollapsible>
        <TraceCollapsibleTrigger className={TRIGGER_CLASS}>{line}</TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
          {terminal ? (
            <TerminalBlock input={input} result={result} running={running} />
          ) : (
            <ToolDetails
              input={input}
              result={result}
              running={running}
              showInput={verb === undefined}
              body={titled?.body}
            />
          )}
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
});

/** The `advisor` call: its answer is encrypted for the model, so the row only says which model was consulted. */
export function AdvisorBlock({ model, result, running }: { model?: string; result?: ToolResult; running: boolean }) {
  const who = model ?? 'the advisor';
  const title =
    result && !result.isError ? `Consulted ${who}` : running ? `Consulting ${who}` : `No answer from ${who}`;
  return (
    <Trace>
      <TraceLine status={traceStatus(result, running)}>
        <TraceIcon>
          <MessagesSquareIcon />
        </TraceIcon>
        <TraceTitle>{title}</TraceTitle>
      </TraceLine>
    </Trace>
  );
}

/** An `AskUserQuestion` call: the questions stay in the transcript with what the user answered. */
export function QuestionBlock({ input, result, running }: Omit<ToolProps, 'name'>) {
  const text = result && !result.isError ? resultParts(result.content).text : undefined;
  const rows = questionAnswers(input, text);
  const error = result?.isError ? resultParts(result.content).text : '';
  const title = running
    ? 'Waiting for your answer'
    : rows.length > 1
      ? `Claude asked ${rows.length} questions`
      : 'Claude asked a question';
  return (
    <Trace>
      <TraceLine status={traceStatus(result, running)}>
        <TraceIcon>
          <MessageCircleQuestionMarkIcon />
        </TraceIcon>
        <TraceTitle>{title}</TraceTitle>
      </TraceLine>
      {/* While the call waits, the request card below the transcript already shows the questions. */}
      {running ? null : (
        <div className="ml-[calc(--spacing(2)-1px)] flex min-w-0 flex-col gap-3 border-l pl-4 text-sm">
          {rows.map((row) => (
            <div key={row.question} className="flex min-w-0 flex-col gap-0.5">
              <p className="wrap-break-word text-muted-foreground">{row.question}</p>
              {text === undefined ? (
                <p className="text-muted-foreground text-xs">Not answered</p>
              ) : row.answer !== undefined ? (
                <p className="whitespace-pre-wrap wrap-break-word font-medium">{row.answer}</p>
              ) : null}
            </div>
          ))}
          {text !== undefined && (rows.length === 0 || rows.some((row) => row.answer === undefined)) ? (
            <p className="whitespace-pre-wrap wrap-break-word">{text}</p>
          ) : null}
          {error !== '' ? <p className="whitespace-pre-wrap wrap-break-word text-destructive">{error}</p> : null}
        </div>
      )}
    </Trace>
  );
}

/** The control of the trace row a click landed on, and whether that click opens it; read in the capture phase, before the row toggles. */
export function traceTriggerOf(event: MouseEvent): { trigger: Element; opening: boolean } | null {
  const trigger =
    event.target instanceof Element ? event.target.closest('[data-slot=trace-collapsible-trigger]') : null;
  return trigger && { trigger, opening: trigger.getAttribute('aria-expanded') !== 'true' };
}

/** A run of consecutive thinking and tool rows folded into one line; open while the turn is still adding to it, until the user opens or shuts it or a row in it. A run of one shows its row bare. */
export function ActivityGroup({
  entries,
  active,
  children,
}: {
  entries: ActivityEntry[];
  /** The run is the last thing in a turn that is still going. */
  active: boolean;
  children: ReactNode;
}) {
  const [chosen, setChosen] = useState<boolean | null>(null);
  const [openedBare, setOpenedBare] = useState(false);
  const failed = entries.filter((entry) => entry.failed).length;
  // Same tree for one row and for many, so React keeps the rows mounted when a second one arrives.
  const solo = entries.length === 1;
  // A row opened while it was alone stays bare: a header arriving above it would push what is being read.
  const bare = solo || openedBare;
  const onRowClick = (event: MouseEvent) => {
    const click = traceTriggerOf(event);
    if (click === null) return;
    setChosen(true);
    setOpenedBare(click.opening && bare);
  };
  return (
    <Trace>
      <TraceCollapsible open={bare || (chosen ?? active)} onOpenChange={setChosen}>
        {bare ? null : (
          <TraceCollapsibleTrigger className={TRIGGER_CLASS}>
            <TraceLine status={active ? 'running' : undefined}>
              <TraceIcon>
                <ListTreeIcon />
              </TraceIcon>
              <TraceTitle>{activitySummary(entries)}</TraceTitle>
              {failed > 0 ? <TraceDescription className="text-destructive">{failed} failed</TraceDescription> : null}
            </TraceLine>
          </TraceCollapsibleTrigger>
        )}
        <TraceCollapsibleContent
          className={cn('flex flex-col gap-2', bare && 'm-0 border-l-0 p-0')}
          onClickCapture={onRowClick}
        >
          {children}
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

const COMPACT_NUMBER = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

export function formatTokens(tokens: number): string {
  return COMPACT_NUMBER.format(tokens);
}

// MarkerContent is flex-none in a separator, which clips a label wider than a phone.
const COMPACTION_CONTENT_CLASS = 'group-data-[variant=separator]/marker:flex-initial';

export const CompactionBlock = memo(function CompactionBlock({
  trigger,
  preTokens,
  earlier,
}: {
  trigger: string | null;
  preTokens: number | null;
  /** Set on the compaction at the top of the transcript while what came before it is unread. */
  earlier?: { loading: boolean; error: string | null; load: () => void };
}) {
  const details = [trigger, preTokens !== null ? `${formatTokens(preTokens)} tokens before` : null].filter(Boolean);
  const label = (
    <>
      Conversation compacted
      {details.length > 0 ? (
        <>
          {' '}
          <span className="inline-block">({details.join(', ')})</span>
        </>
      ) : null}
    </>
  );
  if (earlier === undefined) {
    return (
      <Marker variant="separator" className="text-xs">
        <MarkerContent className={COMPACTION_CONTENT_CLASS}>{label}</MarkerContent>
      </Marker>
    );
  }
  const action = earlier.loading
    ? 'Loading earlier messages…'
    : earlier.error !== null
      ? `${earlier.error} Tap to retry.`
      : 'Show earlier messages';
  return (
    <Marker
      variant="separator"
      render={<button type="button" disabled={earlier.loading} onClick={earlier.load} />}
      className="cursor-pointer py-2 text-xs hover:text-foreground disabled:cursor-wait"
    >
      <MarkerContent className={cn('flex flex-col items-center', COMPACTION_CONTENT_CLASS)}>
        <span>{label}</span>
        <span className={earlier.error !== null ? 'text-destructive' : 'underline underline-offset-3'}>{action}</span>
      </MarkerContent>
    </Marker>
  );
});
