/** Streams ping every 15s while idle; two missed pings mean the connection died without the browser noticing. */
export const STREAM_STALE_MS = 35_000;
export const STREAM_CHECK_MS = 5_000;

/** Calls `wake` when the page's connections may have died unnoticed: the tab is shown again, the network is back, or the page is restored from the back/forward cache. */
export function onStreamWake(wake: () => void): () => void {
  const onVisible = () => {
    if (document.visibilityState === 'visible') wake();
  };
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('online', wake);
  window.addEventListener('pageshow', wake);
  return () => {
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('online', wake);
    window.removeEventListener('pageshow', wake);
  };
}
