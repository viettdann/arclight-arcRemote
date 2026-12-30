import type { Project, SessionSummary } from '@arcremote/shared/api';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import {
  ChevronsUpDownIcon,
  EllipsisVerticalIcon,
  FolderIcon,
  GitBranchIcon,
  FolderOpenIcon,
  MonitorIcon,
  PlusIcon,
  RocketIcon,
  SettingsIcon,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { errorMessage, listMachines, listProjects, listSessions, qk } from '@/api';
import { ClaudeUsage } from '@/components/claude-usage';
import { DeployDialog } from '@/components/deploy-dialog';
import { FolderPicker } from '@/components/folder-picker';
import { useOpenGitPanel } from '@/components/git-panel';
import { OnlineDot } from '@/components/online-dot';
import { SessionActions } from '@/components/session-actions';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupAction,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSkeleton,
  SidebarMenuSub,
  SidebarMenuSubItem,
  useSidebar,
} from '@/components/ui/sidebar';
import { cn } from '@/lib/utils';

// Hover is on the row, not the link, so the row stays lit while the pointer is on its actions button.
const ROW_LINK_CLASS =
  'flex min-w-0 flex-1 rounded-md text-sm outline-none ring-sidebar-ring focus-visible:ring-2 group-hover/menu-sub-item:bg-sidebar-accent group-hover/menu-sub-item:text-sidebar-accent-foreground data-[status=active]:bg-sidebar-accent data-[status=active]:font-medium data-[status=active]:text-sidebar-accent-foreground';

// A touch screen has no hover, so the actions button and the room it needs are always there.
const ROW_ACTIONS_ROOM_CLASS =
  'pr-11 md:pr-9 [@media(hover:hover)]:pr-2 group-hover/menu-sub-item:pr-11 group-focus-within/menu-sub-item:pr-11 group-has-data-popup-open/menu-sub-item:pr-11 md:group-hover/menu-sub-item:pr-9 md:group-focus-within/menu-sub-item:pr-9 md:group-has-data-popup-open/menu-sub-item:pr-9';

const ROW_ACTIONS_CLASS =
  'absolute top-1/2 right-0.5 -translate-y-1/2 text-muted-foreground group-hover/menu-sub-item:opacity-100 group-focus-within/menu-sub-item:opacity-100 data-popup-open:opacity-100 [@media(hover:hover)]:opacity-0';

// Its own group, not the menu item's: that one also covers the folder's sessions.
const FOLDER_ACTIONS_ROOM_CLASS =
  'pr-11 md:pr-9 [@media(hover:hover)]:pr-2 group-hover/folder-row:pr-11 group-has-data-popup-open/folder-row:pr-11 md:group-hover/folder-row:pr-9 md:group-has-data-popup-open/folder-row:pr-9';

const FOLDER_ACTIONS_CLASS =
  'absolute top-1/2 right-0.5 size-10 -translate-y-1/2 text-muted-foreground group-hover/folder-row:opacity-100 data-popup-open:opacity-100 md:size-8 [@media(hover:hover)]:opacity-0';

