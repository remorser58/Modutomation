import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { ModuValidationError } from "../core/errors.ts";
import {
  HARNESS_TARGETS,
  RESEARCH_MODES,
  type HarnessTarget,
  type ResearchMode,
} from "../core/types.ts";

export function parseCliArgs<const Options extends ParseArgsOptionsConfig>({
  args,
  options,
  positionals = 0,
}: {
  args: readonly string[];
  options: Options;
  positionals?: number | "many";
}) {
  let parsed;
  try {
    parsed = parseArgs({ args, options, allowPositionals: true, tokens: true });
  } catch (err) {
    if (err instanceof TypeError) {
      throw new ModuValidationError(err.message, { cause: err });
    }
    throw err;
  }
  for (const token of parsed.tokens) {
    if (token.kind === "option" && token.value !== undefined && !token.value.trim()) {
      throw new ModuValidationError(`--${token.name} 값을 입력해 주세요.`, {
        field: token.name,
      });
    }
  }
  if (positionals !== "many" && parsed.positionals.length > positionals) {
    throw new ModuValidationError(`예상하지 않은 인자입니다: ${parsed.positionals[positionals]}`);
  }
  return parsed;
}

export function parseResearchMode(raw?: string): ResearchMode | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const mode = RESEARCH_MODES.find((m) => m === raw.trim().toLowerCase());
  if (!mode) {
    throw new ModuValidationError(`지원하지 않는 리서치 모드입니다: ${raw}`, { field: "mode" });
  }
  return mode;
}

export function parseHarnessTargets(raw?: string): readonly HarnessTarget[] | undefined {
  if (raw === undefined || raw.trim() === "auto") {
    return undefined;
  }
  if (raw.trim() === "off") {
    return [];
  }
  return raw.split(",").map((part) => {
    const target = HARNESS_TARGETS.find((t) => t === part.trim());
    if (!target) {
      throw new ModuValidationError(`지원하지 않는 하네스 대상입니다: ${part}`, {
        field: "harness",
      });
    }
    return target;
  });
}
