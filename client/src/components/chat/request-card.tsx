import { MARKDOWN_COMPONENTS } from '@/components/chat/blocks';
import type { ApprovalDecision, QuestionAnswers } from '@arcremote/shared/api';
import type { PendingRequest } from '@arcremote/shared/events';
import { useMutation } from '@tanstack/react-query';
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CircleHelpIcon,
  ClipboardCheckIcon,
  PencilIcon,
  PlusIcon,
  ShieldAlertIcon,
  XIcon,
} from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { Streamdown } from 'streamdown';
import { errorMessage, resolveRequest } from '@/api';
import { Button } from '@/components/ui/button';
import { CodeBlock, CodeBlockContent } from '@/components/ui/code-block';
import { Item, ItemContent, ItemDescription, ItemFooter, ItemMedia, ItemTitle } from '@/components/ui/item';
import { Textarea } from '@/components/ui/textarea';
import { clearStoredState, useStoredState } from '@/hooks/use-stored-state';
import { cn } from '@/lib/utils';
import { parseQuestions, type Question, str } from './tool-activity';

export interface RequestCardProps {
  machineId: string;
  projectId: string;
  sessionId: string;
  request: PendingRequest;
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

function collapsedStorageKey(requestId: string): string {
  return `arcremote.collapsed.${requestId}`;
}

function useResolve({ machineId, projectId, sessionId, request }: RequestCardProps) {
  return useMutation({
    mutationFn: (body: ApprovalDecision | QuestionAnswers) =>
      resolveRequest(machineId, projectId, sessionId, request.requestId, body),
    onSuccess: () => {
      clearStoredState(answersStorageKey(request.requestId));
      clearStoredState(collapsedStorageKey(request.requestId));
    },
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
  /** "Other" is picked, so the typed text is part of the answer. */
  other?: boolean;
  text: string;
  /** Set once "Add note" is pressed, so an emptied note keeps its box open. */
  note?: string;
}

const EMPTY_ANSWER: Answer = { selected: [], text: '' };

// Past a pick, a single-select question moves on after this long, so the tick shows before the next question replaces it.
const ADVANCE_DELAY_MS = 120;

// An option question joins the picked labels and, with "Other" on, the typed text; a question without options is the typed text.
function answerValue(question: Question, answer: Answer): string {
  const typed = answer.text.trim();
  if (question.options.length === 0) return typed;
  return [...answer.selected, answer.other ? typed : ''].filter((part) => part !== '').join(', ');
}

// The SDK reads `preview` as the one option the user settled on, so it is sent only for a single pick.
function pickedPreview(question: Question, answer: Answer): string | undefined {
  if (question.multiSelect || answer.other || answer.selected.length !== 1) return undefined;
  const preview = question.options.find((option) => option.label === answer.selected[0])?.preview?.trim();
  return preview || undefined;
}

function Choice({
  picked,
  label,
  description,
  onPick,
  children,
}: {
  picked: boolean;
  label: string;
  description?: string;
  onPick: () => void;
  children?: ReactNode;
}) {
  return (
    <div
      className={cn(
        'min-w-0 overflow-hidden rounded-lg border transition-colors',
        picked ? 'border-primary bg-muted' : 'hover:bg-muted/50',
      )}
    >
      <button
        type="button"
        className="flex min-h-10 w-full items-start gap-2.5 px-3 py-2.5 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
        onClick={onPick}
      >
        <span
          className={cn(
            'mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-[4px] border',
            picked ? 'border-primary bg-primary text-primary-foreground' : 'border-input bg-background',
          )}
        >
          {picked ? <CheckIcon className="size-3" strokeWidth={3} /> : null}
        </span>
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="wrap-break-word font-medium text-sm">{label}</span>
          {description ? <span className="wrap-break-word text-muted-foreground text-xs">{description}</span> : null}
        </span>
      </button>
      {children}
    </div>
  );
}

function QuestionCard(props: RequestCardProps) {
  const { request } = props;
  const resolve = useResolve(props);
  const busy = resolve.isPending || resolve.isSuccess;
  const questions = parseQuestions(request.input);
  const [answers, setAnswers] = useStoredState<Record<number, Answer>>(answersStorageKey(request.requestId), {});
  // `step === total` is the review screen; below it, the question shown.
  const [step, setStep] = useState(0);
  const [collapsed, setCollapsed] = useStoredState(collapsedStorageKey(request.requestId), false);
  const total = questions.length;

  const update = (index: number, change: (answer: Answer) => Answer) =>
    setAnswers((current) => ({ ...current, [index]: change(current[index] ?? EMPTY_ANSWER) }));

  const pick = (index: number, question: Question, label: string) => {
    if (busy) return;
    if (question.multiSelect) {
      update(index, (answer) => ({
        ...answer,
        selected: answer.selected.includes(label)
          ? answer.selected.filter((other) => other !== label)
          : [...answer.selected, label],
      }));
      return;
    }
    update(index, (answer) => ({ ...answer, selected: [label], other: false }));
    setTimeout(() => setStep((current) => Math.min(current + 1, total)), ADVANCE_DELAY_MS);
  };

  const toggleOther = (index: number, question: Question) => {
    if (busy) return;
    update(index, (answer) =>
      question.multiSelect ? { ...answer, other: !answer.other } : { ...answer, selected: [], other: true },
    );
  };

  const values = questions.map((question, index) => answerValue(question, answers[index] ?? EMPTY_ANSWER));
  const answered = values.filter((value) => value !== '').length;

  // A question left blank is left out; the SDK reads it as unanswered. No answers at all is what the machine resolves as a refusal.
  const submit = () => {
    const body: Record<string, string> = {};
    const annotations: NonNullable<QuestionAnswers['annotations']> = {};
    questions.forEach((question, index) => {
      const value = values[index];
      if (value) body[question.question] = value;
      const answer = answers[index] ?? EMPTY_ANSWER;
      const notes = answer.note?.trim();
      const preview = pickedPreview(question, answer);
      if (notes || preview) {
        annotations[question.question] = { ...(notes ? { notes } : {}), ...(preview ? { preview } : {}) };
      }
    });
    resolve.mutate({ answers: body, ...(Object.keys(annotations).length > 0 ? { annotations } : {}) });
  };
  const dismiss = () => resolve.mutate({ answers: {} });

  const reviewing = step >= total;
  const index = Math.min(step, total - 1);
  const question = questions[index];
  const answer = answers[index] ?? EMPTY_ANSWER;

  return (
    // `data-question-open` lifts the height cap of the panel around the cards in the session route; below the `min-h-52` floor that panel scrolls instead, so the footer stays reachable.
    <div
      data-question-open={collapsed ? undefined : ''}
      className={cn(
        'flex max-h-[70dvh] min-w-0 flex-col overflow-hidden rounded-lg border bg-background shadow-xs',
        !collapsed && 'min-h-52',
      )}
    >
      <button
        type="button"
        className={cn(
          'flex min-h-10 w-full shrink-0 items-center gap-2 px-3 py-2 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50',
          !collapsed && 'border-b',
        )}
        onClick={() => setCollapsed((current) => !current)}
      >
        {reviewing ? (
          <ClipboardCheckIcon className="size-4 shrink-0" />
        ) : (
          <CircleHelpIcon className="size-4 shrink-0" />
        )}
        <span className="min-w-0 flex-1 truncate font-medium text-sm">
          {reviewing ? 'Review your answers' : (request.title ?? 'Claude has a question')}
        </span>
        {total > 1 && !reviewing ? (
          <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
            {index + 1} / {total}
          </span>
        ) : null}
        {collapsed ? (
          <ChevronUpIcon className="size-4 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronDownIcon className="size-4 shrink-0 text-muted-foreground" />
        )}
      </button>
      {collapsed ? (
        <p className="line-clamp-2 wrap-break-word px-3 pb-2 text-muted-foreground text-sm">
          {reviewing ? `${answered} of ${total} answered` : question?.question}
        </p>
      ) : null}
      {!collapsed && total > 1 ? (
        <div className="flex shrink-0 items-center gap-1.5 px-3 pt-1">
          {questions.map((_, at) => (
            <button key={at} type="button" className="flex-1 py-2" onClick={() => setStep(at)}>
              <span
                className={cn(
                  'block h-1.5 rounded-full transition-colors',
                  !reviewing && at === index ? 'bg-primary' : values[at] ? 'bg-primary/40' : 'bg-muted-foreground/20',
                )}
              />
            </button>
          ))}
          <button
            type="button"
            className={cn('-mr-1 shrink-0 p-1', reviewing ? 'text-foreground' : 'text-muted-foreground')}
            onClick={() => setStep(total)}
          >
            <ClipboardCheckIcon className="size-4" />
          </button>
        </div>
      ) : null}
      <div className={cn('flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3', collapsed && 'hidden')}>
        {total === 0 ? (
          <p className="text-muted-foreground text-sm">This question arrived without any content.</p>
        ) : reviewing ? (
          questions.map((item, at) => (
            <div key={at} className="flex min-w-0 flex-col gap-1.5 rounded-lg border p-3">
              <div className="flex min-w-0 items-start gap-2">
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  {item.header ? <span className="text-muted-foreground text-xs">{item.header}</span> : null}
                  <span className="wrap-break-word font-medium text-sm">{item.question}</span>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-10 shrink-0 md:h-8"
                  disabled={busy}
                  onClick={() => setStep(at)}
                >
                  <PencilIcon />
                  Edit
                </Button>
              </div>
              {values[at] ? (
                <p className="whitespace-pre-wrap wrap-break-word text-sm">
                  <span className="text-muted-foreground">→ </span>
                  <span className="font-medium">{values[at]}</span>
                </p>
              ) : (
                <p className="text-muted-foreground text-sm italic">No answer</p>
              )}
              {answers[at]?.note !== undefined ? (
                <Textarea
                  className="min-h-14"
                  value={answers[at]?.note ?? ''}
                  placeholder="Add a note for Claude"
                  disabled={busy}
                  onChange={(event) => update(at, (current) => ({ ...current, note: event.target.value }))}
                />
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-10 self-start text-muted-foreground md:h-8"
                  disabled={busy}
                  onClick={() => update(at, (current) => ({ ...current, note: '' }))}
                >
                  <PlusIcon />
                  Add note
                </Button>
              )}
            </div>
          ))
        ) : question ? (
          <>
            <div className="flex min-w-0 flex-col gap-0.5">
              {question.header ? <span className="text-muted-foreground text-xs">{question.header}</span> : null}
              <span className="wrap-break-word font-medium text-sm">{question.question}</span>
              {question.multiSelect ? (
                <span className="text-muted-foreground text-xs">Choose any that apply.</span>
              ) : null}
            </div>
            {question.options.length > 0 ? (
              <div className="flex min-w-0 flex-col gap-2">
                {question.options.map((option) => (
                  <Choice
                    key={option.label}
                    picked={answer.selected.includes(option.label)}
                    label={option.label}
                    description={option.description}
                    onPick={() => pick(index, question, option.label)}
                  >
                    {option.preview?.trim() ? (
                      <div className="border-t py-2 pr-3 pl-9 text-muted-foreground text-xs">
                        <Streamdown
                          mode="static"
                          components={MARKDOWN_COMPONENTS}
                          className="min-w-0 max-w-full wrap-break-word"
                        >
                          {option.preview}
                        </Streamdown>
                      </div>
                    ) : null}
                  </Choice>
                ))}
                <Choice
                  picked={answer.other === true}
                  label="Other…"
                  description="Type your own answer"
                  onPick={() => toggleOther(index, question)}
                >
                  {answer.other ? (
                    <div className="border-t p-2">
                      <Textarea
                        className="min-h-14"
                        value={answer.text}
                        placeholder="Type your answer"
                        disabled={busy}
                        onChange={(event) => update(index, (current) => ({ ...current, text: event.target.value }))}
                      />
                    </div>
                  ) : null}
                </Choice>
              </div>
            ) : (
              <Textarea
                className="min-h-16"
                value={answer.text}
                placeholder="Type your answer"
                disabled={busy}
                onChange={(event) => update(index, (current) => ({ ...current, text: event.target.value }))}
              />
            )}
          </>
        ) : null}
        {resolve.isError ? <InlineError error={resolve.error} /> : null}
      </div>
      <div className={cn('flex shrink-0 items-center justify-between gap-2 border-t px-3 py-2', collapsed && 'hidden')}>
        <Button
          type="button"
          variant="ghost"
          className="h-10 text-destructive hover:bg-destructive/10 hover:text-destructive md:h-8"
          disabled={busy}
          onClick={dismiss}
        >
          <XIcon />
          Dismiss
        </Button>
        {total > 0 ? (
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              className="h-10 md:h-8"
              disabled={busy || step === 0}
              onClick={() => setStep((current) => Math.max(0, current - 1))}
            >
              <ArrowLeftIcon />
              Back
            </Button>
            {reviewing ? (
              <Button type="button" className="h-10 md:h-8" disabled={busy || answered === 0} onClick={submit}>
                Send answers
                <CheckIcon />
              </Button>
            ) : (
              <Button
                type="button"
                className="h-10 md:h-8"
                onClick={() => setStep((current) => Math.min(current + 1, total))}
              >
                {index === total - 1 ? 'Review' : 'Next'}
                <ArrowRightIcon />
              </Button>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function RequestCard(props: RequestCardProps) {
  return props.request.kind === 'question' ? <QuestionCard {...props} /> : <ApprovalCard {...props} />;
}