export function AppSidebar({ machineId }: { machineId: string }) {
  const { setOpenMobile } = useSidebar();
  const closeMobile = () => setOpenMobile(false);
  const machines = useQuery({ queryKey: qk.machines, queryFn: listMachines });
  const machine = machines.data?.find((entry) => entry.id === machineId);

  return (
    <Sidebar className="md:top-(--app-bar-height) md:h-[calc(100svh-var(--app-bar-height))]">
      {/* From `md` up the switcher is in the app bar. */}
      <SidebarHeader className="min-h-14 justify-center border-b py-0 pt-[env(safe-area-inset-top)] md:hidden">
        <MachineSwitcher machineId={machineId} />
      </SidebarHeader>

      <SidebarContent className="px-2">
        {machine?.online ? (
          <ProjectTree machineId={machineId} onNavigate={closeMobile} />
        ) : machine ? (
          <p className="p-4 text-muted-foreground text-sm">
            This machine is offline. Its folders and sessions appear when it reconnects.
          </p>
        ) : machines.data ? (
          <p className="p-4 text-muted-foreground text-sm">This machine is not registered.</p>
        ) : null}
      </SidebarContent>

      <SidebarFooter className="px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:pb-2">
        <SidebarMenu>
          <ClaudeUsage machineId={machineId} online={machine?.online ?? false} />
          <SidebarMenuItem>
            <SidebarMenuButton
              className="h-10 data-[status=active]:bg-sidebar-accent data-[status=active]:font-medium md:h-8"
              render={<Link to="/settings" onClick={closeMobile} />}
            >
              <SettingsIcon />
              <span>Settings</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
}

/** Without a `machineId` (the Settings page) it offers the machines to go to. */
export function MachineSwitcher({ machineId }: { machineId: string | undefined }) {
  const navigate = useNavigate();
  const { setOpenMobile } = useSidebar();
  const onNavigate = () => setOpenMobile(false);
  const query = useQuery({ queryKey: qk.machines, queryFn: listMachines });
  const machines = query.data;
  const current = machines?.find((entry) => entry.id === machineId);

  if (query.isPending) return <SidebarMenuSkeleton className="h-10 w-40 md:h-8" showIcon />;
  if (query.isError && !machines) {
    return (
      <div className="flex min-w-0 items-center gap-2 px-2">
        <p role="alert" className="min-w-0 truncate text-destructive text-sm">
          {errorMessage(query.error)}
        </p>
        <Button variant="outline" className="h-10 md:h-8" onClick={() => query.refetch()}>
          Retry
        </Button>
      </div>
    );
  }

  const label = current ? (current.name ?? current.id) : machineId === undefined ? 'Select a machine' : machineId;
  // The accessible name replaces the button's content, so it carries the machine and its status too.
  const switcherLabel = current
    ? `Switch machine, current: ${label}, ${current.online ? 'online' : 'offline'}`
    : machineId === undefined
      ? 'Select a machine'
      : `Switch machine, current: ${label}`;

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger render={<SidebarMenuButton className="h-10 md:h-8" aria-label={switcherLabel} />}>
            {current ? <OnlineDot online={current.online} /> : null}
            <span className="min-w-0 truncate font-medium">{label}</span>
            <span className="shrink-0 text-muted-foreground text-xs">
              {current ? (current.online ? 'Online' : 'Offline') : 'Machine'}
            </span>
            <ChevronsUpDownIcon className="ml-auto text-muted-foreground" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="min-w-56">
            {machines === undefined || machines.length === 0 ? (
              <p className="px-1.5 py-2 text-muted-foreground text-sm">No machines yet.</p>
            ) : (
              machines.map((entry) => (
                <DropdownMenuItem
                  key={entry.id}
                  className="min-h-10 md:min-h-8"
                  onClick={() => {
                    onNavigate();
                    navigate({ to: '/m/$machineId', params: { machineId: entry.id } });
                  }}
                >
                  <OnlineDot online={entry.online} />
                  <span className={cn('min-w-0 flex-1 truncate', entry.id === machineId && 'font-medium')}>
                    {entry.name ?? entry.id}
                  </span>
                </DropdownMenuItem>
              ))
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className="min-h-10 md:min-h-8"
              onClick={() => {
                onNavigate();
                navigate({ to: '/' });
              }}
            >
              <MonitorIcon />
              Manage machines
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

function ProjectTree({ machineId, onNavigate }: { machineId: string; onNavigate: () => void }) {
  const navigate = useNavigate();
  const [picking, setPicking] = useState(false);
  const projects = useQuery({ queryKey: qk.projects(machineId), queryFn: () => listProjects(machineId) });

  return (
    <SidebarGroup>
      <SidebarGroupLabel>Folders</SidebarGroupLabel>
      <SidebarGroupAction
        className="top-2 right-2 w-8 md:top-3 md:right-2.5 md:w-6"
        aria-label="Open a folder"
        onClick={() => setPicking(true)}
      >
        <PlusIcon />
      </SidebarGroupAction>
      <SidebarGroupContent>
        {projects.isPending ? (
          <div role="status" aria-label="Loading folders">
            <SidebarMenuSkeleton />
            <SidebarMenuSkeleton />
            <SidebarMenuSkeleton />
            <SidebarMenuSkeleton />
          </div>
        ) : projects.isError ? (
          <div className="flex flex-col items-start gap-2 p-2">
            <p role="alert" className="break-words text-destructive text-sm">
              {errorMessage(projects.error)}
            </p>
            <Button variant="outline" className="h-10 md:h-8" onClick={() => projects.refetch()}>
              Retry
            </Button>
          </div>
        ) : projects.data.length === 0 ? (
          <div className="flex flex-col items-start gap-2 p-2">
            <p className="text-muted-foreground text-sm">No folders yet.</p>
            <Button variant="outline" className="h-10 md:h-8" onClick={() => setPicking(true)}>
              <FolderOpenIcon />
              Open a folder
            </Button>
          </div>
        ) : (
          <SidebarMenu className="gap-1">
            {projects.data.map((project) => (
              <ProjectRow key={project.id} machineId={machineId} project={project} onNavigate={onNavigate} />
            ))}
          </SidebarMenu>
        )}
      </SidebarGroupContent>

      <FolderPicker
        machineId={machineId}
        open={picking}
        onOpenChange={setPicking}
        onOpened={(project) => {
          onNavigate();
          navigate({ to: '/m/$machineId/p/$projectId/new', params: { machineId, projectId: project.id } });
        }}
      />
    </SidebarGroup>
  );
}

function ProjectRow({
  machineId,
  project,
  onNavigate,
}: {
  machineId: string;
  project: Project;
  onNavigate: () => void;
}) {
  const params = useParams({ strict: false });
  const active = params.projectId === project.id;
  const [open, setOpen] = useState(active);
  const [showArchived, setShowArchived] = useState(false);
  const [deploying, setDeploying] = useState(false);
  const openGitPanel = useOpenGitPanel();

  // Arriving in a project by any route (a link, the folder picker, a fork) reveals its sessions.
  useEffect(() => {
    if (active) setOpen(true);
  }, [active]);

  return (
    <Collapsible open={open} onOpenChange={setOpen} render={<SidebarMenuItem />}>
      {/* Above the rename editor (z-20) of a row scrolling under it. */}
      <div className="group/folder-row sticky top-0 z-30 bg-sidebar">
        <CollapsibleTrigger
          render={<SidebarMenuButton className={cn('h-10 md:h-8', FOLDER_ACTIONS_ROOM_CLASS)} title={project.path} />}
          aria-label={`${project.name}, ${open ? 'collapse' : 'expand'}`}
        >
          {open ? (
            <FolderOpenIcon className="text-muted-foreground" />
          ) : (
            <span className="relative flex shrink-0">
              <FolderIcon className="text-muted-foreground" />
              <FolderActivityDot activity={project.activity} />
            </span>
          )}
          <span className="min-w-0 flex-1 truncate font-medium">{project.name}</span>
        </CollapsibleTrigger>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<Button variant="ghost" size="icon" className={FOLDER_ACTIONS_CLASS} title="Folder actions" />}
          >
            <EllipsisVerticalIcon />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-40">
            <DropdownMenuItem
              className="min-h-10 md:min-h-8"
              onClick={() => {
                onNavigate();
                openGitPanel(project.id);
              }}
            >
              <GitBranchIcon />
              Git
            </DropdownMenuItem>
            <DropdownMenuItem className="min-h-10 md:min-h-8" onClick={() => setDeploying(true)}>
              <RocketIcon />
              Deploy
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <DeployDialog
          machineId={machineId}
          project={project}
          open={deploying}
          onOpenChange={setDeploying}
          onNavigate={onNavigate}
        />
      </div>
      <CollapsibleContent>
        {open ? (
          <SessionList
            machineId={machineId}
            projectId={project.id}
            activeSessionId={active ? params.sessionId : undefined}
            showArchived={showArchived}
            onToggleArchived={() => setShowArchived((value) => !value)}
            onNavigate={onNavigate}
          />
        ) : null}
      </CollapsibleContent>
    </Collapsible>
  );
}

function SessionList({
  machineId,
  projectId,
  activeSessionId,
  showArchived,
  onToggleArchived,
  onNavigate,
}: {
  machineId: string;
  projectId: string;
  activeSessionId: string | undefined;
  showArchived: boolean;
  onToggleArchived: () => void;
  onNavigate: () => void;
}) {
  const navigate = useNavigate();
  const sessions = useQuery({
    queryKey: qk.sessions(machineId, projectId),
    queryFn: () => listSessions(machineId, projectId),
  });

  const all = sessions.data ?? [];
  const archivedCount = all.filter((session) => session.archived).length;
  const visible = all
    .filter((session) => showArchived || !session.archived || session.sessionId === activeSessionId)
    .sort((a, b) => b.lastModified - a.lastModified);

  return (
    <SidebarMenuSub className="mx-0 translate-x-0 gap-0.5 border-l-0 px-0 pt-1 pb-3">
      <SidebarMenuSubItem className="flex">
        <Link
          to="/m/$machineId/p/$projectId/new"
          params={{ machineId, projectId }}
          className={cn(
            ROW_LINK_CLASS,
            'mb-1 h-10 items-center gap-2 border border-sidebar-border px-2 data-[status=active]:font-normal md:h-8',
          )}
          onClick={onNavigate}
        >
          <PlusIcon className="size-4 shrink-0" />
          <span className="truncate">New session</span>
        </Link>
      </SidebarMenuSubItem>

      {sessions.isPending ? (
        <li role="status" aria-label="Loading sessions">
          <SidebarMenuSkeleton />
          <SidebarMenuSkeleton />
          <SidebarMenuSkeleton />
        </li>
      ) : sessions.isError && !sessions.data ? (
        <li className="flex flex-col items-start gap-2 p-2">
          <p role="alert" className="break-words text-destructive text-sm">
            {errorMessage(sessions.error)}
          </p>
          <Button variant="outline" className="h-10 md:h-8" onClick={() => sessions.refetch()}>
            Retry
          </Button>
        </li>
      ) : (
        <>
          {visible.length === 0 ? (
            <li className="p-2 text-muted-foreground text-xs">
              {all.length === 0 ? 'No sessions yet' : 'Every session here is archived'}
            </li>
          ) : null}
          {visible.map((session) => (
            <SidebarMenuSubItem key={session.sessionId} className="flex min-w-0 items-center">
              <Link
                to="/m/$machineId/p/$projectId/s/$sessionId"
                params={{ machineId, projectId, sessionId: session.sessionId }}
                className={cn(ROW_LINK_CLASS, ROW_ACTIONS_ROOM_CLASS, 'flex-col justify-center py-1.5 pl-2')}
                onClick={onNavigate}
              >
                <span className={cn('truncate', session.archived && 'text-muted-foreground')}>
                  {sessionTitle(session)}
                </span>
                <span className="flex min-w-0 items-center font-normal text-muted-foreground text-xs">
                  <SessionState state={session.state} />
                  <span className="truncate">
                    {session.state === 'running' || session.state === 'requires_action' ? '\u00a0· ' : ''}
                    {session.kind === 'web' ? 'Web' : 'Local'}
                    {session.archived ? ' · Archived' : ''}
                    {` · ${formatWhen(session.lastModified)}`}
                  </span>
                </span>
              </Link>
              <SessionActions
                triggerClassName={ROW_ACTIONS_CLASS}
                machineId={machineId}
                projectId={projectId}
                session={session}
                onDeleted={() => {
                  if (session.sessionId === activeSessionId) {
                    navigate({ to: '/m/$machineId', params: { machineId } });
                  }
                }}
                onForked={(sessionId) => {
                  onNavigate();
                  navigate({
                    to: '/m/$machineId/p/$projectId/s/$sessionId',
                    params: { machineId, projectId, sessionId },
                  });
                }}
              />
            </SidebarMenuSubItem>
          ))}
          {archivedCount > 0 ? (
            <li>
              <button
                type="button"
                className="flex min-h-10 w-full items-center rounded-md px-2 text-left text-muted-foreground text-xs outline-none ring-sidebar-ring hover:text-foreground focus-visible:ring-2 md:min-h-8"
                onClick={onToggleArchived}
              >
                {showArchived ? 'Hide archived' : `Show archived (${archivedCount})`}
              </button>
            </li>
          ) : null}
        </>
      )}
    </SidebarMenuSub>
  );
}

function SessionState({ state }: { state: SessionSummary['state'] }) {
  if (state === 'running') {
    return (
      <span className="flex shrink-0 items-center gap-1.5 text-foreground">
        <span className="size-1.5 animate-pulse rounded-full bg-foreground/60" />
        Running
      </span>
    );
  }
  if (state === 'requires_action') {
    return (
      <span className="flex shrink-0 items-center gap-1.5 font-medium text-foreground">
        <span className="size-1.5 rounded-full bg-primary" />
        Needs input
      </span>
    );
  }
  return null;
}

// Ringed in the row's background so it cuts into the folder's corner instead of blurring into its stroke.
const FOLDER_DOT_CLASS =
  'absolute -top-0.5 -right-0.5 size-2 rounded-full ring-2 ring-sidebar group-hover/menu-button:ring-sidebar-accent';

function FolderActivityDot({ activity }: { activity: Project['activity'] }) {
  if (activity === 'requires_action') {
    return (
      <span className={cn(FOLDER_DOT_CLASS, 'flex')}>
        <span className="absolute inset-0 animate-ping rounded-full bg-primary opacity-75" />
        <span className="relative size-2 rounded-full bg-primary" />
      </span>
    );
  }
  if (activity === 'running') {
    return <span className={cn(FOLDER_DOT_CLASS, 'animate-pulse bg-foreground/60')} />;
  }
  return null;
}

function sessionTitle(session: SessionSummary): string {
  const title = (session.customTitle ?? session.summary).trim();
  return title === '' ? 'Untitled session' : title;
}

function formatWhen(ms: number): string {
  const date = new Date(ms);
  const sameDay = date.toDateString() === new Date().toDateString();
  return sameDay
    ? date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
