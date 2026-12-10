/**
 * Locates (or installs) vibe-acp and prepares the Vibe home it runs in.
 *
 * vibe-acp runs with its own VIBE_HOME so omp's settings never touch the user's
 * ~/.vibe/config.toml. Sign-in carries over without copying secrets: API keys and
 * OIDC tokens live in the OS keyring (not tied to the home), the small
 * auth_mechanism.json says which one to use, and a ~/.vibe/.env is linked, not copied.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { VibeLaunch } from "./host.ts";

export const MANAGED_CONFIG = `# Managed by omp-mistral: restored before vibe-acp starts. Edit ~/.vibe/config.toml for your own Vibe.
# Vibe's agent loop stays; its own file, shell and connector tools are off, and every tool call asks
# omp first, which runs the call with its own tools.
default_approval_policy = "ask"
enabled_tools = ["omp_*"]
enable_connectors = false
enable_subagents = false
enable_background_processes = false
`;

export interface SetupNotifier {
  (message: string, type?: "info" | "warning" | "error"): void;
}

/** The user's own Vibe home: VIBE_HOME as omp was started, else ~/.vibe. */
export function userVibeHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.VIBE_HOME?.trim() || path.join(os.homedir(), ".vibe");
}

/** Where omp-mistral keeps vibe-acp's home and its own markers. */
export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.OMP_MISTRAL_VIBE_DIR?.trim() || path.join(os.homedir(), ".omp", "mistral-vibe");
}

async function executable(file: string): Promise<boolean> {
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile()) return false;
    await fs.access(file, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function which(name: string, env: NodeJS.ProcessEnv, extra: readonly string[] = []): Promise<string | undefined> {
  const dirs = [...(env.PATH ?? "").split(path.delimiter).filter(Boolean), ...extra];
  const names = process.platform === "win32" ? [`${name}.exe`, `${name}.cmd`, name] : [name];
  for (const dir of dirs) {
    for (const candidate of names) {
      const file = path.join(dir, candidate);
      if (await executable(file)) return file;
    }
  }
  return undefined;
}

function userBinDirs(): string[] {
  const home = os.homedir();
  return [path.join(home, ".local", "bin"), path.join(home, ".cargo", "bin")];
}

/** vibe-acp from OMP_MISTRAL_VIBE_ACP, PATH, or uv's tool directory. */
export async function findVibeAcp(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const explicit = env.OMP_MISTRAL_VIBE_ACP?.trim();
  if (explicit) return await executable(explicit) ? explicit : undefined;
  return which("vibe-acp", env, userBinDirs());
}

export function installDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(0|false|no|off)$/i.test(env.OMP_MISTRAL_VIBE_AUTO_INSTALL?.trim() ?? "");
}

/** `uv tool install mistral-vibe`, when uv is present. Resolves to vibe-acp's path, or undefined. */
export async function installVibe(notify: SetupNotifier, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const uv = await which("uv", env, userBinDirs());
  if (!uv) {
    notify("Mistral Vibe is not installed, and uv was not found to install it. Install Vibe (https://docs.mistral.ai/vibe) to use mistral-vibe models.", "warning");
    return undefined;
  }
  notify("Installing Mistral Vibe in the background (uv tool install mistral-vibe)…", "info");
  const ok = await new Promise<boolean>(resolve => {
    const child = spawn(uv, ["tool", "install", "mistral-vibe"], { env, stdio: "ignore" });
    child.on("error", () => resolve(false));
    child.on("exit", code => resolve(code === 0));
  });
  const binary = ok ? await findVibeAcp(env) : undefined;
  if (binary) notify("Mistral Vibe installed. Sign in once with `vibe` in a terminal if you have not already.", "info");
  else notify("Installing Mistral Vibe failed. Run `uv tool install mistral-vibe` in a terminal to see why.", "error");
  return binary;
}

async function writeIfChanged(file: string, content: string): Promise<void> {
  try {
    if (await fs.readFile(file, "utf8") === content) return;
  } catch {
    // Missing: write it.
  }
  // One temp file per write: several vibe-acp launches in one omp process (parallel subagents) write at once.
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, content, { mode: 0o600 });
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true });
    throw error;
  }
}

