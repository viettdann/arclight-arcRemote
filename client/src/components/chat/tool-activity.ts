type Loose = Record<string, unknown>;

export function isObject(value: unknown): value is Loose {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export const ADVISOR_TOOL = 'advisor';
export const QUESTION_TOOL = 'AskUserQuestion';
export const WORKFLOW_TOOL = 'Workflow';

const SUBAGENT_TOOLS = new Set(['Agent', 'Task']);
// `KillShell` and `BashOutput` are the older names; transcripts written before the rename still hold them.
export const TASK_STOP_TOOLS = ['TaskStop', 'KillShell'];
export const TASK_OUTPUT_TOOLS = ['TaskOutput', 'BashOutput'];
export const DIFF_EDIT_TOOLS = ['Edit', 'Write', 'MultiEdit'];
const EDIT_TOOLS = [...DIFF_EDIT_TOOLS, 'NotebookEdit'];
export const SCHEDULE_TOOLS = ['ScheduleWakeup', 'CronCreate', 'CronDelete', 'CronList'];
export const SEARCH_TOOLS = ['Grep', 'Glob'];

export function isSubagentTool(name: string): boolean {
  return SUBAGENT_TOOLS.has(name);
}

export function isEditTool(name: string): boolean {
  return EDIT_TOOLS.includes(name);
}

/** A call the reader follows by itself, so it takes its own row instead of folding into an activity group. */
export function isStandaloneTool(name: string): boolean {
  return name === ADVISOR_TOOL || name === QUESTION_TOOL || name === WORKFLOW_TOOL || isSubagentTool(name);
}

/** What one row of an activity group is, as far as the group's one-line summary needs to know. */
export interface ActivityEntry {
  /** A tool name, or `thinking`. */
  name: string;
  input: unknown;
  failed: boolean;
}

interface ActivityKind {
  tools: string[];
  /** The input fields naming what was acted on, first present wins, so nine edits of one file count as one file. */
  subject?: string[];
  /** Put before the subjects' file names; a kind without one is only counted. */
  verb?: string;
  label: (count: number, one: boolean) => string;
}

const ACTIVITY_KINDS: ActivityKind[] = [
  {
    tools: EDIT_TOOLS,
    subject: ['file_path', 'notebook_path'],
    verb: 'edited',
    label: (n, one) => (one ? 'edited a file' : `edited ${n} files`),
  },
  { tools: ['Bash'], label: (n, one) => (one ? 'ran a command' : `ran ${n} commands`) },
  { tools: ['Read'], subject: ['file_path'], label: (n, one) => (one ? 'read a file' : `read ${n} files`) },
  { tools: SEARCH_TOOLS, label: (n, one) => (one ? 'searched the code' : `searched the code ${n} times`) },
  {
    tools: ['WebSearch', 'WebFetch'],
    label: (n, one) => (one ? 'looked something up online' : `looked ${n} things up online`),
  },
  {
    tools: SCHEDULE_TOOLS,
    label: (n, one) => (one ? 'managed a schedule' : `managed schedules ${n} times`),
  },
  { tools: ['ToolSearch'], label: (n, one) => (one ? 'loaded tools' : `loaded tools ${n} times`) },
  { tools: TASK_STOP_TOOLS, label: (n, one) => (one ? 'stopped a task' : `stopped ${n} tasks`) },
  { tools: TASK_OUTPUT_TOOLS, label: (n, one) => (one ? 'checked a task' : `checked tasks ${n} times`) },
  { tools: ['Monitor'], label: (n, one) => (one ? 'started a monitor' : `started ${n} monitors`) },
  { tools: ['SendMessage'], label: (n, one) => (one ? 'messaged an agent' : `sent ${n} messages to agents`) },
];

export const PLURAL = new Intl.PluralRules('en');
const NAMED_FILES = 3;

export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

// `/loop` passes these sentinels as the prompt; the CLI resolves them to its own instructions at fire time.
const LOOP_SENTINELS = new Set(['<<autonomous-loop-dynamic>>', '<<autonomous-loop>>']);

export interface ToolTitle {
  verb: string;
  /** Absent when the generic summary of the input fits. */
  summary?: string;
  /** A background task the call acts on; the row names it by the task's description when the transcript knows it. */
  taskId?: string;
  /** A field of the input worth reading in full, shown above the output. */
  body?: { title: string; text: string; language?: string };
}

/** Splits `mcp__<server>__<tool>`; the server name may itself hold single underscores. */
export function mcpToolName(name: string): { server: string; tool: string } | undefined {
  const match = /^mcp__(.+?)__(.+)$/.exec(name);
  return match?.[1] && match[2] ? { server: match[1], tool: match[2] } : undefined;
}

const NOTEBOOK_VERBS: Record<string, string> = { insert: 'Inserted cell', delete: 'Deleted cell' };

/** Title and readable body of a tool whose input is not worth showing as JSON, or undefined for any other tool. */
export function toolTitle(name: string, input: unknown): ToolTitle | undefined {
  const loose = isObject(input) ? input : {};
  if (name === 'ScheduleWakeup') {
    if (loose.stop === true) return { verb: 'Stopped loop', summary: '' };
    const delay = typeof loose.delaySeconds === 'number' ? `in ${formatDuration(loose.delaySeconds * 1000)}` : '';
    const reason = str(loose.reason) ?? '';
    return { verb: 'Scheduled wakeup', summary: [delay, reason].filter(Boolean).join(' · '), body: promptBody(loose) };
  }
  if (name === 'CronCreate') {
    const verb = loose.recurring === false ? 'Scheduled once' : 'Scheduled';
    return { verb, summary: str(loose.cron) ?? '', body: promptBody(loose) };
  }
  if (name === 'CronDelete') return { verb: 'Cancelled job', summary: str(loose.id) ?? '' };
  if (name === 'CronList') return { verb: 'Listed jobs', summary: '' };
  if (name === 'ToolSearch') {
    const query = str(loose.query) ?? '';
    if (query.startsWith('select:')) {
      return { verb: 'Loaded tools', summary: query.slice('select:'.length).split(',').join(', ') };
    }
    return { verb: 'Searched tools', summary: query };
  }
  if (name === 'NotebookEdit') {
    const mode = str(loose.edit_mode) ?? 'replace';
    const source = str(loose.new_source);
    const markdown = loose.cell_type === 'markdown';
    return {
      verb: NOTEBOOK_VERBS[mode] ?? 'Edited cell',
      body:
        mode === 'delete' || source === undefined
          ? undefined
          : { title: markdown ? 'Markdown' : 'Code', text: source, language: markdown ? 'markdown' : 'python' },
    };
  }
  if (name === 'Monitor') {
    const ws = isObject(loose.ws) ? str(loose.ws.url) : undefined;
    const command = str(loose.command);
    return {
      verb: 'Monitor',
      summary: str(loose.description) ?? ws ?? '',
      body:
        command !== undefined
          ? { title: 'Command', text: command, language: 'bash' }
          : ws !== undefined
            ? { title: 'WebSocket', text: ws }
            : undefined,
    };
  }
  if (name === 'SendMessage') {
    const to = str(loose.to) ?? '';
    const message = str(loose.message) ?? '';
    if (message === '' && loose.notify_when_idle === true) return { verb: 'Waiting on', summary: to };
    const label = str(loose.summary) ?? message.split('\n', 1)[0] ?? '';
    return {
      verb: 'Messaged',
      summary: [to, label].filter(Boolean).join(' · '),
      body: message !== '' ? { title: 'Message', text: message } : undefined,
    };
  }
  if (name === 'ListAgents') return { verb: 'Listed agents', summary: '' };
  if (TASK_STOP_TOOLS.includes(name))
    return { verb: 'Stopped task', taskId: str(loose.task_id) ?? str(loose.shell_id) };
  if (TASK_OUTPUT_TOOLS.includes(name)) {
    // `TaskOutput` blocks until the task ends unless told not to; `BashOutput` never blocks.
    const waits = name === 'TaskOutput' && loose.block !== false;
    return { verb: waits ? 'Waited for task' : 'Checked task', taskId: str(loose.task_id) ?? str(loose.bash_id) };
  }
  return undefined;
}

function promptBody(input: Record<string, unknown>): ToolTitle['body'] {
  const prompt = str(input.prompt);
  if (prompt === undefined) return undefined;
  return { title: 'Prompt', text: LOOP_SENTINELS.has(prompt) ? 'Autonomous loop' : prompt };
}

export function activitySummary(entries: ActivityEntry[]): string {
  const parts: string[] = [];
  const counted = new Set<ActivityEntry>();
  for (const kind of ACTIVITY_KINDS) {
    const subjects = new Set<unknown>();
    for (const entry of entries) {
      if (!kind.tools.includes(entry.name)) continue;
      counted.add(entry);
      const input = entry.input;
      const subject = isObject(input) ? kind.subject?.map((key) => str(input[key])).find(Boolean) : undefined;
      subjects.add(subject ?? entry);
    }
    if (subjects.size === 0) continue;
    // A call still streaming its input has no path yet, so it is counted without a name.
    const names = kind.verb === undefined ? [] : [...subjects].filter((subject) => typeof subject === 'string');
    if (names.length === 0) {
      parts.push(kind.label(subjects.size, PLURAL.select(subjects.size) === 'one'));
      continue;
    }
    const shown = names.slice(0, NAMED_FILES).map((path) => path.split(/[\\/]/).pop() ?? path);
    const rest = subjects.size - shown.length;
    parts.push(`${kind.verb} ${shown.join(', ')}${rest > 0 ? ` +${rest}` : ''}`);
  }
  const others = entries.filter((entry) => !counted.has(entry) && entry.name !== 'thinking').length;
  if (others > 0) parts.push(PLURAL.select(others) === 'one' ? 'used a tool' : `used ${others} tools`);
  if (parts.length === 0) parts.push('thought');
  const text = parts.join(', ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export interface QuestionOption {
  label: string;
  description?: string;
  preview?: string;
}

export interface Question {
  question: string;
  header?: string;
  options: QuestionOption[];
  multiSelect: boolean;
}

/** Reads the `questions` of an `AskUserQuestion` input, skipping any entry without question text. */
export function parseQuestions(input: unknown): Question[] {
  if (!isObject(input) || !Array.isArray(input.questions)) return [];
  const questions: Question[] = [];
  for (const raw of input.questions) {
    if (!isObject(raw)) continue;
    const question = str(raw.question);
    if (question === undefined) continue;
    const options: QuestionOption[] = [];
    for (const option of Array.isArray(raw.options) ? raw.options : []) {
      if (!isObject(option)) continue;
      const label = str(option.label);
      if (label !== undefined) {
        options.push({ label, description: str(option.description), preview: str(option.preview) });
      }
    }
    questions.push({ question, header: str(raw.header), options, multiSelect: raw.multiSelect === true });
  }
  return questions;
}

export interface QuestionAnswer {
  question: string;
  /** Absent while unanswered, and when the result text does not hold this question. */
  answer?: string;
}

/** Pairs each question of an `AskUserQuestion` call with its answer, read from the result text `"<question>"="<answer>", … . <instruction>`. */
export function questionAnswers(input: unknown, result: string | undefined): QuestionAnswer[] {
  const questions = parseQuestions(input).map((item) => item.question);
  if (result === undefined) return questions.map((question) => ({ question }));
  const marks = questions.map((question) => {
    const mark = `"${question}"="`;
    const at = result.indexOf(mark);
    return at === -1 ? undefined : { at, start: at + mark.length };
  });
  return questions.map((question, index) => {
    const mark = marks[index];
    if (mark === undefined) return { question };
    const next = marks.reduce<number | undefined>(
      (nearest, other) =>
        other !== undefined && other.at > mark.at && (nearest === undefined || other.at < nearest) ? other.at : nearest,
      undefined,
    );
    // Answers are separated by `", ` and the last one is closed by `". ` before the instruction to the model.
    const closed = result.lastIndexOf('". ');
    const end = next !== undefined ? next - 3 : closed >= mark.start ? closed : result.length;
    return { question, answer: result.slice(mark.start, end) };
  });
}
