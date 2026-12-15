import { z } from "zod";
import { ModuHttpError, ModuProviderError } from "../core/errors.ts";
import type { EeumProvider } from "./eeum.ts";

export type TtsVoiceSpec = {
  readonly uuid: string;
  readonly label: string;
  readonly description: string;
};

export const TTS_VOICES: Readonly<Record<string, TtsVoiceSpec>> = {
  mina: {
    uuid: "cbd32a31-229b-5274-b4db-ada01389cf9b",
    label: "미나 (중립)",
    description: "여성, 청년, 부드러운",
  },
  marceline: {
    uuid: "4e1a0253-2c79-5d61-92fd-c7195fd7e5aa",
    label: "마르셀린 (중립)",
    description: "여성, 청년, 차분한",
  },
  leila: {
    uuid: "8c02e41a-0e48-5187-801d-3a9dcd9f13c7",
    label: "레일라 (중립)",
    description: "여성, 중년, 차분한",
  },
  lucas: {
    uuid: "d0ce44e4-2940-5e53-943b-3c65e992ea88",
    label: "루카스 (중립)",
    description: "남성, 청년, 부드러운",
  },
  mathias: {
    uuid: "bf8ec214-eab6-5e38-823b-44bcec74faf4",
    label: "마티아스 (중립)",
    description: "남성, 중년, 부드러운",
  },
} as const;

const VOICE_ALIASES: Readonly<Record<string, string>> = {
  alloy: "mina",
  nova: "marceline",
  shimmer: "leila",
  echo: "lucas",
  onyx: "mathias",
} as const;

const TicketSchema = z.object({ ticket: z.string().min(1) });
const TtsResponseSchema = z.object({
  data: z.object({ audio: z.string().min(1) }),
});
const TrendsResponseSchema = z.object({
  updatedAt: z.string().optional(),
  data: z
    .array(
      z.object({
        displayRank: z.number().optional(),
        expandedKeyword: z.string().optional(),
        keyword: z.string().optional(),
        status: z.string().optional(),
      }),
    )
    .optional(),
});

export type TrendKeyword = {
  readonly rank: number;
  readonly keyword: string;
  readonly status: string;
};

export type TrendsResult = {
  readonly updatedAt: string;
  readonly keywords: readonly TrendKeyword[];
};

const encoder = new TextEncoder();

function utf8Len(text: string): number {
  return encoder.encode(text).byteLength;
}

export function resolveVoiceUuid(voice = "mina"): string {
  const lowered = voice.trim().toLowerCase() || "mina";
  const mapped = VOICE_ALIASES[lowered] ?? lowered;
  const spec = TTS_VOICES[mapped];
  if (spec) {
    return spec.uuid;
  }
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(mapped)) {
    return mapped;
  }
  return TTS_VOICES["mina"]?.uuid ?? "cbd32a31-229b-5274-b4db-ada01389cf9b";
}

export function splitUtf8Sentences(text: string, maxBytes = 1150): readonly string[] {
  const cleaned = text.trim();
  if (!cleaned) {
    return [];
  }
  if (utf8Len(cleaned) <= maxBytes) {
    return [cleaned];
  }
  const chunks: string[] = [];
  let current = "";
  for (const sentence of cleaned.split(/(?<=[.!?。\n])\s+/)) {
    if (utf8Len(sentence) <= maxBytes) {
      const candidate = current ? `${current} ${sentence}` : sentence;
      if (utf8Len(candidate) <= maxBytes) {
        current = candidate;
      } else {
        if (current) {
          chunks.push(current);
        }
        current = sentence;
      }
      continue;
    }
    if (current) {
      chunks.push(current);
      current = "";
    }
    let part = "";
    for (const ch of sentence) {
      if (utf8Len(part + ch) > maxBytes) {
        if (part) {
          chunks.push(part);
        }
        part = ch;
      } else {
        part += ch;
      }
    }
    current = part;
  }
  if (current) {
    chunks.push(current);
  }
  return chunks;
}

export async function synthesizeEeumSpeech(options: {
  readonly provider: EeumProvider;
  readonly text: string;
  readonly voice?: string | undefined;
  readonly speed?: number | undefined;
}): Promise<Uint8Array> {
  await options.provider.ensureSession();
  const voiceUuid = resolveVoiceUuid(options.voice);
  const speed = options.speed ?? 1.0;
  const segments = splitUtf8Sentences(options.text);
  const buffers: Uint8Array[] = [];

  for (const chunk of segments) {
    try {
      const ticketRes = await options.provider.http.requestJson(
        {
          url: `${options.provider.baseUrl}/ai/moai/tts/ticket`,
          method: "POST",
          headers: options.provider.headers("application/json", true),
          json: {},
        },
        TicketSchema,
      );
      const ttsRes = await options.provider.http.requestJson(
        {
          url: `${options.provider.gatewayUrl}/media/voice-tts/v1/tts`,
          method: "POST",
          headers: {
            Origin: options.provider.baseUrl,
            Referer: `${options.provider.baseUrl}/`,
            "Content-Type": "application/json",
            Authorization: `Bearer ${ticketRes.ticket}`,
          },
          json: {
            text: chunk,
            voice: voiceUuid,
            language: "korean",
            properties: { speed, pitch: 1 },
            media_type: "mp3",
          },
        },
        TtsResponseSchema,
      );
      buffers.push(Uint8Array.from(Buffer.from(ttsRes.data.audio, "base64")));
    } catch (err) {
      if (err instanceof ModuHttpError) {
        throw new ModuProviderError({
          provider: "eeum",
          status: err.status,
          message: `TTS 합성 요청 실패 (HTTP ${err.status}): ${err.bodyText.slice(0, 120)}`,
          cause: err,
        });
      }
      throw new ModuProviderError({
        provider: "eeum",
        message: `TTS 합성 오류: ${err instanceof Error ? err.message : String(err)}`,
        cause: err,
      });
    }
  }

  return Buffer.concat(buffers);
}

export async function fetchDaumTrends(provider: EeumProvider): Promise<TrendsResult> {
  await provider.ensureSession();
  try {
    const ticketRes = await provider.http.requestJson(
      {
        url: `${provider.baseUrl}/ai/moai/trend/ticket`,
        method: "POST",
        headers: provider.headers("application/json", true),
        json: {},
      },
      TicketSchema,
    );
    const data = await provider.http.requestJson(
      {
        url: `${provider.gatewayUrl}/realtime-trend/web-v1/keywords`,
        headers: {
          Origin: provider.baseUrl,
          Referer: `${provider.baseUrl}/`,
          Authorization: `Bearer ${ticketRes.ticket}`,
        },
      },
      TrendsResponseSchema,
    );
    const keywords: TrendKeyword[] = [];
    for (const [idx, item] of (data.data ?? []).entries()) {
      const kw = (item.expandedKeyword ?? item.keyword ?? "").trim();
      if (!kw) {
        continue;
      }
      keywords.push({
        rank: item.displayRank ?? idx + 1,
        keyword: kw,
        status: item.status ?? "",
      });
    }
    return { updatedAt: data.updatedAt ?? "", keywords };
  } catch (err) {
    if (err instanceof ModuHttpError) {
      throw new ModuProviderError({
        provider: "eeum",
        status: err.status,
        message: `실시간 트렌드 요청 실패 (HTTP ${err.status})`,
        cause: err,
      });
    }
    throw new ModuProviderError({
      provider: "eeum",
      message: `실시간 트렌드 오류: ${err instanceof Error ? err.message : String(err)}`,
      cause: err,
    });
  }
}
