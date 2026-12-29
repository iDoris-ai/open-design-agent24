// Agent24 resident-service entry (COMPONENT-SPEC-v1 甲.5 / 乙.3 / 乙.5).
//
// The Agent24 kernel starts every resident module the same way: a cleared
// environment (PATH, HOME, TMPDIR, LANG only), its own process group, the
// lock's executables[0] (here: the node binary shipped inside this package)
// with `run.args`, where the only template variables are {port} and
// {data_dir} (also the cwd). It polls GET http://127.0.0.1:{port}/api/ready
// until 2xx and stops the module by sending TERM to the whole group.
//
//   node <root>/app/prebundled/agent24-resident.cjs --port=<n> --data-dir=<abs>
//
// Everything else is derived here: the resource root from this file's own
// location, node from process.execPath, the Agent24 CLI from AGENT24_BIN or
// PATH, and the kernel data root from the data-dir layout. The older
// agent24-headless entry (Electron + --config) is untouched and still used by
// the 0.7.15 desktop; both reuse startPackagedSidecars.
import { constants } from "node:fs";
import { access, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

import { APP_KEYS, SIDECAR_SOURCES } from "@open-design/sidecar-proto";
import type { SidecarRuntimeContext, SidecarStamp } from "@open-design/sidecar";

import { AGENT24_HEADLESS_NAMESPACE, resolveAgent24HeadlessPaths, AGENT24_HEADLESS_PROTOCOL } from "./agent24-headless.js";
import { startPackagedSidecars, type PackagedSidecarHandle } from "./sidecars.js";

/** Open Design version this entry ships with (the Agent24 pin). */
export const AGENT24_RESIDENT_PIN_VERSION = "0.26.1";
export const AGENT24_RESIDENT_DATA_ROOT_FILE = "data-root.json";

export type Agent24ResidentArgs = { port: number; dataDir: string };

export function parseAgent24ResidentArgs(argv: readonly string[]): Agent24ResidentArgs {
  const usage = "usage: agent24-resident.cjs --port=<n> --data-dir=<absolute path>";
  let port: number | null = null;
  let dataDir: string | null = null;
  for (const arg of argv) {
    if (arg.startsWith("--port=")) {
      const raw = arg.slice("--port=".length);
      const value = Number(raw);
      if (!/^\d+$/u.test(raw) || !Number.isInteger(value) || value < 1 || value > 65535) {
        throw new Error(`agent24-resident --port must be an integer between 1 and 65535 (${usage})`);
      }
      port = value;
    } else if (arg.startsWith("--data-dir=")) {
      const value = arg.slice("--data-dir=".length);
      if (value.length === 0 || !isAbsolute(value)) {
        throw new Error(`agent24-resident --data-dir must be an absolute path (${usage})`);
      }
      dataDir = value;
    } else {
      throw new Error(`agent24-resident does not accept ${JSON.stringify(arg)} (${usage})`);
    }
  }
  if (port == null || dataDir == null) throw new Error(usage);
  return { port, dataDir };
}

export type Agent24ResidentLayout = {
  /** Package root: <root>/{bin/node, app/, open-design/, open-design-web-standalone/}. */
  packageRoot: string;
  /** OD_RESOURCE_ROOT, same shape the headless entry receives. */
  resourceRoot: string;
};

/** `entryFile` is this module's own file: <root>/app/prebundled/agent24-resident.mjs. */
export function resolveAgent24ResidentLayout(entryFile: string): Agent24ResidentLayout {
  const prebundled = dirname(entryFile);
  const app = dirname(prebundled);
  if (basename(prebundled) !== "prebundled" || basename(app) !== "app") {
    throw new Error(`agent24-resident must run from <root>/app/prebundled/, not ${prebundled}`);
  }
  const packageRoot = dirname(app);
  return { packageRoot, resourceRoot: join(packageRoot, "open-design") };
}

/**
 * Where the Electron desktop (productName "Agent24") kept Open Design state:
 * <userData>/creative/open-design. userData is Electron's default
 * appData/<productName>; the desktop never overrides it.
 */
export function legacyOpenDesignStateRoot(
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (platform === "darwin") return join(home, "Library", "Application Support", "Agent24", "creative", "open-design");
  if (platform === "linux") {
    const xdg = env.XDG_CONFIG_HOME;
    const configHome = xdg != null && isAbsolute(xdg) ? xdg : join(home, ".config");
    return join(configHome, "Agent24", "creative", "open-design");
  }
  return null;
}

export type Agent24ResidentDataRoots = {
  mode: "own" | "legacy";
  dataRoot: string;
  runtimeRoot: string;
};

export interface Agent24ResidentFs {
  readFile(path: string): Promise<string | null>;
  writeFileAtomic(path: string, content: string): Promise<void>;
  /** true when `path` is a directory with at least one entry. */
  hasEntries(path: string): Promise<boolean>;
  isDirectory(path: string): Promise<boolean>;
}

const DEFAULT_FS: Agent24ResidentFs = {
  async readFile(path) {
    try {
      return await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  },
  async writeFileAtomic(path, content) {
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, content, "utf8");
    await rename(tmp, path);
  },
  async hasEntries(path) {
    try {
      return (await readdir(path)).length > 0;
    } catch {
      return false;
    }
  },
  async isDirectory(path) {
    try {
      return (await stat(path)).isDirectory();
    } catch {
      return false;
    }
  },
};

function parseDataRootFile(raw: string, path: string): Agent24ResidentDataRoots {
  const value = JSON.parse(raw) as Partial<Agent24ResidentDataRoots> & { version?: unknown };
  if (
    value.version !== 1
    || (value.mode !== "own" && value.mode !== "legacy")
    || typeof value.dataRoot !== "string" || !isAbsolute(value.dataRoot)
    || typeof value.runtimeRoot !== "string" || !isAbsolute(value.runtimeRoot)
  ) {
    throw new Error(`agent24-resident ${path} is not a valid data-root record`);
  }
  return { mode: value.mode, dataRoot: value.dataRoot, runtimeRoot: value.runtimeRoot };
}

/**
 * Decide, once, where Open Design keeps its data, and remember it in
 * <data-dir>/data-root.json:
 *  - <data-dir>/data already has content -> use <data-dir> ("own");
 *  - else the desktop's old <legacy>/data exists -> use the old data and
 *    runtime directories in place, nothing moved or deleted ("legacy"), so
 *    the old desktop can still open them;
 *  - else start fresh under <data-dir> ("own").
 * Later starts follow the record.
 */
export async function resolveAgent24ResidentDataRoots(
  dataDir: string,
  legacyStateRoot: string | null,
  fs: Agent24ResidentFs = DEFAULT_FS,
): Promise<Agent24ResidentDataRoots> {
  const recordPath = join(dataDir, AGENT24_RESIDENT_DATA_ROOT_FILE);
  const recorded = await fs.readFile(recordPath);
  if (recorded != null) return parseDataRootFile(recorded, recordPath);

  const own: Agent24ResidentDataRoots = {
    mode: "own",
    dataRoot: join(dataDir, "data"),
    runtimeRoot: join(dataDir, "runtime"),
  };
  let chosen = own;
  if (!(await fs.hasEntries(own.dataRoot)) && legacyStateRoot != null
    && (await fs.isDirectory(join(legacyStateRoot, "data")))) {
    chosen = {
      mode: "legacy",
      dataRoot: join(legacyStateRoot, "data"),
      runtimeRoot: join(legacyStateRoot, "runtime"),
    };
  }
  await fs.writeFileAtomic(recordPath, `${JSON.stringify({ version: 1, ...chosen }, null, 2)}\n`);
  return chosen;
}

export interface Agent24CliLookup {
  isExecutable(path: string): Promise<boolean>;
}

const DEFAULT_CLI_LOOKUP: Agent24CliLookup = {
  async isExecutable(path) {
    try {
      await access(path, constants.X_OK);
      return (await stat(path)).isFile();
    } catch {
      return false;
    }
  },
};

/** ① AGENT24_BIN ② `agent24` on the inherited PATH ③ none. */
export async function findAgent24Cli(
  env: NodeJS.ProcessEnv,
  lookup: Agent24CliLookup = DEFAULT_CLI_LOOKUP,
): Promise<string | null> {
  const explicit = env.AGENT24_BIN?.trim();
  if (explicit) return explicit;
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir.length === 0 || !isAbsolute(dir)) continue;
    const candidate = join(dir, "agent24");
    if (await lookup.isExecutable(candidate)) return candidate;
  }
  return null;
}

