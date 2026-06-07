export interface InsightFixture {
  isRead: boolean;
  title: string;
  priority: number;
}

export function buildInsightFixture(overrides: Partial<InsightFixture> = {}): Record<string, unknown> {
  return {
    isRead: false,
    title: "Weekly pattern",
    priority: 10,
    ...overrides,
  };
}

export function buildPartialInsightFixture(): Record<string, unknown> {
  return { isRead: false };
}

export function buildMalformedInsightFixture(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    isRead: "true",
    title: "",
    priority: "high",
    ...overrides,
  };
}
