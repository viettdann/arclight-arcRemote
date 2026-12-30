import {
  DEFAULT_MODEL_VALUE,
  defaultModel,
  EFFORT_LEVELS,
  type EffortLevel,
  EffortLevelSchema,
  IMAGE_MEDIA_TYPES,
  latestModels,
  MAX_IMAGE_BYTES,
  MAX_IMAGES,
  type ModelsResponse,
  type PermissionMode,
  type SessionSummary,
} from '@arcremote/shared/api';
import { isVersionAtLeast } from '@arcremote/shared/release';
import type { SessionState } from '@arcremote/shared/session-reducer';
import { keepPreviousData, type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowUpIcon,
  CameraIcon,
  CheckIcon,
  ChevronDownIcon,
  FilePenIcon,
  type LucideIcon,
  MapIcon,
  ShieldIcon,
  ShieldOffIcon,
  ImageIcon,
  Loader2Icon,
  PlusIcon,
  ShieldCheckIcon,
  SquareIcon,
  XIcon,
  ZapIcon,
} from 'lucide-react';
import { type ClipboardEvent, type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ApiError,
  createSession,
  errorMessage,
  forkSession,
  interruptSession,
  listMentions,
  listModels,
  listMachines,
  qk,
  sendMessage,
  setEffort,
  setModel,
  setPermissionMode,
  listSessions,
} from '@/api';
import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentGroup,
  AttachmentMedia,
} from '@/components/ui/attachment';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { InputGroup, InputGroupAddon, InputGroupTextarea } from '@/components/ui/input-group';
import { toast } from '@/components/ui/toast';
import { useDebounced } from '@/hooks/use-debounced';
import { useProjectCommands } from '@/hooks/use-project-commands';
import { ContextMeter } from './context-meter';
import { loadDraftImages, saveDraftImages } from './draft-images';
import { effortForModel, readEffortMemory, writeEffortMemory } from './effort-memory';
import { EFFORT_LABELS, EffortPicker } from './effort-picker';

const DRAFT_PREFIX = 'arcremote.draft.';
const DRAFT_WRITE_DELAY_MS = 300;
const MENTION_DEBOUNCE_MS = 150;
const SUGGESTION_LIMIT = 50;

const MODE_LABELS: Record<PermissionMode, string> = {
  default: 'Ask permissions',
  acceptEdits: 'Accept edits',
  plan: 'Plan mode',
  bypassPermissions: 'Bypass permissions',
  dontAsk: "Don't ask",
  auto: 'Auto',
};
// The trigger's label; the menu keeps the full one.
const MODE_SHORT_LABELS: Record<PermissionMode, string> = {
  default: 'Ask',
  acceptEdits: 'Accept edits',
  plan: 'Plan',
  bypassPermissions: 'Bypass',
  dontAsk: "Don't ask",
  auto: 'Auto',
};
// One icon per mode: below the container breakpoint the trigger shows nothing else.
const MODE_ICONS: Record<PermissionMode, LucideIcon> = {
  default: ShieldIcon,
  acceptEdits: FilePenIcon,
  plan: MapIcon,
  bypassPermissions: ZapIcon,
  dontAsk: ShieldOffIcon,
  auto: ShieldCheckIcon,
};
const DEFAULT_MODE: PermissionMode = 'bypassPermissions';
// The first arcremote whose message route reads `priority=now`.
const SEND_NOW_SINCE = '1.1.0';
// Only the modes that rarely stop for approval are offered; a session can still report the others.
const MODE_OPTIONS: { mode: PermissionMode; description: string }[] = [
  { mode: 'bypassPermissions', description: 'Run every tool without asking' },
  { mode: 'auto', description: 'Run safe actions, block risky ones' },
  { mode: 'acceptEdits', description: 'Edit files without asking, ask for the rest' },
];

// The bar stays compact on touch too; the menu rows are what grow for a finger.
const TOOL_BUTTON = 'size-6 shrink-0 [&_svg]:size-3.5';
const TURN_BUTTON = 'size-7 shrink-0 [&_svg]:size-4';
const MENU_ITEM = 'pointer-coarse:min-h-10 pointer-coarse:py-2.5 pointer-coarse:text-base';
const PICKER_TRIGGER =
  'h-6 min-w-0 shrink gap-1 rounded-md border px-2 font-normal text-muted-foreground text-xs [&_svg]:size-3.5 max-sm:[&>svg:last-child:not(:first-child)]:hidden';
// Used with `focusableWhenDisabled`, which disables through `aria-disabled`: a real `:disabled` child fades the whole input group.
const SOFT_DISABLED = 'aria-disabled:pointer-events-none aria-disabled:opacity-50';

interface DraftImage {
  id: string;
  file: File;
  /** The object URL the thumbnail shows. */
  url: string;
}

interface StoredDraft {
  text: string;
  /** New-session drafts only: the mode, model and effort the session will start with. */
  mode?: PermissionMode;
  model?: string;
  effort?: EffortLevel;
}

let imageCounter = 0;

function nextImageId(): string {
  imageCounter += 1;
  return `image-${imageCounter}`;
}

function draftStorageKey(id: string): string {
  return `${DRAFT_PREFIX}${id}`;
}

function toDraftImages(files: File[]): DraftImage[] {
  return files.map((file) => ({ id: nextImageId(), file, url: URL.createObjectURL(file) }));
}

