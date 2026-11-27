// Replaced at release build time via `bun build --define`; 'dev' when run from source.
declare const ARCREMOTE_VERSION: string | undefined;
export const arcremoteVersion: string = typeof ARCREMOTE_VERSION === 'string' ? ARCREMOTE_VERSION : 'dev';
/** True in a release binary; false when run from source. */
export const arcremoteIsRelease: boolean = typeof ARCREMOTE_VERSION === 'string';
export const arcremoteTarget: string = `${process.platform}-${process.arch}`;
