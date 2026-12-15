import { z } from "zod";
import { ADOT_DEFAULT_AGENT, type AdotProvider } from "./adot.ts";
import { mapProviderError } from "./error-map.ts";

const GenericJsonSchema = z.unknown();

export async function fetchAdotNotes(provider: AdotProvider, query?: string): Promise<unknown> {
  await provider.ensureSession();
  const path = query?.trim()
    ? `/api/note-search/search?q=${encodeURIComponent(query.trim())}`
    : "/api/note/v1/notes?limit=20";
  try {
    return await provider.http.requestJson(
      {
        url: `${provider.baseUrl}${path}`,
        headers: {
          Origin: provider.baseUrl,
          Referer: `${provider.baseUrl}/`,
          Accept: "application/json",
        },
      },
      GenericJsonSchema,
    );
  } catch (err) {
    throw mapProviderError({ provider: "adot", label: "에이닷올 노트", err });
  }
}

export async function fetchAdotMemories(provider: AdotProvider): Promise<unknown> {
  await provider.ensureSession();
  const path = `/api/apollo-api/agentic-memory-api/v1/agents/${ADOT_DEFAULT_AGENT}/user/memories`;
  try {
    return await provider.http.requestJson(
      {
        url: `${provider.baseUrl}${path}`,
        headers: {
          Origin: provider.baseUrl,
          Referer: `${provider.baseUrl}/`,
          Accept: "application/json",
        },
      },
      GenericJsonSchema,
    );
  } catch (err) {
    throw mapProviderError({ provider: "adot", label: "에이닷올 메모리", err });
  }
}
