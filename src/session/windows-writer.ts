import { dlopen } from "bun:ffi";
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { delimiter, extname, isAbsolute, join, parse } from "node:path";

// Join before starting the writer. If the caller times out or exits, Windows closes this
// process's non-inheritable handle and terminates every descendant, even a hung one.
const { symbols } = dlopen("kernel32.dll", {
  CreateJobObjectW: { args: ["ptr", "ptr"], returns: "ptr" },
  SetInformationJobObject: { args: ["ptr", "u32", "ptr", "u32"], returns: "i32" },
  AssignProcessToJobObject: { args: ["ptr", "i64"], returns: "i32" },
});
const job = symbols.CreateJobObjectW(null, null);
const JobObjectExtendedLimitInformation = 9;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
const limits = Buffer.alloc(144); // Win64 JOBOBJECT_EXTENDED_LIMIT_INFORMATION
limits.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, 16);
if (
  !job ||
  !symbols.SetInformationJobObject(job, JobObjectExtendedLimitInformation, limits, limits.length) ||
  !symbols.AssignProcessToJobObject(job, -1n)
) {
  throw new Error("Cannot contain the memory writer in a Windows job");
}

function fullyQualified(path: string): boolean {
  return isAbsolute(path) && parse(path).root.length > 1;
}

function executable(name: string): string | undefined {
  // Searching by bare name would let the current project supply the interpreter.
  for (const entry of (process.env["PATH"] ?? "").split(delimiter)) {
    const dir = entry.replace(/^"(.*)"$/, "$1");
    if (!fullyQualified(dir)) continue;
    const path = join(dir, name + ".exe");
    if (statSync(path, { throwIfNoEntry: false })?.isFile()) return path;
  }
  return undefined;
}

function invocation(writer: string): [string, ...string[]] {
  switch (extname(writer).toLowerCase()) {
    case ".exe":
      return [writer];
    case ".py": {
      const python = executable("python") ?? executable("py");
      if (!python) throw new Error("Python is required for the configured memory writer");
      return [python, "-X", "utf8", writer];
    }
    case ".cmd":
    case ".bat": {
      const configured = process.env["ComSpec"];
      const cmd = configured && fullyQualified(configured) ? configured : executable("cmd");
      if (!cmd) throw new Error("Cannot locate the Windows command processor");
      process.env["MODU_WRITER_FILE"] = writer;
      return [cmd, "/d", "/v:off", "/s", "/c", '""%MODU_WRITER_FILE%""'];
    }
    default:
      return [process.execPath, writer];
  }
}
const writer = Bun.argv[2];
if (!writer) throw new Error("Missing writer path");
const [command, ...args] = invocation(writer);
const result = spawnSync(command, args, {
  windowsVerbatimArguments: /\.(cmd|bat)$/i.test(writer),
  windowsHide: true,
  stdio: ["inherit", "ignore", "ignore"],
});
process.exitCode = result.status ?? 1;
