import { parseArgs } from "node:util";
import { ModuValidationError } from "../core/errors.ts";
import { HARNESS_TARGETS } from "../core/types.ts";
import { importHarnessIntoStore, parseHarnessSessionFile } from "../harness/importer.ts";
import type { ModuRuntime } from "../runtime.ts";

export function runSessionCommand(runtime: ModuRuntime, argv: readonly string[]): void {
  const sub = argv[0] ?? "list";
  const rest = argv.slice(1);

  switch (sub) {
    case "list": {
      const sessions = runtime.store.listSessions(30);
      if (sessions.length === 0) {
        process.stdout.write("저장된 세션이 없습니다.\n");
        return;
      }
      for (const s of sessions) {
        process.stdout.write(
          `${s.id} | ${s.activeProvider ?? "-"} | ${s.updatedAt} | ${s.title}\n`,
        );
      }
      return;
    }
    case "show": {
      const id = rest[0]?.trim();
      if (!id) {
        throw new ModuValidationError("조회할 세션 ID를 지정하세요.", { field: "session_id" });
      }
      const { session, turns } = runtime.manager.getSessionOrThrow(id);
      const summary = runtime.store.links.getSummary(session.id);
      const links = runtime.store.links.listHarnessLinks(session.id);
      process.stdout.write(
        `${JSON.stringify({ session, summary, harnessLinks: links, turns }, null, 2)}\n`,
      );
      return;
    }
    case "branch": {
      const parsed = parseArgs({
        args: [...rest],
        options: { from: { type: "string" }, title: { type: "string" } },
        allowPositionals: true,
        strict: false,
      });
      const id = parsed.positionals[0]?.trim();
      if (!id) {
        throw new ModuValidationError("분기할 원본 세션 ID를 지정하세요.", { field: "session_id" });
      }
      const fromSeq =
        typeof parsed.values.from === "string" ? Number(parsed.values.from) : undefined;
      const branch = runtime.manager.branchSession(id, {
        fromSeq: fromSeq !== undefined && Number.isFinite(fromSeq) ? fromSeq : undefined,
        title: typeof parsed.values.title === "string" ? parsed.values.title : undefined,
      });
      process.stdout.write(`Branched session: ${branch.id} (${branch.title})\n`);
      return;
    }
    case "compact": {
      const id = rest[0]?.trim();
      if (!id) {
        throw new ModuValidationError("압축할 세션 ID를 지정하세요.", { field: "session_id" });
      }
      const res = runtime.manager.compactSession(id);
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return;
    }
    case "search": {
      const query = rest.join(" ").trim();
      if (!query) {
        throw new ModuValidationError("검색어를 입력하세요.", { field: "query" });
      }
      const hits = runtime.store.searchTurns(query, 25);
      process.stdout.write(`${JSON.stringify(hits, null, 2)}\n`);
      return;
    }
    case "import": {
      const platformRaw = rest[0]?.trim();
      const filePath = rest[1]?.trim();
      const platform = HARNESS_TARGETS.find((t) => t === platformRaw);
      if (!platform || !filePath) {
        throw new ModuValidationError(
          `사용법: modu session import <${HARNESS_TARGETS.join("|")}> <file_path>`,
          { field: "platform" },
        );
      }
      const parsed = parseHarnessSessionFile(platform, filePath);
      const session = importHarnessIntoStore({
        store: runtime.store,
        parsed,
        compactAfterTurns: runtime.config.compactAfterTurns,
        keepRecentTurns: runtime.config.keepRecentTurns,
      });
      process.stdout.write(`Imported ${parsed.turns.length} turns -> session ${session.id}\n`);
      return;
    }
    case "harness-status": {
      const status = runtime.harnessMirror.getDetectedStatus();
      const links = runtime.store.links.listHarnessLinks().slice(0, 20);
      process.stdout.write(`${JSON.stringify({ ...status, recentLinks: links }, null, 2)}\n`);
      return;
    }
    default:
      throw new ModuValidationError(
        `알 수 없는 session 하위 명령입니다: ${sub} (list, show, branch, compact, search, import, harness-status)`,
        { field: "subcommand" },
      );
  }
}
