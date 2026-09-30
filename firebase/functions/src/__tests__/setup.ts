import { vi } from "vitest";

// Firebase Admin modular SDK: functions initialize one app and call auth and
// Firestore; tests set the auth results and inspect the Firestore calls.
const firebaseAdminMocks = vi.hoisted(() => {
  const auth = {
    verifyIdToken: vi.fn(),
    getUser: vi.fn(),
  };
  const firestore = {
    doc: vi.fn((path: string) => ({ path })),
    recursiveDelete: vi.fn(),
  };
  return {
    app: {
      getApps: vi.fn(() => []),
      initializeApp: vi.fn(),
    },
    auth,
    firestore,
  };
});

vi.mock("firebase-admin/app", () => firebaseAdminMocks.app);
vi.mock("firebase-admin/auth", () => ({
  getAuth: vi.fn(() => firebaseAdminMocks.auth),
}));
vi.mock("firebase-admin/firestore", () => ({
  getFirestore: vi.fn(() => firebaseAdminMocks.firestore),
}));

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

// Mock firebase-functions/v2/identity the same way: tests call the helper
// directly, and the deploy contract test unmocks it to inspect the real trigger.
vi.mock("firebase-functions/v2/identity", () => ({
  onUserDeleted: vi.fn((optsOrHandler: unknown, maybeHandler?: unknown) => maybeHandler ?? optsOrHandler),
}));

vi.mock("firebase-functions/params", () => ({
  defineSecret: vi.fn((name: string) => ({ value: () => process.env[name] ?? "" })),
}));
