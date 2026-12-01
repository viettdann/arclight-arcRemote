import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRootRoute, Link, Outlet } from '@tanstack/react-router';
import { ApiError } from '@/api';
import { buttonVariants } from '@/components/ui/button';
import { Toaster } from '@/components/ui/toast';
import { TooltipProvider } from '@/components/ui/tooltip';
import { useMachineListEvents } from '@/hooks/use-change-stream';
import { cn } from '@/lib/utils';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // A 4xx is an answer (not a repository, machine not found), so only transport and 5xx failures get one retry.
      retry: (failureCount, error) => {
        if (error instanceof ApiError && error.status >= 400 && error.status < 500) return false;
        return failureCount < 1;
      },
    },
  },
});

export const Route = createRootRoute({
  component: RootLayout,
  notFoundComponent: NotFound,
});

function RootLayout() {
  return (
    <QueryClientProvider client={queryClient}>
      <MachineListEvents />
      <TooltipProvider>
        <Toaster>
          <Outlet />
        </Toaster>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

function MachineListEvents() {
  useMachineListEvents();
  return null;
}

function NotFound() {
  return (
    <div className="flex min-h-svh flex-col items-center justify-center gap-3 p-6 text-center">
      <h1 className="font-medium text-base">Page not found</h1>
      <p className="text-muted-foreground text-sm">This address does not match any page in arcRemote.</p>
      <Link to="/" className={cn(buttonVariants({ variant: 'outline' }), 'h-10')}>
        Go to start
      </Link>
    </div>
  );
}
