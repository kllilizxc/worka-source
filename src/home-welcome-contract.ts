/** One host-owned welcome request, shared by every desktop and browser. */
export const HOME_WELCOME_REQUEST_ID = 'home-welcome:first';

export interface HomeWelcomeStatus { completed: boolean }

export interface HomeWelcomeResult {
  completed: true;
  desktopId: string;
  sessionId: string;
  /** Queued means durable native admission, not a completed model reply. */
  greeting: 'queued' | 'existing-history';
}
