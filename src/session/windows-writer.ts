import { dlopen, type Library } from "bun:ffi";
import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { statSync } from "node:fs";
import { delimiter, extname, isAbsolute, join, parse } from "node:path";
import { ModuError } from "../core/errors.ts";

const jobFunctions = {
  CreateJobObjectW: { args: ["ptr", "ptr"], returns: "u64" },
  OpenJobObjectW: { args: ["u32", "i32", "ptr"], returns: "u64" },
  SetInformationJobObject: { args: ["u64", "u32", "ptr", "u32"], returns: "i32" },
  AssignProcessToJobObject: { args: ["u64", "i64"], returns: "i32" },
  CloseHandle: { args: ["u64"], returns: "i32" },
} as const;

let kernel: Library<typeof jobFunctions> | undefined;

function windowsJobs() {
  kernel ??= dlopen("kernel32.dll", jobFunctions);
  return kernel.symbols;
}

export function spawnWindowsWriter(writer: string, options: SpawnSyncOptions) {
  const symbols = windowsJobs();
  const name = "Local\\Modutomation-" + crypto.randomUUID();
  const job = symbols.CreateJobObjectW(null, Buffer.from(name + "\0", "utf16le"));
  if (!job) throw new ModuError("WINDOWS_JOB", "Cannot create the memory writer job");
  try {
    const extendedLimitInfo = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
    const limits = Buffer.alloc(144); // Win64 JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    limits.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, 16);
    if (!symbols.SetInformationJobObject(job, extendedLimitInfo, limits, limits.length)) {
      throw new ModuError("WINDOWS_JOB", "Cannot enforce memory writer cleanup");
    }
    return spawnSync(process.execPath, ["--no-env-file", import.meta.path, writer, name], options);
  } finally {
    symbols.CloseHandle(job);
  }
}

function joinWriterJob(name: string): void {
  const symbols = windowsJobs();
  const JOB_OBJECT_ASSIGN_PROCESS = 1;
  const job = symbols.OpenJobObjectW(
    JOB_OBJECT_ASSIGN_PROCESS,
    0,
    Buffer.from(name + "\0", "utf16le"),
  );
  if (!job) throw new ModuError("WINDOWS_JOB", "Cannot open the caller's memory writer job");
  try {
    if (!symbols.AssignProcessToJobObject(job, -1n)) {
      throw new ModuError("WINDOWS_JOB", "Cannot join the caller's memory writer job");
    }
  } finally {
    // Before spawning anything, leave the caller as sole owner even if it is forcibly killed.
    symbols.CloseHandle(job);
  }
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

if (import.meta.main) {
  const [writer, name] = Bun.argv.slice(2);
  if (!writer) throw new Error("Missing writer path");
  const options: SpawnSyncOptions = {
    shell: false,
    windowsHide: true,
    stdio: ["inherit", "ignore", "ignore"],
  };
  if (name) {
    joinWriterJob(name);
    const [command, ...args] = invocation(writer);
    const result = spawnSync(command, args, {
      ...options,
      windowsVerbatimArguments: /\.(cmd|bat)$/i.test(writer),
    });
    process.exitCode = result.status ?? 1;
  } else {
    // A standalone invocation is itself the owner and needs a separate launcher.
    process.exitCode = spawnWindowsWriter(writer, options).status ?? 1;
  }
}
