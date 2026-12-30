import { homedir } from "node:os";

export function userHome(): string {
  // Bun caches os.homedir() before a test preload can change the environment.
  return process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"] || homedir();
}