function storedDraft(key: string): Partial<StoredDraft> {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return {};
    const stored = JSON.parse(raw) as Partial<StoredDraft>;
    return {
      text: typeof stored.text === 'string' ? stored.text : undefined,
      mode: MODE_OPTIONS.some((option) => option.mode === stored.mode) ? stored.mode : undefined,
      model: typeof stored.model === 'string' ? stored.model : undefined,
      effort: EffortLevelSchema.safeParse(stored.effort).data,
    };
  } catch {
    return {};
  }
}

function writeStoredDraft(key: string, draft: StoredDraft): void {
  try {
    if (draft.text === '' && draft.mode === undefined && draft.model === undefined && draft.effort === undefined)
      localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(draft));
  } catch {
    // Storage can be blocked entirely (private mode); a draft that cannot be stored is only lost on reload.
  }
}

/** The text goes to localStorage, which reads synchronously for the first render; the images go to IndexedDB. */
function writeDraft(
  key: string,
  draft: { text: string; images: DraftImage[]; mode?: PermissionMode; model?: string; effort?: EffortLevel },
  withImages: boolean,
): void {
  writeStoredDraft(key, { text: draft.text, mode: draft.mode, model: draft.model, effort: draft.effort });
  if (withImages)
    void saveDraftImages(
      key,
      draft.images.map((image) => image.file),
    );
}

const PREFILL_EVENT = 'arcremote:composer-prefill';

function appendDraftText(current: string, added: string): string {
  return current.trim() === '' ? added : `${current.trimEnd()}\n\n${added}`;
}

/** Puts `text` in a folder's new-session composer, after anything already typed there; the user still sends it. */
export function prefillNewSession(projectId: string, text: string): void {
  const key = draftStorageKey(`new:${projectId}`);
  const draft = storedDraft(key);
  writeStoredDraft(key, { ...draft, text: appendDraftText(draft.text ?? '', text) });
  // A composer already on screen read its draft when it mounted and would write its own text over this one.
  window.dispatchEvent(new CustomEvent(PREFILL_EVENT, { detail: { key, text } }));
}

interface CarriedDraft {
  text: string;
  images: File[];
}

// An unsent message on its way to a fork, by the fork's session id: the fork can mount before the stored copy is written.
const carriedDrafts = new Map<string, CarriedDraft>();

function revoke(images: DraftImage[]): void {
  for (const image of images) if (image.url.startsWith('blob:')) URL.revokeObjectURL(image.url);
}

function modelsError(error: unknown): string {
  // arcremote 1.0.0 has no model list; its sessions still report one while they run.
  if (error instanceof ApiError && error.code === 'not_found') return 'Update arcremote to pick a model here';
  return errorMessage(error);
}

function failed(title: string) {
  return (error: unknown) => toast.add({ type: 'error', title, description: errorMessage(error) });
}

const MODELS_STALE_MS = 5 * 60_000;

type SessionSettings = Pick<SessionSummary, 'permissionMode' | 'model' | 'effort'>;

// The list is cached under a key the sidebar shares; adding the new session keeps the chat route from reading a stale list.
function addSessionToCache(
  queryClient: QueryClient,
  machineId: string,
  projectId: string,
  sessionId: string,
  summary: string,
  settings: SessionSettings,
): void {
  const key = qk.sessions(machineId, projectId);
  queryClient.setQueryData<SessionSummary[]>(key, (old) => {
    if (!old || old.some((session) => session.sessionId === sessionId)) return old;
    return [...old, { sessionId, kind: 'web', summary, lastModified: Date.now(), state: null, ...settings }];
  });
  void queryClient.invalidateQueries({ queryKey: key });
}

function useFork(machineId: string, projectId: string, sessionId: string | null, onForked: (id: string) => void) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => {
      if (sessionId === null) throw new Error('There is no session to fork yet.');
      return forkSession(machineId, projectId, sessionId);
    },
    onSuccess: (fork) => {
      const source = queryClient
        .getQueryData<SessionSummary[]>(qk.sessions(machineId, projectId))
        ?.find((session) => session.sessionId === sessionId);
      addSessionToCache(queryClient, machineId, projectId, fork.sessionId, '', {
        permissionMode: source?.permissionMode,
        model: source?.model,
        effort: source?.effort,
      });
      onForked(fork.sessionId);
    },
    onError: failed('Could not fork the session'),
  });
}

// A ref callback: React calls it when the highlight moves to another row, which keeps that row in view.
function scrollIntoList(element: HTMLButtonElement | null): void {
  element?.scrollIntoView({ block: 'nearest' });
}

interface Suggestion {
  key: string;
  title: string;
  detail?: string;
}

function SuggestionList({
  id,
  label,
  items,
  active,
  status,
  onPick,
}: {
  /** The listbox id; row `n` gets `${id}-${n}`, which is what the text area points at as its active row. */
  id: string;
  label: string;
  items: Suggestion[];
  active: number;
  /** Shown when there is nothing to pick: searching, no match, or the reason the search failed. */
  status?: string;
  onPick: (index: number) => void;
}) {
  return (
    <div
      id={id}
      role="listbox"
      aria-label={label}
      className="absolute inset-x-0 bottom-full z-20 mb-2 max-h-[min(15rem,35dvh)] overflow-y-auto overscroll-contain rounded-lg bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10"
    >
      {items.map((item, index) => (
        <button
          key={item.key}
          ref={index === active ? scrollIntoList : undefined}
          id={`${id}-${index}`}
          type="button"
          role="option"
          aria-selected={index === active}
          className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 pointer-coarse:min-h-10 text-left text-sm outline-none aria-selected:bg-accent aria-selected:text-accent-foreground"
          // Keeps the caret in the text area: a tap on a suggestion must not close the keyboard.
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onPick(index)}
        >
          <span className="max-w-[60%] shrink-0 truncate font-medium">{item.title}</span>
          {item.detail ? <span className="min-w-0 truncate text-muted-foreground text-xs">{item.detail}</span> : null}
        </button>
      ))}
      {items.length === 0 && status ? <p className="px-2 py-2.5 text-muted-foreground text-sm">{status}</p> : null}
    </div>
  );
}

