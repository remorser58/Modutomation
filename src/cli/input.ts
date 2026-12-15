import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { ModuValidationError } from "../core/errors.ts";

const MAX_FILE_BYTES = 512 * 1024;

export function readAttachedFileBlock(filePath: string): string {
  const abs = resolve(filePath);
  if (!existsSync(abs)) {
    throw new ModuValidationError(`첨부 파일을 찾을 수 없습니다: ${filePath}`, { field: "file" });
  }
  const st = statSync(abs);
  if (!st.isFile()) {
    throw new ModuValidationError(`일반 파일만 첨부할 수 있습니다: ${filePath}`, { field: "file" });
  }
  if (st.size > MAX_FILE_BYTES) {
    throw new ModuValidationError(`첨부 파일이 너무 큽니다 (최대 512KB): ${filePath}`, {
      field: "file",
    });
  }
  const raw = readFileSync(abs);
  if (raw.includes(0)) {
    throw new ModuValidationError(`바이너리 파일은 첨부할 수 없습니다: ${filePath}`, {
      field: "file",
    });
  }
  const text = raw.toString("utf8");
  return `<file path="${abs}">\n${text}\n</file>`;
}

export function composePromptInput(options: {
  readonly positionals: readonly string[];
  readonly files?: readonly string[] | undefined;
  readonly readStdin?: (() => string) | undefined;
  readonly isStdinTty?: boolean | undefined;
}): string {
  const readStdin = options.readStdin ?? ((): string => readFileSync(0, "utf8"));
  const isTty = options.isStdinTty ?? process.stdin.isTTY;
  const fileBlocks = (options.files ?? []).map((f) => readAttachedFileBlock(f));

  const wantsStdinDash = options.positionals.some((token) => token === "-");
  const filteredPositionals = options.positionals.filter((token) => token !== "-");
  const positionalText = filteredPositionals.join(" ").trim();

  let stdinText = "";
  if (wantsStdinDash || !isTty) {
    stdinText = readStdin().trim();
  }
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
