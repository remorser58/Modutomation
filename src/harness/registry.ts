import type { ModuConfig } from "../core/config.ts";
import { maskSecretText } from "../core/secret-shield.ts";
import { assertNever, type HarnessTarget } from "../core/types.ts";
import type { SessionStore } from "../session/store.ts";
import type {
  HarnessLinkRecord,
  HarnessMirrorPort,
  HarnessMirrorWriteStatus,
} from "../session/types.ts";
import {
  detectInstalledHarnesses,
  resolveActiveTargets,
  resolveHarnessRoot,
  type HarnessPathOptions,
} from "./paths.ts";
import { writeClaudeSessionTurn } from "./writer-claude.ts";
import { writeCodexSessionTurn } from "./writer-codex.ts";
import { writeModuJsonlTurn } from "./writer-jsonl.ts";
import { writeOmpSessionTurn } from "./writer-omp.ts";

export class HarnessMirrorService implements HarnessMirrorPort {
  private readonly store: SessionStore;
  private readonly config: ModuConfig;
  private readonly pathOptions: HarnessPathOptions;

  constructor(options: {
    readonly store: SessionStore;
    readonly config: ModuConfig;
    readonly pathOptions: HarnessPathOptions;
  }) {
    this.store = options.store;
    this.config = options.config;
    this.pathOptions = options.pathOptions;
  }

  getDetectedStatus(): {
    readonly mirrorMode: ModuConfig["harnessMirrorMode"];
    readonly configuredTargets: ModuConfig["harnessTargets"];
    readonly detectedHarnesses: readonly HarnessTarget[];
    readonly activeTargets: readonly HarnessTarget[];
  } {
    return {
      mirrorMode: this.config.harnessMirrorMode,
      configuredTargets: this.config.harnessTargets,
      detectedHarnesses: detectInstalledHarnesses(this.pathOptions),
      activeTargets: resolveActiveTargets(this.config.harnessTargets, this.pathOptions),
    };
  }

  mirrorTurn(
    input: Parameters<HarnessMirrorPort["mirrorTurn"]>[0],
  ): readonly HarnessMirrorWriteStatus[] {
    if (this.config.harnessMirrorMode === "off") {
      return [];
    }
    const targets =
      input.targetsOverride ?? resolveActiveTargets(this.config.harnessTargets, this.pathOptions);
    if (targets.length === 0) {
      return [];
    }

    const shield = this.config.enableSecretShield;
    const safeUser = maskSecretText(input.userText, shield);
    const safeAssistant = maskSecretText(input.assistantText, shield);
    const results: HarnessMirrorWriteStatus[] = [];

    for (const target of targets) {
      try {
        const rootDir = resolveHarnessRoot(target, this.pathOptions);
        const existingLink = this.store.links.getHarnessLink(input.sessionId, target);
        const updatedLink = this.writeTarget({
          target,
          rootDir,
          existingLink,
          input,
          userText: safeUser,
          assistantText: safeAssistant,
        });
        this.store.links.upsertHarnessLink(updatedLink);
        results.push({ target, ok: true, filePath: updatedLink.filePath });
      } catch (err) {
        if (err instanceof Error) {
          results.push({ target, ok: false, error: err.message });
        } else {
          throw err;
        }
      }
    }

    return results;
  }

  private writeTarget(options: {
    readonly target: HarnessTarget;
    readonly rootDir: string;
    readonly existingLink: HarnessLinkRecord | undefined;
    readonly input: Parameters<HarnessMirrorPort["mirrorTurn"]>[0];
    readonly userText: string;
    readonly assistantText: string;
  }): HarnessLinkRecord {
    const { target, rootDir, existingLink, input, userText, assistantText } = options;
    switch (target) {
      case "omp":
      case "senpi":
      case "pi":
        return writeOmpSessionTurn({
          target,
          rootDir,
          homeDir: this.pathOptions.homeDir,
          sessionId: input.sessionId,
          title: input.title,
          cwd: input.cwd,
          seq: input.seq,
          userText,
          assistantText,
          model: input.model,
          usage: input.usage,
          timestampIso: input.timestampIso,
          existingLink,
        });
      case "codex":
        return writeCodexSessionTurn({
          rootDir,
          sessionId: input.sessionId,
          cwd: input.cwd,
          seq: input.seq,
          userText,
          assistantText,
          provider: input.provider,
          model: input.model,
          usage: input.usage,
          timestampIso: input.timestampIso,
          existingLink,
        });
      case "claude":
        return writeClaudeSessionTurn({
          rootDir,
          sessionId: input.sessionId,
          cwd: input.cwd,
          seq: input.seq,
          userText,
          assistantText,
          model: input.model,
          usage: input.usage,
          timestampIso: input.timestampIso,
          existingLink,
        });
      case "modu-jsonl":
        return writeModuJsonlTurn({
          rootDir,
          sessionId: input.sessionId,
          title: input.title,
          cwd: input.cwd,
          seq: input.seq,
          userText,
          assistantText,
          provider: input.provider,
          model: input.model,
          usage: input.usage,
          sources: input.sources,
          contextStrategy: input.contextStrategy,
          latencyMs: input.latencyMs,
          fallbackUsed: input.fallbackUsed,
          timestampIso: input.timestampIso,
          existingLink,
        });
      default:
        return assertNever(target);
    }
  }
}
