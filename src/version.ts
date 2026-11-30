declare const __APP_COMMIT__: string;
declare const __BUILD_TIME__: string;

/** The commit this build came from, and when it was built (set in vite.config.ts). */
export const APP_COMMIT = typeof __APP_COMMIT__ === 'string' ? __APP_COMMIT__ : 'dev';
export const BUILD_TIME = typeof __BUILD_TIME__ === 'string' ? __BUILD_TIME__ : '';

/** "Version 9cad8ae · built 30 Nov 2026, 12:27 UTC". */
export function versionText(): string {
  if (!BUILD_TIME) return `Version ${APP_COMMIT}`;
  const d = new Date(BUILD_TIME);
  const date = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' });
  return `Version ${APP_COMMIT} · built ${date}, ${time} UTC`;
}
