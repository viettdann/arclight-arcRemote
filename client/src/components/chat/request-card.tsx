import { MARKDOWN_COMPONENTS } from '@/components/chat/blocks';
import type { ApprovalDecision, QuestionAnswers } from '@arcremote/shared/api';
import type { PendingRequest } from '@arcremote/shared/events';
import { useMutation } from '@tanstack/react-query';
import { CircleHelpIcon, ShieldAlertIcon } from 'lucide-react';
import { Streamdown } from 'streamdown';
import { errorMessage, resolveRequest } from '@/api';
import { Button } from '@/components/ui/button';
import { CodeBlock, CodeBlockContent } from '@/components/ui/code-block';
import { Input } from '@/components/ui/input';
import { Item, ItemContent, ItemDescription, ItemFooter, ItemHeader, ItemMedia, ItemTitle } from '@/components/ui/item';
import { clearStoredState, useStoredState } from '@/hooks/use-stored-state';

export interface RequestCardProps {
  machineId: string;
  projectId: string;
  sessionId: string;
  request: PendingRequest;
}

interface QuestionOption {
  label: string;
  description?: string;
  preview?: string;
}

interface Question {
  question: string;
  header?: string;
  options: QuestionOption[];
  multiSelect: boolean;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseQuestions(input: Record<string, unknown>): Question[] {
  if (!Array.isArray(input.questions)) return [];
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

function inputPreview(request: PendingRequest): string {
  const command = str(request.input.command);
  if (request.toolName === 'Bash' && command !== undefined) return command;
  try {
    return JSON.stringify(request.input, null, 2);
  } catch {
    return '';
  }
}

function answersStorageKey(requestId: string): string {
  return `arcremote.answers.${requestId}`;
}

function useResolve({ machineId, projectId, sessionId, request }: RequestCardProps) {
  return useMutation({
    mutationFn: (body: ApprovalDecision | QuestionAnswers) =>
      resolveRequest(machineId, projectId, sessionId, request.requestId, body),
    onSuccess: () => clearStoredState(answersStorageKey(request.requestId)),
  });
}

function InlineError({ error }: { error: unknown }) {
  return (
    <p role="alert" className="basis-full text-destructive text-sm">
      {errorMessage(error)}
    </p>
  );
}

function ApprovalCard(props: RequestCardProps) {
  const { request } = props;
  const resolve = useResolve(props);
  // A resolved request leaves the list through the event stream, so the buttons stay disabled once the call succeeded.
  const busy = resolve.isPending || resolve.isSuccess;
  const preview = inputPreview(request);
  const title = request.title ?? `Allow ${request.displayName ?? request.toolName}?`;
  return (
    <Item variant="outline" className="min-w-0 bg-background">
      <ItemMedia variant="icon">
        <ShieldAlertIcon />
      </ItemMedia>
      <ItemContent className="min-w-0">
        <ItemTitle className="line-clamp-none wrap-break-word">{title}</ItemTitle>
        <ItemDescription className="line-clamp-none wrap-break-word">
          {request.description ?? `Claude wants to use ${request.displayName ?? request.toolName}.`}
        </ItemDescription>
        {request.decisionReason ? (
          <p className="wrap-break-word text-muted-foreground text-xs">{request.decisionReason}</p>
        ) : null}
      </ItemContent>
      <p className="min-w-0 basis-full truncate font-mono text-muted-foreground text-xs">
        {request.displayName ?? request.toolName}
      </p>
      {preview !== '' ? (
        <CodeBlock size="sm" className="basis-full">
          <CodeBlockContent wrap className="max-h-40">
            {preview}
          </CodeBlockContent>
        </CodeBlock>
      ) : null}
      {resolve.isError ? <InlineError error={resolve.error} /> : null}
      <ItemFooter className="flex-wrap justify-end">
        <Button
          variant="outline"
          className="h-10 px-4"
          disabled={busy}
          autoFocus={request.defaultToNo === true}
          onClick={() => resolve.mutate({ decision: 'deny' })}
        >
          Deny
        </Button>
        {request.canAlwaysAllow ? (
          <Button
            variant="outline"
            className="h-10 px-4"
            disabled={busy}
            onClick={() => resolve.mutate({ decision: 'allow_always' })}
          >
            Always allow
          </Button>
        ) : null}
        <Button className="h-10 px-4" disabled={busy} onClick={() => resolve.mutate({ decision: 'allow' })}>
          Allow
        </Button>
      </ItemFooter>
    </Item>
  );
}

interface Answer {
  selected: string[];
  text: string;
}

const EMPTY_ANSWER: Answer = { selected: [], text: '' };

// A multi-select answer joins the picked labels and the typed text; a single-select one is the typed text or the pick.
function answerValue(question: Question, answer: Answer): string {
  const typed = answer.text.trim();
  if (question.multiSelect) return [...answer.selected, typed].filter((part) => part !== '').join(', ');
  return typed !== '' ? typed : (answer.selected[0] ?? '');
}

function QuestionCard(props: RequestCardProps) {
  const { request } = props;
  const resolve = useResolve(props);
  const busy = resolve.isPending || resolve.isSuccess;
  const questions = parseQuestions(request.input);
  const [answers, setAnswers] = useStoredState<Record<number, Answer>>(answersStorageKey(request.requestId), {});

  const update = (index: number, change: (answer: Answer) => Answer) =>
    setAnswers((current) => ({ ...current, [index]: change(current[index] ?? EMPTY_ANSWER) }));

  const toggle = (index: number, question: Question, label: string) =>
    update(index, (answer) => {
      // Picking an option of a single-select question replaces whatever was typed or picked before.
      if (!question.multiSelect) return { selected: answer.selected.includes(label) ? [] : [label], text: '' };
      const selected = answer.selected.includes(label)
        ? answer.selected.filter((other) => other !== label)
        : [...answer.selected, label];
      return { ...answer, selected };
    });

  const values = questions.map((question, index) => answerValue(question, answers[index] ?? EMPTY_ANSWER));
  const complete = questions.length > 0 && values.every((value) => value !== '');

  const submit = () => {
    const body: Record<string, string> = {};
    questions.forEach((question, index) => {
      body[question.question] = values[index] ?? '';
    });
    resolve.mutate({ answers: body });
  };

  return (
    <Item variant="outline" className="min-w-0 bg-background">
      <ItemHeader className="justify-start">
        <ItemMedia variant="icon">
          <CircleHelpIcon />
        </ItemMedia>
        <ItemTitle className="line-clamp-none wrap-break-word">{request.title ?? 'Claude has a question'}</ItemTitle>
      </ItemHeader>
      <form
        className="flex min-w-0 basis-full flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (complete && !busy) submit();
        }}
      >
        {questions.map((question, index) => {
          const answer = answers[index] ?? EMPTY_ANSWER;
          const preview = question.options.find((option) => answer.selected.includes(option.label) && option.preview);
          return (
            <fieldset key={index} className="flex min-w-0 flex-col gap-2" disabled={busy}>
              <legend className="mb-2 flex min-w-0 flex-col gap-0.5">
                {question.header ? (
                  <span className="font-medium text-muted-foreground text-xs">{question.header}</span>
                ) : null}
                <span className="wrap-break-word font-medium text-sm">{question.question}</span>
                {question.multiSelect ? (
                  <span className="text-muted-foreground text-xs">Choose any that apply.</span>
                ) : null}
              </legend>
              {question.options.map((option) => {
                const picked = answer.selected.includes(option.label);
                return (
                  <Button
                    key={option.label}
                    type="button"
                    variant={picked ? 'secondary' : 'outline'}
                    aria-pressed={picked}
                    className="h-auto min-h-10 w-full flex-col items-start gap-0.5 whitespace-normal px-3 py-2 text-left"
                    onClick={() => toggle(index, question, option.label)}
                  >
                    <span className="wrap-break-word">{option.label}</span>
                    {option.description ? (
                      <span className="wrap-break-word font-normal text-muted-foreground text-xs">
                        {option.description}
                      </span>
                    ) : null}
                  </Button>
                );
              })}
              {preview?.preview ? (
                <div className="min-w-0 rounded-lg border px-3 py-2 text-sm">
                  <Streamdown
                    mode="static"
                    components={MARKDOWN_COMPONENTS}
                    className="min-w-0 max-w-full wrap-break-word"
                  >
                    {preview.preview}
                  </Streamdown>
                </div>
              ) : null}
              <Input
                className="h-10"
                value={answer.text}
                placeholder={question.options.length > 0 ? 'Or type your own answer' : 'Type your answer'}
                aria-label={`Your own answer to: ${question.question}`}
                onChange={(event) => {
                  const text = event.target.value;
                  // Typing an answer to a single-select question drops the picked option: only one of them is sent.
                  update(index, (current) => ({
                    selected: question.multiSelect || text.trim() === '' ? current.selected : [],
                    text,
                  }));
                }}
              />
            </fieldset>
          );
        })}
        {questions.length === 0 ? (
          <p className="text-muted-foreground text-sm">This question arrived without any content.</p>
        ) : null}
        {resolve.isError ? <InlineError error={resolve.error} /> : null}
        <div className="flex justify-end">
          {questions.length === 0 ? (
            // Nothing can be answered; an empty set of answers is what the machine resolves as a refusal.
            <Button
              type="button"
              variant="outline"
              className="h-10 px-4"
              disabled={busy}
              onClick={() => resolve.mutate({ answers: {} })}
            >
              Dismiss
            </Button>
          ) : (
            <Button type="submit" className="h-10 px-4" disabled={!complete || busy}>
              Send answer
            </Button>
          )}
        </div>
      </form>
    </Item>
  );
}

export function RequestCard(props: RequestCardProps) {
  return props.request.kind === 'question' ? <QuestionCard {...props} /> : <ApprovalCard {...props} />;
}