function ContinueOnWeb({
  machineId,
  projectId,
  sessionId,
  onForked,
}: {
  machineId: string;
  projectId: string;
  sessionId: string;
  onForked: (sessionId: string) => void;
}) {
  const fork = useFork(machineId, projectId, sessionId, onForked);
  return (
    <div className="shrink-0 border-t px-3 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
      <div className="mx-auto flex w-full max-w-3xl min-w-0 flex-wrap items-center justify-between gap-3">
        <p className="min-w-0 flex-1 basis-48 text-muted-foreground text-sm">
          This session was started in a terminal, so it is read-only here. Continuing makes a copy you can chat in.
        </p>
        <Button className="h-10 px-4" disabled={fork.isPending} onClick={() => fork.mutate()}>
          {fork.isPending ? <Loader2Icon className="animate-spin" /> : null}
          Continue on web
        </Button>
      </div>
    </div>
  );
}

export interface ComposerProps {
  machineId: string;
  projectId: string;
  /** Null on the new-session route: the first send creates the session. */
  sessionId: string | null;
  state: SessionState;
  /** A session started in a terminal cannot be written to; it offers a fork in place of the input. */
  local?: boolean;
  onCreated?: (sessionId: string) => void;
  onForked: (sessionId: string) => void;
}

export function Composer(props: ComposerProps) {
  if (props.local && props.sessionId !== null) {
    return (
      <ContinueOnWeb
        machineId={props.machineId}
        projectId={props.projectId}
        sessionId={props.sessionId}
        onForked={props.onForked}
      />
    );
  }
  return <ComposerForm {...props} />;
}

interface Outgoing {
  text: string;
  /** The text area's content when the message left, to tell whether the person kept typing meanwhile. */
  rawText: string;
  images: DraftImage[];
  force: boolean;
  /** Cuts the running turn instead of queueing after it. */
  now: boolean;
}