/**
 * The kernel gives each module <kernel data dir>/components/<id>/data, so the
 * kernel data root is three levels up. Anything else (a manual run) gets no
 * AGENT24_DATA_DIR and `agent24` falls back to its own default.
 */
export function resolveAgent24KernelDataDir(dataDir: string): string | null {
  const componentDir = dirname(dataDir);
  const componentsDir = dirname(componentDir);
  if (basename(dataDir) !== "data" || basename(componentsDir) !== "components") return null;
  return dirname(componentsDir);
}

export interface Agent24ResidentDependencies {
  startSidecars: typeof startPackagedSidecars;
  fs: Agent24ResidentFs;
  cliLookup: Agent24CliLookup;
  legacyStateRoot(): string | null;
  log(message: string): void;
}

const DEFAULT_DEPENDENCIES: Agent24ResidentDependencies = {
  startSidecars: startPackagedSidecars,
  fs: DEFAULT_FS,
  cliLookup: DEFAULT_CLI_LOOKUP,
  legacyStateRoot: () => legacyOpenDesignStateRoot(),
  log: (message) => process.stdout.write(`[agent24-resident] ${message}\n`),
};

export async function startAgent24Resident(
  args: Agent24ResidentArgs,
  layout: Agent24ResidentLayout,
  env: NodeJS.ProcessEnv,
  nodeCommand: string,
  dependencies: Agent24ResidentDependencies = DEFAULT_DEPENDENCIES,
): Promise<{ close(): Promise<void>; webOrigin: string; dataRoots: Agent24ResidentDataRoots }> {
  const dataRoots = await resolveAgent24ResidentDataRoots(args.dataDir, dependencies.legacyStateRoot(), dependencies.fs);
  dependencies.log(`data: ${dataRoots.mode} ${dataRoots.dataRoot}`);

  // Work on a copy: the caller's env (process.env in production) is never
  // modified. The copy becomes the children's base environment and still goes
  // through the packaged allowlist, which forwards these two Agent24 variables.
  const childBaseEnv: NodeJS.ProcessEnv = { ...env };
  const cli = await findAgent24Cli(childBaseEnv, dependencies.cliLookup);
  if (cli == null) {
    delete childBaseEnv.AGENT24_BIN;
    dependencies.log("agent24 CLI not found (no AGENT24_BIN, not on PATH); the Agent24 runtime will be unavailable");
  } else {
    childBaseEnv.AGENT24_BIN = cli;
    dependencies.log(`agent24 CLI: ${cli}`);
  }
  const kernelDataDir = resolveAgent24KernelDataDir(args.dataDir);
  if (kernelDataDir != null) childBaseEnv.AGENT24_DATA_DIR = kernelDataDir;

  const paths = resolveAgent24HeadlessPaths({
    protocol: AGENT24_HEADLESS_PROTOCOL,
    pinVersion: AGENT24_RESIDENT_PIN_VERSION,
    resourceRoot: layout.resourceRoot,
    dataRoot: dataRoots.dataRoot,
    runtimeRoot: dataRoots.runtimeRoot,
    runtimeExecutable: nodeCommand,
  });
  const prebundled = join(layout.packageRoot, "app", "prebundled");
  const runtime: SidecarRuntimeContext<SidecarStamp> = {
    app: APP_KEYS.DESKTOP,
    base: dataRoots.runtimeRoot,
    mode: "headless",
    // Same namespace as the headless entry: the web shell keys the Agent24
    // look (no cloud, no update prompts) off it.
    namespace: AGENT24_HEADLESS_NAMESPACE,
    source: SIDECAR_SOURCES.PACKAGED,
  };
  let sidecars: PackagedSidecarHandle | null = await dependencies.startSidecars(runtime, paths, {
    appVersion: AGENT24_RESIDENT_PIN_VERSION,
    amrProfile: null,
    daemonCliEntry: join(prebundled, "daemon", "daemon-cli.mjs"),
    daemonSidecarEntry: join(prebundled, "daemon", "daemon-sidecar.mjs"),
    electronNodeCommand: null,
    nodeCommand,
    mcpBootstrapCommand: null,
    mcpBootstrapArgs: [],
    telemetryRelayUrl: null,
    posthogKey: null,
    posthogHost: null,
    resourceSafeBase: layout.packageRoot,
    velaWebUrl: null,
    velaWebUrls: {},
    requireDesktopAuth: false,
    webSidecarEntry: join(prebundled, "web-sidecar.mjs"),
    webStandaloneRoot: join(layout.packageRoot, "open-design-web-standalone"),
    webOutputMode: "standalone",
    webPort: args.port,
    childBaseEnv,
  });
  return {
    dataRoots,
    webOrigin: sidecars.web.url ?? `http://127.0.0.1:${args.port}`,
    async close() {
      const owned = sidecars;
      sidecars = null;
      // Web first, then the daemon (startPackagedSidecars' close order). When
      // the kernel TERMs the whole group every child is already stopping on
      // its own; this only waits for them and escalates stragglers.
      await owned?.close();
    },
  };
}

export async function runAgent24ResidentCli(
  argv: readonly string[] = process.argv.slice(2),
  entryFile: string = fileURLToPath(import.meta.url),
): Promise<void> {
  const args = parseAgent24ResidentArgs(argv);
  const layout = resolveAgent24ResidentLayout(entryFile);
  let runtime: Awaited<ReturnType<typeof startAgent24Resident>> | null = null;
  let stopRequested = false;
  let stopStarted = false;
  let resolveStopped!: () => void;
  let rejectStopped!: (error: unknown) => void;
  const stopped = new Promise<void>((resolve, reject) => {
    resolveStopped = resolve;
    rejectStopped = reject;
  });
  const stop = (): void => {
    stopRequested = true;
    if (stopStarted || runtime == null) return;
    stopStarted = true;
    void runtime.close().then(resolveStopped, rejectStopped);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  try {
    runtime = await startAgent24Resident(args, layout, process.env, process.execPath);
    if (stopRequested) {
      stop();
      await stopped;
      return;
    }
    process.stdout.write(`[agent24-resident] ready ${runtime.webOrigin}\n`);
    await stopped;
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    if (runtime != null && !stopStarted) await runtime.close().catch(() => undefined);
  }
}
