import { vi } from "vitest";

// Mock firebase-admin before any imports that use it
vi.mock("firebase-admin", () => {
  const mockFieldValue = {
    serverTimestamp: vi.fn(() => "SERVER_TIMESTAMP"),
    arrayUnion: vi.fn((...args: unknown[]) => ({ _arrayUnion: args })),
    increment: vi.fn((n: number) => ({ _increment: n })),
    vector: vi.fn((v: number[]) => ({ _vector: v })),
    delete: vi.fn(() => "FIELD_DELETE"),
  };

  const mockTimestamp = {
    now: vi.fn(() => ({ toMillis: () => Date.now() })),
    fromDate: vi.fn((d: Date) => ({ toMillis: () => d.getTime(), toDate: () => d })),
  };

  const mockDocRef = {
    update: vi.fn().mockResolvedValue(undefined),
    set: vi.fn().mockResolvedValue(undefined),
    get: vi.fn().mockResolvedValue({ exists: false, data: () => undefined }),
  };

  const mockQuerySnapshot = {
    empty: true,
    docs: [],
  };

  const mockCollectionRef = {
    doc: vi.fn(() => mockDocRef),
    add: vi.fn().mockResolvedValue({ id: "new-doc-id" }),
    where: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(),
    startAfter: vi.fn().mockReturnThis(),
    get: vi.fn().mockResolvedValue(mockQuerySnapshot),
  };

  const mockFirestore = {
    collection: vi.fn(() => mockCollectionRef),
    collectionGroup: vi.fn(() => mockCollectionRef),
    doc: vi.fn(() => mockDocRef),
    runTransaction: vi.fn(async (fn: (tx: unknown) => Promise<void>) => {
      const mockTx = {
        get: vi.fn().mockResolvedValue({ data: () => undefined }),
        set: vi.fn(),
        update: vi.fn(),
      };
      return fn(mockTx);
    }),
    batch: vi.fn(() => ({
      set: vi.fn(),
      delete: vi.fn(),
      commit: vi.fn().mockResolvedValue(undefined),
    })),
  };

  const firestore = Object.assign(vi.fn(() => mockFirestore), {
    FieldValue: mockFieldValue,
    Timestamp: mockTimestamp,
  });

  return {
    default: {
      initializeApp: vi.fn(),
      apps: [],
      firestore,
    },
    initializeApp: vi.fn(),
    apps: [],
    firestore,
  };
});

// Mock firebase-admin/messaging
vi.mock("firebase-admin/messaging", () => ({
  getMessaging: vi.fn(() => ({
    send: vi.fn().mockResolvedValue("mock-message-id"),
  })),
}));

// Mock firebase-functions/logger
vi.mock("firebase-functions/logger", () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

// Mock sentry
vi.mock("../sentry", () => ({
  Sentry: {
    init: vi.fn(),
    captureException: vi.fn(),
    addBreadcrumb: vi.fn(),
  },
  addSentryBreadcrumb: vi.fn(),
  captureExceptionWithContext: vi.fn(),
}));

// Mock firebase-functions/v2/https
vi.mock("firebase-functions/v2/https", () => ({
  onCall: vi.fn((_opts: unknown, handler: unknown) => handler),
  onRequest: vi.fn((_opts: unknown, handler: unknown) => handler),
  HttpsError: class HttpsError extends Error {
    constructor(public code: string, message: string) {
      super(message);
    }
  },
}));

vi.mock("firebase-functions/params", () => ({
  defineSecret: vi.fn((name: string) => ({ value: () => process.env[name] ?? "" })),
}));

// Mock firebase-functions/v2/scheduler
vi.mock("firebase-functions/v2/scheduler", () => ({
  onSchedule: vi.fn((_opts: unknown, handler: unknown) => handler),
}));

// Mock firebase-functions/v2/firestore
vi.mock("firebase-functions/v2/firestore", () => ({
  onDocumentCreated: vi.fn((_opts: unknown, handler: unknown) => handler),
  onDocumentUpdated: vi.fn((_opts: unknown, handler: unknown) => handler),
}));

// Mock @google/generative-ai
vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: vi.fn().mockImplementation(() => ({
    getGenerativeModel: vi.fn().mockReturnValue({
      generateContent: vi.fn().mockResolvedValue({
        response: {
          text: () => JSON.stringify({ suggestions: ["Name 1", "Name 2", "Name 3", "Name 4", "Name 5"] }),
        },
      }),
    }),
  })),
}));

// Mock @anthropic-ai/sdk
vi.mock("@anthropic-ai/sdk", () => {
  const mockCreate = vi.fn().mockResolvedValue({
    content: [
      {
        type: "text",
        text: JSON.stringify({
          parts: [],
          mood: { primary: "calm", secondary: [], score: 7 },
          themes: [],
          summary: "Mock analysis summary.",
          relationships: [],
        }),
      },
    ],
  });

  // Use a regular function (not arrow) so `new Anthropic({...})` in production code works.
  // Arrow functions cannot be used as constructors; Vitest calls the implementation with `new`.
  const MockAnthropic = vi.fn().mockImplementation(function () {
    return { messages: { create: mockCreate } };
  });

  return { default: MockAnthropic };
});
