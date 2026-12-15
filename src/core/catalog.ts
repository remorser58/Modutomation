import type { ProviderId, ResearchMode } from "./types.ts";

export type ModelCatalogEntry = {
  readonly id: string;
  readonly aliases: readonly string[];
  readonly routeKind: "auto" | "race" | "provider";
  readonly provider: ProviderId | "auto" | "race";
  readonly mode: ResearchMode | "tts";
  readonly order?: readonly ProviderId[] | undefined;
  readonly ownedBy: string;
  readonly name: string;
  readonly description: string;
  readonly capabilities: readonly string[];
  readonly contextLength: number;
};

export const MODEL_CATALOG: readonly ModelCatalogEntry[] = [
  {
    id: "modu/auto",
    aliases: ["mor/auto", "modu-auto", "auto", "openrouter/auto"],
    routeKind: "auto",
    provider: "auto",
    mode: "auto",
    ownedBy: "modutomation",
    name: "Modutomation Auto (Fallback Router)",
    description:
      "Automatic fallback across SKT A.ll, Daum EumCube, and Kakao TalkTalk with circuit breaker.",
    capabilities: ["chat", "search", "fallback"],
    contextLength: 32_768,
  },
  {
    id: "modu/auto:fast",
    aliases: ["mor/auto:fast", "modu/fast", "modu-fast"],
    routeKind: "auto",
    provider: "auto",
    mode: "speed",
    order: ["adot", "eeum", "talktalk"],
    ownedBy: "modutomation",
    name: "Modutomation Auto Fast",
    description: "Low-latency automatic fallback router preferring rapid responses.",
    capabilities: ["chat", "fast", "fallback"],
    contextLength: 32_768,
  },
  {
    id: "modu/auto:deep",
    aliases: ["mor/auto:deep", "modu/deep", "modu-deep", "modu-quality"],
    routeKind: "auto",
    provider: "auto",
    mode: "quality",
    order: ["eeum", "adot", "talktalk"],
    ownedBy: "modutomation",
    name: "Modutomation Auto Deep",
    description:
      "Deep research router prioritizing Daum EumCube quality mode with automatic fallback.",
    capabilities: ["chat", "search", "reasoning", "fallback"],
    contextLength: 32_768,
  },
  {
    id: "modu/auto:race",
    aliases: ["mor/auto:race", "modu/race", "modu-race"],
    routeKind: "race",
    provider: "race",
    mode: "speed",
    ownedBy: "modutomation",
    name: "Modutomation Parallel Race",
    description: "Queries healthy providers in parallel and streams the fastest non-empty result.",
    capabilities: ["chat", "fast", "race"],
    contextLength: 32_768,
  },
  {
    id: "skt/adot-all",
    aliases: ["adot-all", "adot", "skt/adot", "a.ll", "modu/adot"],
    routeKind: "provider",
    provider: "adot",
    mode: "auto",
    ownedBy: "skt-adot",
    name: "SKT A.ll (Adot All)",
    description: "SKT A.ll Korean conversational AI agent with anonymous session support.",
    capabilities: ["chat", "search", "notes"],
    contextLength: 32_768,
  },
  {
    id: "daum/eeumcube",
    aliases: ["eeumcube", "eeum", "daum/eeum", "modu/eeum"],
    routeKind: "provider",
    provider: "eeum",
    mode: "auto",
    ownedBy: "daum-eeumcube",
    name: "KT/Daum EumCube (Auto)",
    description: "Daum EumCube adaptive research mode with real-time search and NC Varco TTS.",
    capabilities: ["chat", "search", "tts", "trends"],
    contextLength: 32_768,
  },
  {
    id: "daum/eeumcube:speed",
    aliases: ["eeumcube-speed", "eeum:speed"],
    routeKind: "provider",
    provider: "eeum",
    mode: "speed",
    ownedBy: "daum-eeumcube",
    name: "KT/Daum EumCube (Speed)",
    description: "Fast shallow search mode on Daum EumCube.",
    capabilities: ["chat", "search", "fast"],
    contextLength: 32_768,
  },
  {
    id: "daum/eeumcube:balanced",
    aliases: ["eeumcube-balanced", "eeum:balanced"],
    routeKind: "provider",
    provider: "eeum",
    mode: "balanced",
    ownedBy: "daum-eeumcube",
    name: "KT/Daum EumCube (Balanced)",
    description: "Balanced search depth and latency on Daum EumCube.",
    capabilities: ["chat", "search"],
    contextLength: 32_768,
  },
  {
    id: "daum/eeumcube:quality",
    aliases: ["eeumcube-quality", "eeum:quality", "eeumcube-deep"],
    routeKind: "provider",
    provider: "eeum",
    mode: "quality",
    ownedBy: "daum-eeumcube",
    name: "KT/Daum EumCube (Quality)",
    description: "Deep multi-source cross-checked research mode on Daum EumCube.",
    capabilities: ["chat", "search", "reasoning"],
    contextLength: 32_768,
  },
  {
    id: "kakao/talktalk",
    aliases: ["talktalk", "toktok", "kakao/toktok", "kakao", "kakao/ai4all", "modu/talktalk"],
    routeKind: "provider",
    provider: "talktalk",
    mode: "auto",
    ownedBy: "kakao-ai4all",
    name: "Kakao TalkTalk Doctor (ai4all)",
    description: "Kakao cookie-authenticated AI assistant with schedules and memories.",
    capabilities: ["chat", "memory", "schedules"],
    contextLength: 32_768,
  },
  {
    id: "nc/varco-tts",
    aliases: ["tts-1", "tts-1-hd", "varco-tts"],
    routeKind: "provider",
    provider: "eeum",
    mode: "tts",
    ownedBy: "nc-varco-eeumcube",
    name: "NC Varco Korean TTS",
    description: "Free Korean 5-voice speech synthesis via Daum EumCube gateway.",
    capabilities: ["tts"],
    contextLength: 0,
  },
] as const;

