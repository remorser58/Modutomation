import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensurePrivateDir } from "../src/core/private-fs.ts";

const root = mkdtempSync(join(tmpdir(), "modu-test-home-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
const home = join(root, "profile");
ensurePrivateDir(home);

for (const key of [
  "MODUTOMATION_API_KEY",
  "MODUTOMATION_API_KEY_FILE",
  "MODUTOMATION_CONFIG_DIR",
  "PI_CODING_AGENT_DIR",
  "PI_CONFIG_DIR",
  "OMP_PROFILE",
  "PI_PROFILE",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "GEMINI_CLI_HOME",
]) {
  delete process.env[key];
}
Object.assign(process.env, {
  TEMP: home,
  TMP: home,
  TMPDIR: home,
  HOME: home,
  USERPROFILE: home,
  APPDATA: join(home, "AppData", "Roaming"),
  LOCALAPPDATA: join(home, "AppData", "Local"),
  XDG_CONFIG_HOME: join(home, ".config"),
  OMATION_MEMORY_WRITER: "off",
  NO_PROXY: "127.0.0.1,localhost,::1",
  no_proxy: "127.0.0.1,localhost,::1",
});
