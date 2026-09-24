import { vi } from "vitest";

// firebase-admin: the revoke function initializes the default app and calls
// auth().verifyIdToken and auth().getUser. Tests set what those resolve to.
vi.mock("firebase-admin", () => {
  const auth = {
    verifyIdToken: vi.fn(),
    getUser: vi.fn(),
  };
  const admin = {
    apps: [],
    initializeApp: vi.fn(),
    auth: vi.fn(() => auth),
  };
  return { ...admin, default: admin };
});

// Mock firebase-functions/logger
vi.mock("firebase-functions/logger", () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

// Mock firebase-functions/v2/https: onRequest hands back the handler itself, so a
// test calls the exported function directly. The deploy contract test unmocks it
// to read the endpoint the real SDK builds.
vi.mock("firebase-functions/v2/https", () => ({
  onRequest: vi.fn((_opts: unknown, handler: unknown) => handler),
}));

vi.mock("firebase-functions/params", () => ({
  defineSecret: vi.fn((name: string) => ({ value: () => process.env[name] ?? "" })),
}));