export type ModelResolution =
  | {
      readonly kind: "auto";
      readonly mode: ResearchMode;
      readonly orderOverride: readonly ProviderId[] | undefined;
      readonly canonicalId: string;
    }
  | {
      readonly kind: "race";
      readonly mode: ResearchMode;
      readonly orderOverride: readonly ProviderId[] | undefined;
      readonly canonicalId: string;
    }
  | {
      readonly kind: "provider";
      readonly provider: ProviderId;
      readonly mode: ResearchMode;
      readonly orderOverride: readonly ProviderId[] | undefined;
      readonly canonicalId: string;
    };

const MODEL_LOOKUP = new Map<string, ModelCatalogEntry>();
for (const entry of MODEL_CATALOG) {
  MODEL_LOOKUP.set(entry.id.toLowerCase(), entry);
  for (const alias of entry.aliases) {
    MODEL_LOOKUP.set(alias.toLowerCase(), entry);
  }
}

function normalizeResearchMode(mode: ResearchMode | "tts"): ResearchMode {
  return mode === "tts" ? "auto" : mode;
}

function buildResolution(
  entry: ModelCatalogEntry,
  mode: ResearchMode,
  canonicalId: string,
  forceRace: boolean,
  orderOverride: readonly ProviderId[] | undefined,
): ModelResolution {
  if (forceRace || entry.provider === "race") {
    return { kind: "race", mode, orderOverride, canonicalId };
  }
  if (entry.provider === "auto") {
    return { kind: "auto", mode, orderOverride, canonicalId };
  }
  return {
    kind: "provider",
    provider: entry.provider,
    mode,
    orderOverride,
    canonicalId,
  };
}

export function findCatalogEntry(modelIdOrAlias: string): ModelCatalogEntry | undefined {
  return MODEL_LOOKUP.get(modelIdOrAlias.trim().toLowerCase());
}

export function resolveModelSpec(model?: string): ModelResolution {
  const key = (model ?? "modu/auto").trim().toLowerCase();
  const direct = MODEL_LOOKUP.get(key);
  if (direct) {
    return buildResolution(
      direct,
      normalizeResearchMode(direct.mode),
      direct.id,
      false,
      direct.order,
    );
  }

  const colonIdx = key.lastIndexOf(":");
  if (colonIdx > 0) {
    const baseKey = key.slice(0, colonIdx);
    const suffix = key.slice(colonIdx + 1);
    const base = MODEL_LOOKUP.get(baseKey);
    if (base) {
      let mode = normalizeResearchMode(base.mode);
      let order = base.order;
      let forceRace = false;

      if (suffix === "fast" || suffix === "speed") {
        mode = "speed";
      } else if (suffix === "balanced") {
        mode = "balanced";
      } else if (suffix === "quality" || suffix === "deep" || suffix === "reasoning") {
        mode = "quality";
        if (base.provider === "auto") {
          order = ["eeum", "adot", "talktalk"];
        }
      } else if (suffix === "race") {
        mode = "speed";
        forceRace = true;
      }

      return buildResolution(base, mode, `${base.id}:${suffix}`, forceRace, order);
    }
  }

  return {
    kind: "auto",
    mode: "auto",
    orderOverride: undefined,
    canonicalId: "modu/auto",
  };
}
