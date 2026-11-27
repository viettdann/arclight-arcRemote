import { createFileRoute, redirect } from '@tanstack/react-router';
import { LAST_MACHINE_KEY } from '@/api';

function lastMachine(): string | null {
  try {
    return localStorage.getItem(LAST_MACHINE_KEY);
  } catch {
    return null;
  }
}

export const Route = createFileRoute('/')({
  beforeLoad: () => {
    const machineId = lastMachine();
    if (machineId) throw redirect({ to: '/m/$machineId', params: { machineId }, replace: true });
    throw redirect({ to: '/settings', replace: true });
  },
});
