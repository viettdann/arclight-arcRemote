import type { CommandsResponse } from '@arcremote/shared/api';
import type { SessionState } from '@arcremote/shared/session-reducer';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { listCommands, qk } from '@/api';

/** The `/` commands to offer: the live process's own list, or the folder's probed list before a process has reported one. */
export function useProjectCommands(
  machineId: string,
  projectId: string,
  state: Pick<SessionState, 'commands' | 'terminalCommands'>,
  enabled = true,
): CommandsResponse {
  const reported = useMemo(
    () => state.commands.filter((command) => !state.terminalCommands.includes(command.name)),
    [state.commands, state.terminalCommands],
  );
  // An arcremote without the route answers 404; the menu then waits for the session's own list, as it did before.
  const probed = useQuery({
    queryKey: qk.commands(machineId, projectId),
    queryFn: () => listCommands(machineId, projectId),
    enabled: enabled && state.commands.length === 0,
    retry: false,
    staleTime: 60_000,
  });
  return state.commands.length > 0 ? reported : (probed.data ?? []);
}
