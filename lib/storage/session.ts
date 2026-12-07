// Session management for diff caching
// Sessions persist across tabs and expire after inactivity

import { ulid } from 'ulid';

const SESSION_KEY = 'refdelta:session';
const SESSION_LAST_ACTIVE_KEY = 'refdelta:sessionLastActive';

// How long before a session expires due to inactivity (30 minutes)
const SESSION_TIMEOUT_MS = 30 * 60 * 1000;

// How old a cached diff can be before we recompute (24 hours)
export const DEFAULT_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface Session {
  id: string;
  createdAt: number;
}

// Get or create the current session
export async function getSession(): Promise<Session> {
  const stored = await browser.storage.local.get([SESSION_KEY, SESSION_LAST_ACTIVE_KEY]);
  const session = stored[SESSION_KEY] as Session | undefined;
  const lastActive = stored[SESSION_LAST_ACTIVE_KEY] as number | undefined;

  const now = Date.now();

  // Check if session exists and is still active
  if (session && lastActive && (now - lastActive) < SESSION_TIMEOUT_MS) {
    // Update last active time
    await browser.storage.local.set({ [SESSION_LAST_ACTIVE_KEY]: now });
    return session;
  }

  // Create new session
  const newSession: Session = {
    id: ulid(),
    createdAt: now,
  };

  await browser.storage.local.set({
    [SESSION_KEY]: newSession,
    [SESSION_LAST_ACTIVE_KEY]: now,
  });

  return newSession;
}

// Get session ID (convenience wrapper)
export async function getSessionId(): Promise<string> {
  const session = await getSession();
  return session.id;
}

// Touch session to keep it alive
export async function touchSession(): Promise<void> {
  await browser.storage.local.set({ [SESSION_LAST_ACTIVE_KEY]: Date.now() });
}

// Force create a new session (e.g., user clicks "new session" button)
export async function resetSession(): Promise<Session> {
  const newSession: Session = {
    id: ulid(),
    createdAt: Date.now(),
  };

  await browser.storage.local.set({
    [SESSION_KEY]: newSession,
    [SESSION_LAST_ACTIVE_KEY]: Date.now(),
  });

  return newSession;
}

// Check if a timestamp is recent enough to use cached data
export function isRecent(timestamp: number, maxAgeMs: number = DEFAULT_CACHE_MAX_AGE_MS): boolean {
  return (Date.now() - timestamp) < maxAgeMs;
}