function ComposerForm({ machineId, projectId, sessionId, state, onCreated, onForked }: ComposerProps) {
  const queryClient = useQueryClient();
  const storageKey = draftStorageKey(sessionId ?? `new:${projectId}`);
  const [initial] = useState(() => storedDraft(storageKey));
  const initialText = initial.text ?? '';
  const [text, setText] = useState(initialText);
  const [images, setImages] = useState<DraftImage[]>([]);
  const [caret, setCaret] = useState(initialText.length);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [highlight, setHighlight] = useState({ signature: '', index: 0 });
  const [conflict, setConflict] = useState<Outgoing | null>(null);
  // A new session has no stream, so its overrides keep base null and are the choices its draft stores.
  const [modeOverride, setModeOverride] = useState<{ base: PermissionMode | null; value: PermissionMode } | null>(() =>
    sessionId === null && initial.mode ? { base: null, value: initial.mode } : null,
  );
  const [modelOverride, setModelOverride] = useState<{ base: string | null; value: string } | null>(() =>
    sessionId === null && initial.model ? { base: null, value: initial.model } : null,
  );
  const [effortOverride, setEffortOverride] = useState<{
    base: EffortLevel | null;
    value: EffortLevel | null;
  } | null>(() => (sessionId === null && initial.effort ? { base: null, value: initial.effort } : null));
  const [effortMemory, setEffortMemory] = useState(() => readEffortMemory(machineId));
  const draftMode = sessionId === null ? modeOverride?.value : undefined;
  const draftModel = sessionId === null ? modelOverride?.value : undefined;
  const draftEffort = sessionId === null ? (effortOverride?.value ?? undefined) : undefined;

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const libraryRef = useRef<HTMLInputElement>(null);
  const cameraRef = useRef<HTMLInputElement>(null);
  const latest = useRef({ text, images, mode: draftMode, model: draftModel, effort: draftEffort });
  latest.current = { text, images, mode: draftMode, model: draftModel, effort: draftEffort };
  // Set when the draft has moved on (session created or forked): the unmount write must not bring it back.
  const draftClosed = useRef(false);
  // Until the stored images are read, a write would replace them with the empty list the composer starts with.
  const [imagesLoaded, setImagesLoaded] = useState(false);
  const imagesLoadedRef = useRef(false);
  imagesLoadedRef.current = imagesLoaded;

  useEffect(() => {
    const timer = setTimeout(() => {
      if (!draftClosed.current)
        writeDraft(storageKey, { text, images, mode: draftMode, model: draftModel, effort: draftEffort }, imagesLoaded);
    }, DRAFT_WRITE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [storageKey, text, images, draftMode, draftModel, draftEffort, imagesLoaded]);

  // An effect, not the initial state: object URLs made during render would be revoked by StrictMode's simulated unmount.
  useEffect(() => {
    const carried = sessionId === null ? undefined : carriedDrafts.get(sessionId);
    if (sessionId !== null && carried) {
      carriedDrafts.delete(sessionId);
      setText(carried.text);
      setCaret(carried.text.length);
      setImages(toDraftImages(carried.images));
      setImagesLoaded(true);
      return;
    }
    let cancelled = false;
    void loadDraftImages(storageKey).then((files) => {
      if (cancelled) return;
      // Images attached while the read was running win over the stored ones.
      if (files.length > 0) setImages((current) => (current.length > 0 ? current : toDraftImages(files)));
      setImagesLoaded(true);
    });
    return () => {
      cancelled = true;
    };
  }, [sessionId, storageKey]);

  useEffect(() => {
    // A write still waiting on its timer would be lost with the component or a killed tab, so it happens now.
    const flush = () => {
      if (!draftClosed.current) writeDraft(storageKey, latest.current, imagesLoadedRef.current);
    };
    // Mobile browsers often skip `pagehide` when the user only switches apps, and may kill the tab after.
    const onHidden = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onHidden);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onHidden);
      flush();
      revoke(latest.current.images);
    };
  }, [storageKey]);

  useEffect(() => {
    const onPrefill = (event: Event) => {
      const { key, text: added } = (event as CustomEvent<{ key: string; text: string }>).detail;
      if (key === storageKey) setText((current) => appendDraftText(current, added));
    };
    window.addEventListener(PREFILL_EVENT, onPrefill);
    return () => window.removeEventListener(PREFILL_EVENT, onPrefill);
  }, [storageKey]);

  // No stream event follows a change on a session that is not live, so the answer of the call is shown until one does.
  const sessions = useQuery({
    queryKey: qk.sessions(machineId, projectId),
    queryFn: () => listSessions(machineId, projectId),
    enabled: sessionId !== null,
  });
  const stored = sessions.data?.find((session) => session.sessionId === sessionId);
  // A stopped session's log still holds the mode it last ran with; the machine's stored value is the one its next start uses.
  const stopped = stored !== undefined && stored.state === null;
  const reportedMode = stopped ? (stored.permissionMode ?? null) : state.permissionMode;
  const reportedModel = stopped ? (stored.model ?? null) : state.model;
  const mode =
    modeOverride && modeOverride.base === state.permissionMode
      ? modeOverride.value
      : (reportedMode ?? stored?.permissionMode ?? DEFAULT_MODE);
  const ownModel =
    modelOverride && modelOverride.base === state.model
      ? modelOverride.value
      : (reportedModel ?? stored?.model ?? null);
  const reportedEffort = stopped ? (stored.effort ?? null) : state.effort;
  const effort =
    effortOverride && effortOverride.base === state.effort
      ? effortOverride.value
      : (reportedEffort ?? stored?.effort ?? null);
  // An override whose base the stream has left is dropped: the stream returning to that base later must not revive it.
  useEffect(() => {
    if (modeOverride && modeOverride.base !== state.permissionMode) setModeOverride(null);
  }, [modeOverride, state.permissionMode]);
  useEffect(() => {
    if (modelOverride && modelOverride.base !== state.model) setModelOverride(null);
  }, [modelOverride, state.model]);
  useEffect(() => {
    if (effortOverride && effortOverride.base !== state.effort) setEffortOverride(null);
  }, [effortOverride, state.effort]);
  // A session that is not live has reported no models, so the machine's last known list stands in.
  const knownModels = useQuery({
    queryKey: qk.models(machineId),
    queryFn: () => listModels(machineId),
    enabled: state.models.length === 0,
    retry: false,
    // An empty list is read again on the next mount: a session started since then has stored one. A full one ages, as an alias names a newer model after an update.
    staleTime: (query) => ((query.state.data?.length ?? 0) > 0 ? MODELS_STALE_MS : 0),
  });
  const reportedModels: ModelsResponse = state.models.length > 0 ? state.models : (knownModels.data ?? []);
  const models = latestModels(reportedModels);
  // Until the session list is read, a session that reported no model may still have one stored.
  const modelPending = sessionId !== null && ownModel === null && sessions.isPending;
  // A session with no model of its own would run whatever the machine's settings hold, so the one shown here is sent with its next message.
  const model =
    (ownModel === null || ownModel === DEFAULT_MODEL_VALUE) && !modelPending
      ? (defaultModel(reportedModels)?.value ?? ownModel)
      : ownModel;
  // A session can run a model the picker no longer lists, such as an older version; it still gets its name, and the tick goes to the listed entry it resolves to.
  const runningModel =
    reportedModels.find((entry) => entry.value === model) ??
    reportedModels.find((entry) => entry.value !== DEFAULT_MODEL_VALUE && entry.resolvedModel === model);
  const currentModel =
    models.find((entry) => entry.value === runningModel?.value) ??
    models.find(
      (entry) => runningModel?.resolvedModel !== undefined && entry.resolvedModel === runningModel.resolvedModel,
    );
  const modelLabel =
    (currentModel ?? runningModel)?.displayName ??
    model ??
    (modelPending || (state.models.length === 0 && knownModels.isPending) ? '…' : 'Default');
  const effortLevelsOf = (entry: ModelsResponse[number] | undefined): EffortLevel[] =>
    EFFORT_LEVELS.filter((level) => entry?.supportedEffortLevels?.includes(level));
  const effortLevels = effortLevelsOf(currentModel ?? runningModel);
  // Keyed by the model a value resolves to, so `default` and the alias it runs share one entry.
  const effortKeyOf = (value: string | null): string => {
    const entry = reportedModels.find((candidate) =>
      value === null
        ? candidate.value === DEFAULT_MODEL_VALUE
        : candidate.value === value || candidate.resolvedModel === value,
    );
    return entry?.resolvedModel ?? entry?.value ?? value ?? DEFAULT_MODEL_VALUE;
  };
  const modelKey = effortKeyOf(model);
  const knownDefaultEffort = effortMemory.defaults[modelKey];
  // A session or draft left on Default takes the level last picked on its model; a session gets it with its next message.
  const rememberedEffort = effort === null ? effortForModel(effortMemory, modelKey, effortLevels) : null;
  const shownEffort = effort ?? rememberedEffort;
  const runningEffort = shownEffort ?? knownDefaultEffort;
  const rememberEffort = (update: (memory: typeof effortMemory) => typeof effortMemory) =>
    setEffortMemory((current) => {
      const next = update(current);
      writeEffortMemory(machineId, next);
      return next;
    });
  const reportedDefaultKey = state.defaultEffort ? effortKeyOf(state.defaultEffort.model) : undefined;
  const reportedDefaultLevel = state.defaultEffort?.level;
  useEffect(() => {
    if (reportedDefaultKey === undefined || reportedDefaultLevel === undefined) return;
    setEffortMemory((memory) => {
      if (memory.defaults[reportedDefaultKey] === reportedDefaultLevel) return memory;
      const next = { ...memory, defaults: { ...memory.defaults, [reportedDefaultKey]: reportedDefaultLevel } };
      writeEffortMemory(machineId, next);
      return next;
    });
  }, [reportedDefaultKey, reportedDefaultLevel, machineId]);

  const changeMode = useMutation({
    mutationFn: (next: PermissionMode) => {
      if (sessionId === null) return Promise.resolve({ mode: next });
      return setPermissionMode(machineId, projectId, sessionId, next);
    },
    onSuccess: (result) => {
      setModeOverride({ base: state.permissionMode, value: result.mode });
      void queryClient.invalidateQueries({ queryKey: qk.sessions(machineId, projectId) });
    },
    onError: failed('Could not change the permission mode'),
  });
  const changeModel = useMutation({
    mutationFn: async (next: string) => {
      const levels = effortLevelsOf(models.find((entry) => entry.value === next));
      const nextEffort = effortForModel(effortMemory, effortKeyOf(next), levels);
      if (sessionId === null) return { model: next, effort: nextEffort };
      return setModel(machineId, projectId, sessionId, next, nextEffort);
    },
    onSuccess: (result) => {
      setModelOverride({ base: state.model, value: result.model });
      setEffortOverride({ base: state.effort, value: result.effort ?? null });
      void queryClient.invalidateQueries({ queryKey: qk.sessions(machineId, projectId) });
    },
    onError: failed('Could not change the model'),
  });
  const changeEffort = useMutation({
    mutationFn: (next: EffortLevel | null) => {
      if (sessionId === null) return Promise.resolve({ effort: next });
      return setEffort(machineId, projectId, sessionId, next);
    },
    // Shown at once: the menu stays open, and over the tunnel the slider would otherwise snap back until the reply.
    onMutate: (next) => {
      const previous = effortOverride;
      setEffortOverride({ base: state.effort, value: next });
      return { previous };
    },
    onSuccess: (result) => {
      setEffortOverride({ base: state.effort, value: result.effort });
      rememberEffort((memory) => ({ ...memory, chosen: { ...memory.chosen, [modelKey]: result.effort } }));
      void queryClient.invalidateQueries({ queryKey: qk.sessions(machineId, projectId) });
    },
    onError: (error, _next, context) => {
      setEffortOverride(context?.previous ?? null);
      failed('Could not change the effort')(error);
    },
  });
  const interrupt = useMutation({
    mutationFn: () => {
      if (sessionId === null) throw new Error('There is no session to stop yet.');
      return interruptSession(machineId, projectId, sessionId);
    },
    onError: failed('Could not stop the turn'),
  });

  const closeDraft = () => {
    draftClosed.current = true;
    writeDraft(storageKey, { text: '', images: [] }, true);
  };

  const fork = useFork(machineId, projectId, sessionId, (forkId) => {
    // The unsent message goes along to the fork, where it can be sent; the stored copy covers a reload on the way.
    const { text: unsentText, images: unsentImages } = latest.current;
    if (unsentText !== '' || unsentImages.length > 0) {
      carriedDrafts.set(forkId, {
        text: unsentText,
        images: unsentImages.map((image) => image.file),
      });
    }
    writeDraft(draftStorageKey(forkId), { text: latest.current.text, images: latest.current.images }, true);
    closeDraft();
    onForked(forkId);
  });

  const send = useMutation({
    mutationFn: async (
      outgoing: Outgoing,
    ): Promise<{ created: { sessionId: string; settings: SessionSettings } | null }> => {
      const message = { text: outgoing.text, images: outgoing.images.map((image) => image.file) };
      if (sessionId === null) {
        const settings = { permissionMode: mode, model: model ?? undefined, effort: shownEffort ?? undefined };
        const created = await createSession(machineId, projectId, message, settings);
        return { created: { sessionId: created.sessionId, settings } };
      }
      if (model !== null && model !== ownModel) {
        await setModel(machineId, projectId, sessionId, model, shownEffort);
      } else if (rememberedEffort !== null) {
        try {
          await setEffort(machineId, projectId, sessionId, rememberedEffort);
        } catch (error) {
          failed('Could not change the effort')(error);
        }
      }
      await sendMessage(machineId, projectId, sessionId, message, { force: outgoing.force, now: outgoing.now });
      return { created: null };
    },
    onSuccess: ({ created }, outgoing) => {
      const sent = new Set(outgoing.images.map((image) => image.id));
      // What was typed after the message left stays; the sent text in front of it goes.
      const typed = latest.current.text;
      if (typed.startsWith(outgoing.rawText)) {
        setText(typed.slice(outgoing.rawText.length));
        setCaret((current) => Math.max(0, current - outgoing.rawText.length));
      }
      setImages((current) => current.filter((image) => !sent.has(image.id)));
      revoke(outgoing.images);
      if (created === null) {
        // A composer that unmounted mid-send stored the text as a draft and can no longer clear it through its state.
        if ((storedDraft(storageKey).text ?? '') === outgoing.rawText)
          writeDraft(storageKey, { text: '', images: [] }, true);
        void queryClient.invalidateQueries({ queryKey: qk.sessions(machineId, projectId) });
        return;
      }
      closeDraft();
      addSessionToCache(queryClient, machineId, projectId, created.sessionId, outgoing.text, created.settings);
      onCreated?.(created.sessionId);
    },
    onError: (error, outgoing) => {
      if (error instanceof ApiError && error.code === 'session_changed_outside' && !outgoing.force) {
        setConflict(outgoing);
        return;
      }
      failed('Message not sent')(error);
    },
  });

  const hasContent = text.trim() !== '' || images.length > 0;
  const canSend = !send.isPending && hasContent;
  const submit = (now = false) => {
    if (!canSend) return;
    send.mutate({ text: text.trim(), rawText: text, images, force: false, now });
  };

  const addFiles = (files: File[]) => {
    if (files.length === 0) return;
    let room = MAX_IMAGES - latest.current.images.length;
    const accepted: DraftImage[] = [];
    const rejected = new Set<string>();
    for (const file of files) {
      if (!(IMAGE_MEDIA_TYPES as readonly string[]).includes(file.type)) {
        rejected.add('Only PNG, JPEG, WebP and GIF images can be attached.');
      } else if (file.size > MAX_IMAGE_BYTES) {
        rejected.add('An image can be at most 20 MB.');
      } else if (room <= 0) {
        rejected.add(`A message can carry at most ${MAX_IMAGES} images.`);
      } else {
        room -= 1;
        accepted.push({ id: nextImageId(), file, url: URL.createObjectURL(file) });
      }
    }
    for (const reason of rejected) toast.add({ type: 'error', title: 'Image not attached', description: reason });
    if (accepted.length === 0) return;
    setImages((current) => [...current, ...accepted]);
  };

  const removeImage = (image: DraftImage) => {
    revoke([image]);
    setImages((current) => current.filter((other) => other.id !== image.id));
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData.files).filter((file) => file.type.startsWith('image/'));
    if (files.length === 0) return;
    event.preventDefault();
    addFiles(files);
  };

  const commands = useProjectCommands(machineId, projectId, state);
  // The command menu follows a `/` that starts the input; the file menu follows the `@` word the caret is in.
  const slashQuery = /^\/(\S*)$/.exec(text)?.[1]?.toLowerCase() ?? null;
  const mentionQuery = slashQuery === null ? (/(?:^|\s)@([^\s@]*)$/.exec(text.slice(0, caret))?.[1] ?? null) : null;
  const debouncedMention = useDebounced(mentionQuery, MENTION_DEBOUNCE_MS);
  const signature =
    slashQuery !== null ? `slash:${slashQuery}` : mentionQuery !== null ? `mention:${caret - mentionQuery.length}` : '';
  const menuOpen = signature !== '' && signature !== dismissed;

  // Leaving the query is what aborts the request before it: the query function hands its signal to `listMentions`.
  const mentions = useQuery({
    queryKey: qk.mentions(machineId, projectId, debouncedMention ?? ''),
    queryFn: ({ signal }) => listMentions(machineId, projectId, debouncedMention ?? '', signal),
    enabled: menuOpen && mentionQuery !== null && debouncedMention !== null,
    retry: false,
    staleTime: 30_000,
    placeholderData: keepPreviousData,
  });

  const slashItems = useMemo<Suggestion[]>(() => {
    if (slashQuery === null) return [];
    const matching = commands.filter((command) => command.name.toLowerCase().includes(slashQuery));
    // A name starting with the typed text is the likelier target than one merely containing it.
    matching.sort(
      (a, b) =>
        Number(b.name.toLowerCase().startsWith(slashQuery)) - Number(a.name.toLowerCase().startsWith(slashQuery)),
    );
    return matching.slice(0, SUGGESTION_LIMIT).map((command) => ({
      key: command.name,
      title: `/${command.name}`,
      detail: command.description || command.argumentHint,
    }));
  }, [commands, slashQuery]);
  const mentionItems = useMemo<Suggestion[]>(
    () =>
      (mentions.data?.matches ?? []).slice(0, SUGGESTION_LIMIT).map((match) => ({
        key: match.path,
        title: match.name,
        detail: match.path,
      })),
    [mentions.data],
  );

  const items = slashQuery !== null ? slashItems : mentionItems;
  let mentionStatus = 'No matching files';
  if (mentions.error instanceof ApiError && mentions.error.code === 'ripgrep_unavailable') {
    mentionStatus = 'ripgrep is not installed on this machine';
  } else if (mentions.isError) mentionStatus = errorMessage(mentions.error);
  else if (mentions.isFetching || debouncedMention !== mentionQuery) mentionStatus = 'Searching…';
  // A failed search shows its reason instead of the results of an earlier query.
  const shownItems = slashQuery === null && mentions.isError ? [] : items;
  const showMenu = menuOpen && (slashQuery === null || shownItems.length > 0);
  // Rows kept from an earlier query stay on screen until the new answer arrives; they are not what was typed.
  const mentionsStale = slashQuery === null && (mentions.isPlaceholderData || debouncedMention !== mentionQuery);
  const listId = useId();
  // The highlight returns to the first row whenever the typed query changes the list.
  const highlightKey = `${signature}:${slashQuery ?? mentionQuery ?? ''}`;
  const activeIndex =
    highlight.signature === highlightKey ? Math.max(0, Math.min(highlight.index, shownItems.length - 1)) : 0;

  const placeCaret = (position: number) => {
    setCaret(position);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(position, position);
    });
  };

  const pick = (index: number) => {
    const item = shownItems[index];
    if (!item) return;
    if (slashQuery !== null) {
      const next = `${item.title} `;
      setText(next);
      placeCaret(next.length);
      return;
    }
    if (mentionQuery === null) return;
    const start = caret - mentionQuery.length - 1;
    const inserted = `@${item.key} `;
    setText(text.slice(0, start) + inserted + text.slice(caret));
    placeCaret(start + inserted.length);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // Enter during IME composition confirms a candidate; it must neither pick nor send.
    if (event.nativeEvent.isComposing) return;
    if (showMenu) {
      if (event.key === 'Escape') {
        event.preventDefault();
        setDismissed(signature);
        return;
      }
      if (shownItems.length > 0) {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          const step = event.key === 'ArrowDown' ? 1 : -1;
          const index = (activeIndex + step + shownItems.length) % shownItems.length;
          setHighlight({ signature: highlightKey, index });
          return;
        }
        if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
          event.preventDefault();
          if (!mentionsStale) pick(activeIndex);
          return;
        }
      }
    }
    if (event.key !== 'Enter' || event.shiftKey) return;
    // On a touch keyboard Enter is the only way to a new line, so sending is left to the button there.
    if (window.matchMedia('(pointer: coarse)').matches) return;
    event.preventDefault();
    submit();
  };

  const running = state.state === 'running' || state.state === 'requires_action';
  const ModeIcon = MODE_ICONS[mode];
  // Shares the sidebar's cached list; an older arcremote would quietly queue a `now` message.
  const machines = useQuery({ queryKey: qk.machines, queryFn: listMachines });
  const machineVersion = machines.data?.find((machine) => machine.id === machineId)?.version;
  const canSendNow = machineVersion != null && isVersionAtLeast(machineVersion, SEND_NOW_SINCE);

  return (
    <div className="shrink-0 px-3 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
      <div className="@container/composer relative mx-auto w-full max-w-3xl min-w-0">
        {showMenu ? (
          <SuggestionList
            id={listId}
            label={slashQuery !== null ? 'Commands' : 'Files'}
            items={shownItems}
            active={activeIndex}
            status={slashQuery === null ? mentionStatus : undefined}
            onPick={pick}
          />
        ) : null}
        <InputGroup className="h-auto">
          {images.length > 0 ? (
            <InputGroupAddon align="block-start">
              <AttachmentGroup className="w-full">
                {images.map((image) => (
                  <Attachment key={image.id} size="xs" orientation="vertical" className="w-20">
                    <AttachmentMedia variant="image">
                      <img src={image.url} alt={image.file.name} />
                    </AttachmentMedia>
                    <AttachmentActions className="group-data-[orientation=vertical]/attachment:top-1.5 group-data-[orientation=vertical]/attachment:right-1.5">
                      <AttachmentAction
                        variant="secondary"
                        aria-label={`Remove ${image.file.name}`}
                        className="relative after:absolute after:-inset-2 after:content-['']"
                        onClick={() => removeImage(image)}
                      >
                        <XIcon />
                      </AttachmentAction>
                    </AttachmentActions>
                  </Attachment>
                ))}
              </AttachmentGroup>
            </InputGroupAddon>
          ) : null}
          <InputGroupTextarea
            ref={textareaRef}
            value={text}
            rows={1}
            placeholder={sessionId === null ? 'Describe a task to start a session' : 'Message Claude'}
            aria-label="Message"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={showMenu}
            aria-controls={showMenu ? listId : undefined}
            aria-activedescendant={showMenu && shownItems.length > 0 ? `${listId}-${activeIndex}` : undefined}
            className="max-h-48 min-h-11 px-3"
            onChange={(event) => {
              setText(event.target.value);
              setCaret(event.target.selectionStart);
            }}
            onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
          />
          <InputGroupAddon align="block-end" className="gap-2 px-2.5 pb-2">
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      variant="ghost"
                      className={`${PICKER_TRIGGER} min-w-6 shrink-0`}
                      aria-label="Attach an image"
                    />
                  }
                >
                  <PlusIcon />
                </DropdownMenuTrigger>
                <DropdownMenuContent side="top" className="w-48">
                  <DropdownMenuItem className={MENU_ITEM} onClick={() => libraryRef.current?.click()}>
                    <ImageIcon />
                    Photo library
                  </DropdownMenuItem>
                  <DropdownMenuItem className={MENU_ITEM} onClick={() => cameraRef.current?.click()}>
                    <CameraIcon />
                    Take a photo
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      variant="ghost"
                      className={`${PICKER_TRIGGER} shrink-0`}
                      aria-label={`Permission mode: ${MODE_LABELS[mode]}`}
                    />
                  }
                >
                  <ModeIcon />
                  <span className="hidden @lg/composer:inline">{MODE_SHORT_LABELS[mode]}</span>
                  <ChevronDownIcon />
                </DropdownMenuTrigger>
                <DropdownMenuContent side="top" align="start" className="w-64">
                  {MODE_OPTIONS.map((option) => (
                    <DropdownMenuItem
                      key={option.mode}
                      className={MENU_ITEM}
                      onClick={() => {
                        if (option.mode !== mode && !changeMode.isPending) changeMode.mutate(option.mode);
                      }}
                    >
                      <CheckIcon className={option.mode === mode ? '' : 'opacity-0'} />
                      <span className="flex min-w-0 flex-col">
                        <span className="truncate">{MODE_LABELS[option.mode]}</span>
                        <span className="truncate text-muted-foreground text-xs">{option.description}</span>
                      </span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
              <DropdownMenu>
                <DropdownMenuTrigger
                  // The model name is short and tells sessions apart, so the permission mode gives way first on a narrow screen.
                  render={
                    <Button
                      variant="ghost"
                      className={`${PICKER_TRIGGER} shrink-0`}
                      aria-label={`Model: ${modelLabel}`}
                    />
                  }
                >
                  <span className="min-w-0 max-w-[16ch] truncate">{modelLabel}</span>
                  {effortLevels.length > 0 ? (
                    <span className="shrink-0 text-muted-foreground">
                      · {runningEffort === undefined ? 'Default' : EFFORT_LABELS[runningEffort]}
                    </span>
                  ) : null}
                  <ChevronDownIcon />
                </DropdownMenuTrigger>
                <DropdownMenuContent side="top" align="start" className="w-64">
                  {models.map((option) => (
                    <DropdownMenuItem
                      key={option.value}
                      className={MENU_ITEM}
                      onClick={() => {
                        if (option.value !== currentModel?.value && !changeModel.isPending) {
                          changeModel.mutate(option.value);
                        }
                      }}
                    >
                      <CheckIcon className={option.value === currentModel?.value ? '' : 'opacity-0'} />
                      <span className="flex min-w-0 flex-col">
                        <span className="truncate">{option.displayName}</span>
                        {option.description ? (
                          <span className="truncate text-muted-foreground text-xs">{option.description}</span>
                        ) : null}
                      </span>
                    </DropdownMenuItem>
                  ))}
                  {models.length === 0 ? (
                    <p className="px-2 py-2.5 text-muted-foreground text-sm">
                      {knownModels.isError
                        ? modelsError(knownModels.error)
                        : knownModels.isPending
                          ? 'Loading models…'
                          : 'No models reported yet'}
                    </p>
                  ) : null}
                  {effortLevels.length > 0 ? (
                    <>
                      <DropdownMenuSeparator />
                      <EffortPicker
                        levels={effortLevels}
                        effort={shownEffort}
                        knownDefault={knownDefaultEffort}
                        onPick={(next) => changeEffort.mutate(next)}
                      />
                    </>
                  ) : null}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {sessionId !== null ? (
                <ContextMeter
                  machineId={machineId}
                  projectId={projectId}
                  sessionId={sessionId}
                  runState={state.state}
                />
              ) : null}
              {running ? (
                <Button
                  variant="outline"
                  size="icon"
                  className={`${TURN_BUTTON} ${SOFT_DISABLED}`}
                  aria-label="Stop"
                  disabled={interrupt.isPending}
                  focusableWhenDisabled
                  onClick={() => interrupt.mutate()}
                >
                  <SquareIcon />
                </Button>
              ) : null}
              {!running || hasContent || send.isPending ? (
                <Button
                  size="icon"
                  disabled={!canSend}
                  focusableWhenDisabled
                  aria-label={send.isPending ? 'Sending' : running ? 'Queue message' : 'Send'}
                  className={`${TURN_BUTTON} ${SOFT_DISABLED}`}
                  onClick={() => submit()}
                >
                  {send.isPending ? <Loader2Icon className="animate-spin" /> : <ArrowUpIcon />}
                </Button>
              ) : null}
              {running && hasContent && canSendNow ? (
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon"
                        className={`${TOOL_BUTTON} ${SOFT_DISABLED} text-muted-foreground`}
                        aria-label="Send options"
                        disabled={!canSend}
                        focusableWhenDisabled
                      />
                    }
                  >
                    <ChevronDownIcon />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent side="top" align="end" className="w-56">
                    <DropdownMenuItem className={MENU_ITEM} onClick={() => submit(true)}>
                      <span className="flex min-w-0 flex-col">
                        <span className="truncate">Send now</span>
                        <span className="truncate text-muted-foreground text-xs">Stop the turn and run this next</span>
                      </span>
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
            </div>
          </InputGroupAddon>
        </InputGroup>
        {/* Outside the group: its add-on focuses the first input it finds when the bar is clicked. */}
        <input
          ref={libraryRef}
          type="file"
          accept={IMAGE_MEDIA_TYPES.join(',')}
          multiple
          hidden
          tabIndex={-1}
          onChange={(event) => {
            addFiles(Array.from(event.target.files ?? []));
            event.target.value = '';
          }}
        />
        <input
          ref={cameraRef}
          type="file"
          accept="image/*"
          capture="environment"
          hidden
          tabIndex={-1}
          onChange={(event) => {
            addFiles(Array.from(event.target.files ?? []));
            event.target.value = '';
          }}
        />
      </div>
      <Dialog
        open={conflict !== null}
        onOpenChange={(open) => {
          if (!open && !fork.isPending) setConflict(null);
        }}
      >
        <DialogContent showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>This session changed outside arcRemote</DialogTitle>
            <DialogDescription>
              It was continued somewhere else, most likely in a terminal, since it last ran here. Continue anyway to
              send your message into it, or fork to keep working in a copy.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" className="h-10 px-4" disabled={fork.isPending} onClick={() => setConflict(null)}>
              Cancel
            </Button>
            <Button variant="outline" className="h-10 px-4" disabled={fork.isPending} onClick={() => fork.mutate()}>
              {fork.isPending ? <Loader2Icon className="animate-spin" /> : null}
              Fork
            </Button>
            <Button
              className="h-10 px-4"
              disabled={fork.isPending}
              onClick={() => {
                if (conflict) send.mutate({ ...conflict, force: true });
                setConflict(null);
              }}
            >
              Continue anyway
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