/**
 * Top-level `key = value` settings (before the first table) with each value's whitespace outside
 * strings and an array's trailing comma removed, so Vibe's own rewrite of the file (one array item
 * per line) reads the same as the managed text. Comments are dropped.
 */
export function topLevelSettings(text: string): Map<string, string> {
  const settings = new Map<string, string>();
  let key: string | undefined;
  let value = "";
  let depth = 0;
  for (const raw of text.split("\n")) {
    let rest = raw;
    if (key === undefined) {
      const line = raw.trim();
      if (line === "" || line.startsWith("#")) continue;
      if (line.startsWith("[")) break;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      key = line.slice(0, eq).trim();
      rest = line.slice(eq + 1);
      value = "";
      depth = 0;
    }
    let quoted = false;
    for (let i = 0; i < rest.length; i++) {
      const char = rest[i]!;
      if (quoted) {
        value += char;
        if (char === "\\") value += rest[++i] ?? "";
        else if (char === "\"") quoted = false;
        continue;
      }
      if (char === "#") break;
      if (/\s/.test(char)) continue;
      if (char === "\"") quoted = true;
      else if (char === "[") depth++;
      else if (char === "]") depth--;
      value += char;
    }
    if (depth <= 0) {
      settings.set(key, value.replace(/,\]/g, "]"));
      key = undefined;
    }
  }
  return settings;
}

/**
 * Write the managed settings when any is missing or changed. Vibe adds its own lines (the
 * session's model and per-model thinking level) and rewrites the file in its own layout; both are
 * kept while the managed settings hold.
 */
async function ensureManagedConfig(file: string): Promise<void> {
  let current = "";
  try {
    current = await fs.readFile(file, "utf8");
  } catch {
    // Missing: write it.
  }
  const settings = topLevelSettings(current);
  const managed = topLevelSettings(MANAGED_CONFIG);
  if ([...managed].every(([key, value]) => settings.get(key) === value)) return;
  await writeIfChanged(file, MANAGED_CONFIG);
}

/** Copy (non-secret) or link (secret) one auth file from the user's Vibe home; drop it when the source is gone. */
async function mirror(source: string, target: string, how: "copy" | "link"): Promise<void> {
  let present = false;
  try {
    present = (await fs.stat(source)).isFile();
  } catch {
    present = false;
  }
  if (!present) {
    await fs.rm(target, { force: true });
    return;
  }
  if (how === "copy") {
    await writeIfChanged(target, await fs.readFile(source, "utf8"));
    return;
  }
  try {
    if (await fs.readlink(target) === source) return;
  } catch {
    // Not a link yet.
  }
  await fs.rm(target, { force: true });
  await fs.symlink(source, target);
}

/** Create vibe-acp's home, write the managed config, mirror sign-in, and return the launch environment. */
export async function prepareLaunch(binary: string, env: NodeJS.ProcessEnv = process.env): Promise<VibeLaunch> {
  const home = path.join(stateDir(env), "home");
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  await fs.chmod(home, 0o700);
  const source = userVibeHome(env);
  if (path.resolve(source) !== path.resolve(home)) {
    await mirror(path.join(source, "auth_mechanism.json"), path.join(home, "auth_mechanism.json"), "copy");
    await mirror(path.join(source, ".env"), path.join(home, ".env"), "link");
  }
  await ensureManagedConfig(path.join(home, "config.toml"));
  const child: NodeJS.ProcessEnv = {};
  // VIBE_* variables outrank config.toml in Vibe; a user's own overrides must not reach this home.
  for (const [key, value] of Object.entries(env)) if (!key.startsWith("VIBE_")) child[key] = value;
  child.VIBE_HOME = home;
  return { binary, env: child };
}

/** Show `message` once per install; the marker lives in the state directory. */
export async function once(marker: string, show: () => void, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const file = path.join(stateDir(env), marker);
  try {
    await fs.access(file);
    return;
  } catch {
    // Not shown yet.
  }
  show();
  await fs.mkdir(stateDir(env), { recursive: true, mode: 0o700 });
  await fs.writeFile(file, `${new Date().toISOString()}\n`);
}
