import type {
  CreateTopicInput,
  PublicSettings,
  TestLLMInput,
  TestLLMResult,
  TopicSummary,
  UpdateSettingsInput,
  WorkspaceOverview,
} from "../../shared/contracts.js";

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...init?.headers,
    },
  });

  const payload = (await response.json().catch(() => ({}))) as {
    error?: { message?: string };
  };

  if (!response.ok) {
    throw new Error(payload.error?.message || `Request failed (${response.status})`);
  }

  return payload as T;
}

export function getOverview(): Promise<WorkspaceOverview> {
  return requestJson<WorkspaceOverview>("/api/overview");
}

export function listTopics(): Promise<{ topics: TopicSummary[] }> {
  return requestJson<{ topics: TopicSummary[] }>("/api/topics");
}

export function createTopic(input: CreateTopicInput): Promise<{ topic: TopicSummary }> {
  return requestJson<{ topic: TopicSummary }>("/api/topics", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function getSettings(): Promise<PublicSettings> {
  return requestJson<PublicSettings>("/api/settings");
}

export function updateSettings(input: UpdateSettingsInput): Promise<PublicSettings> {
  return requestJson<PublicSettings>("/api/settings", {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export function testLLMConnection(input: TestLLMInput): Promise<TestLLMResult> {
  return requestJson<TestLLMResult>("/api/settings/test-llm", {
    method: "POST",
    body: JSON.stringify(input),
  });
}
