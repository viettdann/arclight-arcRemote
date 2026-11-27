import type { MachineInfo, Project, SessionSummary } from '@arcremote/shared/api';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { ChevronRightIcon, ChevronsUpDownIcon, FolderOpenIcon, PlusIcon, SettingsIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { errorMessage, listMachines, listProjects, listSessions, qk } from '@/api';
import { FolderPicker } from '@/components/folder-picker';
import { SessionActions } from '@/components/session-actions';
import { Badge } from '@/components/ui/badge';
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

// Session state (running, needs input) changes without any action in this tab, so open projects re-list on a timer.
const SESSIONS_POLL_MS = 10_000;

const ROW_LINK_CLASS =
  'flex min-h-10 min-w-0 flex-1 flex-col justify-center gap-0.5 rounded-md px-2 py-1.5 text-sm outline-none ring-sidebar-ring hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 data-[status=active]:bg-sidebar-accent data-[status=active]:font-medium';

export function OnlineDot({ online }: { online: boolean }) {
  return (
    <span
      role="img"
      aria-label={online ? 'Online' : 'Offline'}
      className={cn('size-2 shrink-0 rounded-full', online ? 'bg-emerald-500' : 'bg-muted-foreground/40')}
    />
  );
}

/** Without a `machineId` (the Settings page) the sidebar is the machine switcher and the Settings link only. */
export function AppSidebar({ machineId }: { machineId?: string }) {
  const { setOpenMobile } = useSidebar();
  const closeMobile = () => setOpenMobile(false);
  const machines = useQuery({ queryKey: qk.machines, queryFn: listMachines });
  const machine = machineId === undefined ? undefined : machines.data?.find((entry) => entry.id === machineId);

  return (
    <Sidebar>
      <SidebarHeader>
        <MachineSwitcher
          machineId={machineId}
          machines={machines.data}
          loading={machines.isPending}
          error={machines.isError && !machines.data ? errorMessage(machines.error) : null}
          onRetry={() => machines.refetch()}
          onNavigate={closeMobile}
        />
      </SidebarHeader>

      <SidebarContent>
        {machineId === undefined ? null : machine?.online ? (
          <ProjectTree machineId={machineId} onNavigate={closeMobile} />
        ) : machine ? (
          <p className="p-4 text-muted-foreground text-sm">
            This machine is offline. Its folders and sessions appear when it reconnects.
          </p>
        ) : machines.data ? (
          <p className="p-4 text-muted-foreground text-sm">This machine is not registered.</p>
        ) : null}
      </SidebarContent>

      <SidebarFooter>
        <SidebarMenu>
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

function MachineSwitcher({
  machineId,
  machines,
  loading,
  error,
  onRetry,
  onNavigate,
}: {
  machineId: string | undefined;
  machines: MachineInfo[] | undefined;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onNavigate: () => void;
}) {
  const navigate = useNavigate();
  const current = machines?.find((entry) => entry.id === machineId);

  if (loading) return <SidebarMenuSkeleton className="h-12" showIcon />;
  if (error !== null) {
    return (
      <div className="flex flex-col items-start gap-2 p-2">
        <p role="alert" className="break-words text-destructive text-sm">
          {error}
        </p>
        <Button variant="outline" className="h-10 md:h-8" onClick={onRetry}>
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
          <DropdownMenuTrigger render={<SidebarMenuButton size="lg" aria-label={switcherLabel} />}>
            {current ? <OnlineDot online={current.online} /> : null}
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate font-medium">{label}</span>
              <span className="truncate text-muted-foreground text-xs">
                {current ? (current.online ? 'Online' : 'Offline') : 'Machine'}
              </span>
            </span>
            <ChevronsUpDownIcon className="ml-auto text-muted-foreground" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="min-w-56">
            {machines === undefined || machines.length === 0 ? (
              <p className="px-1.5 py-2 text-muted-foreground text-sm">No machines yet. Add one in Settings.</p>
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
                navigate({ to: '/settings' });
              }}
            >
              <SettingsIcon />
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
        className="top-2 right-2 w-8 md:top-3.5 md:right-3 md:w-5"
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
          <SidebarMenu className="gap-0.5">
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

  // Arriving in a project by any route (a link, the folder picker, a fork) reveals its sessions.
  useEffect(() => {
    if (active) setOpen(true);
  }, [active]);

  return (
    <Collapsible open={open} onOpenChange={setOpen} render={<SidebarMenuItem />}>
      <CollapsibleTrigger
        render={<SidebarMenuButton className="h-10 md:h-8" title={project.path} />}
        aria-label={`${project.name}, ${open ? 'collapse' : 'expand'}`}
      >
        <ChevronRightIcon className={cn('transition-transform', open && 'rotate-90')} />
        <span className={cn(active && 'font-medium')}>{project.name}</span>
      </CollapsibleTrigger>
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
    refetchInterval: SESSIONS_POLL_MS,
  });

  const all = sessions.data ?? [];
  const archivedCount = all.filter((session) => session.archived).length;
  const visible = all
    .filter((session) => showArchived || !session.archived || session.sessionId === activeSessionId)
    .sort((a, b) => b.lastModified - a.lastModified);

  return (
    <SidebarMenuSub className="mx-2 gap-0.5 px-1.5">
      <SidebarMenuSubItem>
        <Link
          to="/m/$machineId/p/$projectId/new"
          params={{ machineId, projectId }}
          className={cn(ROW_LINK_CLASS, 'flex-row items-center justify-start gap-2')}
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
            <li className="px-2 py-2 text-muted-foreground text-xs">
              {all.length === 0 ? 'No sessions yet' : 'Every session here is archived'}
            </li>
          ) : null}
          {visible.map((session) => (
            <SidebarMenuSubItem key={session.sessionId} className="flex min-w-0 items-center">
              <Link
                to="/m/$machineId/p/$projectId/s/$sessionId"
                params={{ machineId, projectId, sessionId: session.sessionId }}
                className={ROW_LINK_CLASS}
                onClick={onNavigate}
              >
                <span className="truncate">{sessionTitle(session)}</span>
                <span className="flex min-w-0 items-center gap-1">
                  <Badge variant="outline" className="h-4 px-1.5 text-[0.65rem]">
                    {session.kind === 'web' ? 'Web' : 'Local'}
                  </Badge>
                  <StateBadge state={session.state} />
                  {session.archived ? (
                    <Badge variant="secondary" className="h-4 px-1.5 text-[0.65rem]">
                      Archived
                    </Badge>
                  ) : null}
                  <span className="truncate font-normal text-muted-foreground text-xs">
                    {formatWhen(session.lastModified)}
                  </span>
                </span>
              </Link>
              <SessionActions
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

function StateBadge({ state }: { state: SessionSummary['state'] }) {
  if (state === 'running') {
    return (
      <Badge variant="secondary" className="h-4 px-1.5 text-[0.65rem]">
        Running
      </Badge>
    );
  }
  if (state === 'requires_action') {
    return <Badge className="h-4 px-1.5 text-[0.65rem]">Needs input</Badge>;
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
