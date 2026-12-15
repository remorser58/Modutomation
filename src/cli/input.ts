import { isUtf8 } from "node:buffer";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { ModuValidationError } from "../core/errors.ts";

const MAX_FILE_BYTES = 512 * 1024;

export function requireRegularFile(path: string): number {
  let stat;
  try {
    stat = statSync(path);
  } catch (cause) {
    throw new ModuValidationError(`파일을 확인할 수 없습니다: ${path}`, { field: "file", cause });
  }
  if (!stat.isFile()) {
    throw new ModuValidationError(`일반 파일만 사용할 수 있습니다: ${path}`, { field: "file" });
  }
  return stat.size;
}

function readText(source: string | 0, readStdin?: () => string): string {
  const field = source === 0 ? "prompt" : "file";
  const label = source === 0 ? "표준 입력" : source;
  let raw: Buffer;
  try {
    raw = readStdin ? Buffer.from(readStdin()) : readFileSync(source);
  } catch (cause) {
    throw new ModuValidationError(`입력을 읽을 수 없습니다: ${label}`, { field, cause });
  }
  if (raw.includes(0) || !isUtf8(raw)) {
    throw new ModuValidationError(`UTF-8 텍스트만 사용할 수 있습니다: ${label}`, { field });
  }
  return raw.toString("utf8");
}

export function readAttachedFileBlock(filePath: string): string {
  const abs = resolve(filePath);
  if (requireRegularFile(abs) > MAX_FILE_BYTES) {
    throw new ModuValidationError(`첨부 파일이 너무 큽니다 (최대 512KB): ${filePath}`, {
      field: "file",
    });
  }
  return `<file path="${Bun.escapeHTML(abs)}">\n${readText(abs)}\n</file>`;
}

export function composePromptInput(options: {
  readonly positionals: readonly string[];
  readonly files?: readonly string[] | undefined;
  readonly readStdin?: (() => string) | undefined;
  readonly isStdinTty?: boolean | undefined;
}): string {
  const isTty = options.isStdinTty ?? process.stdin.isTTY;
  const fileBlocks = (options.files ?? []).map((f) => readAttachedFileBlock(f));

  const wantsStdinDash = options.positionals.some((token) => token === "-");
  const filteredPositionals = options.positionals.filter((token) => token !== "-");
  const positionalText = filteredPositionals.join(" ").trim();

  const stdinText = wantsStdinDash || !isTty ? readText(0, options.readStdin).trim() : "";
  if (wantsStdinDash && !stdinText) {
    throw new ModuValidationError("표준 입력(-)이 비어 있습니다.", { field: "prompt" });
  }

  const parts: string[] = [...fileBlocks];
  if (positionalText && stdinText) {
    parts.push(`<stdin>\n${stdinText}\n</stdin>`);
    parts.push(positionalText);
  } else if (positionalText) {
    parts.push(positionalText);
  } else if (stdinText) {
    parts.push(stdinText);
  }

  const combined = parts.join("\n\n").trim();
  if (!combined) {
    throw new ModuValidationError(
      '질문 프롬프트를 입력해 주세요. 예: modu "오늘 서울 날씨 어때?"',
      { field: "prompt" },
    );
  }
  return combined;
}
