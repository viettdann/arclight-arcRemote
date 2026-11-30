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
const EDIT_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];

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
  /** The input field naming what was acted on, so nine edits of one file count as one file. */
  subject?: string;
  /** Put before the subjects' file names; a kind without one is only counted. */
  verb?: string;
  label: (count: number, one: boolean) => string;
}

const ACTIVITY_KINDS: ActivityKind[] = [
  {
    tools: EDIT_TOOLS,
    subject: 'file_path',
    verb: 'edited',
    label: (n, one) => (one ? 'edited a file' : `edited ${n} files`),
  },
  { tools: ['Bash'], label: (n, one) => (one ? 'ran a command' : `ran ${n} commands`) },
  { tools: ['Read'], subject: 'file_path', label: (n, one) => (one ? 'read a file' : `read ${n} files`) },
  { tools: ['Grep', 'Glob'], label: (n, one) => (one ? 'searched the code' : `searched the code ${n} times`) },
  {
    tools: ['WebSearch', 'WebFetch'],
    label: (n, one) => (one ? 'looked something up online' : `looked ${n} things up online`),
  },
];

const PLURAL = new Intl.PluralRules('en');
const NAMED_FILES = 3;

export function activitySummary(entries: ActivityEntry[]): string {
  const parts: string[] = [];
  const counted = new Set<ActivityEntry>();
  for (const kind of ACTIVITY_KINDS) {
    const subjects = new Set<unknown>();
    for (const entry of entries) {
      if (!kind.tools.includes(entry.name)) continue;
      counted.add(entry);
      const subject = kind.subject !== undefined && isObject(entry.input) ? str(entry.input[kind.subject]) : undefined;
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
