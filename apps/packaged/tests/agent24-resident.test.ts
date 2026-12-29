import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  findAgent24Cli,
  legacyOpenDesignStateRoot,
  parseAgent24ResidentArgs,
  resolveAgent24KernelDataDir,
  resolveAgent24ResidentDataRoots,
  resolveAgent24ResidentLayout,
  startAgent24Resident,
} from "../src/agent24-resident.js";

const scratch: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "a24-resident-"));
  scratch.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("agent24-resident args", () => {
  it("accepts exactly --port=<n> and --data-dir=<absolute>", () => {
    expect(parseAgent24ResidentArgs(["--port=41234", "--data-dir=/k/components/open-design/data"])).toEqual({
      port: 41234,
      dataDir: "/k/components/open-design/data",
    });
    expect(parseAgent24ResidentArgs(["--data-dir=/d", "--port=1"])).toEqual({ port: 1, dataDir: "/d" });
  });

  it("rejects missing, malformed and unknown arguments", () => {
    expect(() => parseAgent24ResidentArgs(["--port=4000"])).toThrow(/usage/);
    expect(() => parseAgent24ResidentArgs(["--data-dir=/d"])).toThrow(/usage/);
    expect(() => parseAgent24ResidentArgs(["--port=0", "--data-dir=/d"])).toThrow(/--port/);
    expect(() => parseAgent24ResidentArgs(["--port=70000", "--data-dir=/d"])).toThrow(/--port/);
    expect(() => parseAgent24ResidentArgs(["--port=12a", "--data-dir=/d"])).toThrow(/--port/);
    expect(() => parseAgent24ResidentArgs(["--port=4000", "--data-dir=relative"])).toThrow(/absolute/);
    expect(() => parseAgent24ResidentArgs(["--port=4000", "--data-dir=/d", "--config", "/x"])).toThrow(/does not accept/);
    expect(() => parseAgent24ResidentArgs(["--port", "4000", "--data-dir=/d"])).toThrow(/does not accept/);
  });
});

describe("agent24-resident layout", () => {
  it("derives the package root from the entry file location", () => {
    expect(resolveAgent24ResidentLayout("/opt/od/app/prebundled/agent24-resident.mjs")).toEqual({
      packageRoot: "/opt/od",
      resourceRoot: "/opt/od/open-design",
    });
  });

  it("refuses to run from anywhere but <root>/app/prebundled", () => {
    expect(() => resolveAgent24ResidentLayout("/opt/od/dist/agent24-resident.mjs")).toThrow(/app\/prebundled/);
  });

  it("knows where the Electron desktop kept Open Design state", () => {
    expect(legacyOpenDesignStateRoot("darwin", "/Users/u", {})).toBe(
      "/Users/u/Library/Application Support/Agent24/creative/open-design",
    );
    expect(legacyOpenDesignStateRoot("linux", "/home/u", {})).toBe("/home/u/.config/Agent24/creative/open-design");
    expect(legacyOpenDesignStateRoot("linux", "/home/u", { XDG_CONFIG_HOME: "/xdg" })).toBe(
      "/xdg/Agent24/creative/open-design",
    );
    expect(legacyOpenDesignStateRoot("win32", "C:\\Users\\u", {})).toBeNull();
  });
});

describe("agent24-resident data roots", () => {
  function readRecord(dataDir: string): unknown {
    return JSON.parse(fs.readFileSync(path.join(dataDir, "data-root.json"), "utf8"));
  }

  it("keeps its own data when <data-dir>/data already has content, even if the old desktop data exists", async () => {
    const root = tempDir();
    const dataDir = path.join(root, "component");
    const legacy = path.join(root, "legacy");
    fs.mkdirSync(path.join(dataDir, "data"), { recursive: true });
    fs.writeFileSync(path.join(dataDir, "data", "app.sqlite"), "");
    fs.mkdirSync(path.join(legacy, "data"), { recursive: true });

    const roots = await resolveAgent24ResidentDataRoots(dataDir, legacy);
    expect(roots).toEqual({ mode: "own", dataRoot: path.join(dataDir, "data"), runtimeRoot: path.join(dataDir, "runtime") });
    expect(readRecord(dataDir)).toEqual({ version: 1, ...roots });
  });

  it("uses the old desktop data and runtime directories in place, and keeps using them", async () => {
    const root = tempDir();
    const dataDir = path.join(root, "component");
    const legacy = path.join(root, "legacy");
    fs.mkdirSync(path.join(legacy, "data"), { recursive: true });
    fs.writeFileSync(path.join(legacy, "data", "app.sqlite"), "old");

    const roots = await resolveAgent24ResidentDataRoots(dataDir, legacy);
    expect(roots).toEqual({ mode: "legacy", dataRoot: path.join(legacy, "data"), runtimeRoot: path.join(legacy, "runtime") });
    expect(readRecord(dataDir)).toEqual({ version: 1, ...roots });
    // Nothing moved or deleted.
    expect(fs.readFileSync(path.join(legacy, "data", "app.sqlite"), "utf8")).toBe("old");
    expect(fs.existsSync(path.join(dataDir, "data"))).toBe(false);

    // The record wins on later starts, even once <data-dir>/data appears.
    fs.mkdirSync(path.join(dataDir, "data"), { recursive: true });
    fs.writeFileSync(path.join(dataDir, "data", "x"), "");
    expect(await resolveAgent24ResidentDataRoots(dataDir, legacy)).toEqual(roots);
  });

  it("starts fresh under <data-dir> when neither exists", async () => {
    const root = tempDir();
    const dataDir = path.join(root, "component");
    const roots = await resolveAgent24ResidentDataRoots(dataDir, path.join(root, "missing-legacy"));
    expect(roots).toEqual({ mode: "own", dataRoot: path.join(dataDir, "data"), runtimeRoot: path.join(dataDir, "runtime") });
    expect(await resolveAgent24ResidentDataRoots(dataDir, null)).toEqual(roots);
  });

  it("rejects a damaged record instead of guessing", async () => {
    const dataDir = tempDir();
    fs.writeFileSync(path.join(dataDir, "data-root.json"), JSON.stringify({ version: 1, mode: "legacy", dataRoot: "rel" }));
    await expect(resolveAgent24ResidentDataRoots(dataDir, null)).rejects.toThrow(/not a valid data-root record/);
  });
});

describe("agent24-resident CLI lookup", () => {
  const lookup = (executables: string[]) => ({ isExecutable: async (p: string) => executables.includes(p) });

  it("prefers AGENT24_BIN, then PATH, then nothing", async () => {
    const onPath = lookup(["/b/agent24", "/c/agent24"]);
    expect(await findAgent24Cli({ AGENT24_BIN: "/explicit/agent24", PATH: "/b" }, onPath)).toBe("/explicit/agent24");
    expect(await findAgent24Cli({ PATH: "/a:/b:/c" }, onPath)).toBe("/b/agent24");
    expect(await findAgent24Cli({ AGENT24_BIN: "  ", PATH: "/c" }, onPath)).toBe("/c/agent24");
    expect(await findAgent24Cli({ PATH: "relative:/a" }, onPath)).toBeNull();
    expect(await findAgent24Cli({}, onPath)).toBeNull();
  });

  it("finds a real executable on PATH and skips non-executable files", async () => {
    const dir = tempDir();
    const notExec = path.join(dir, "a");
    const exec = path.join(dir, "b");
    fs.mkdirSync(notExec);
    fs.mkdirSync(exec);
    fs.writeFileSync(path.join(notExec, "agent24"), "", { mode: 0o644 });
    fs.writeFileSync(path.join(exec, "agent24"), "#!/bin/sh\n", { mode: 0o755 });
    expect(await findAgent24Cli({ PATH: `${notExec}:${exec}` })).toBe(path.join(exec, "agent24"));
  });

  it("derives the kernel data dir only from the kernel's component layout", () => {
    expect(resolveAgent24KernelDataDir("/u/.agent24/components/open-design/data")).toBe("/u/.agent24");
    expect(resolveAgent24KernelDataDir("/tmp/od-data")).toBeNull();
  });
});

describe("agent24-resident start", () => {
  it("runs the packaged sidecars with bundled node on the given port and exports Agent24 env", async () => {
    const root = tempDir();
    const dataDir = path.join(root, "kernel", "components", "open-design", "data");
    const close = vi.fn(async () => undefined);
    const startSidecars = vi.fn(async (..._args: unknown[]) => ({
      close,
      currentWebUrl: () => "http://127.0.0.1:41234",
      daemon: { state: "running" as const, url: "http://127.0.0.1:50000" },
      web: { state: "running" as const, url: "http://127.0.0.1:41234" },
    }));
    const env: NodeJS.ProcessEnv = { PATH: "/bin" };
    const logs: string[] = [];
    const runtime = await startAgent24Resident(
      { port: 41234, dataDir },
      { packageRoot: "/pkg", resourceRoot: "/pkg/open-design" },
      env,
      "/pkg/bin/node",
      {
        startSidecars: startSidecars as never,
        fs: {
          readFile: async () => null,
          writeFileAtomic: async () => undefined,
          hasEntries: async () => false,
          isDirectory: async () => false,
        },
        cliLookup: { isExecutable: async (p) => p === "/bin/agent24" },
        legacyStateRoot: () => null,
        log: (message) => logs.push(message),
      },
    );

    // The caller's env is left untouched; the values reach the children
    // through a copied base environment.
    expect(env).toEqual({ PATH: "/bin" });
    const childBaseEnv = (startSidecars.mock.calls[0]?.[2] as { childBaseEnv?: NodeJS.ProcessEnv }).childBaseEnv;
    expect(childBaseEnv).not.toBe(env);
    expect(childBaseEnv).toEqual({
      PATH: "/bin",
      AGENT24_BIN: "/bin/agent24",
      AGENT24_DATA_DIR: path.join(root, "kernel"),
    });
    expect(startSidecars.mock.calls[0]?.[0]).toMatchObject({
      base: path.join(dataDir, "runtime"),
      mode: "headless",
      namespace: "agent24-creative",
      source: "packaged",
    });
    expect(startSidecars.mock.calls[0]?.[1]).toMatchObject({
      dataRoot: path.join(dataDir, "data"),
      runtimeRoot: path.join(dataDir, "runtime"),
      resourceRoot: "/pkg/open-design",
    });
    expect(startSidecars.mock.calls[0]?.[2]).toMatchObject({
      daemonCliEntry: "/pkg/app/prebundled/daemon/daemon-cli.mjs",
      daemonSidecarEntry: "/pkg/app/prebundled/daemon/daemon-sidecar.mjs",
      electronNodeCommand: null,
      nodeCommand: "/pkg/bin/node",
      requireDesktopAuth: false,
      resourceSafeBase: "/pkg",
      webOutputMode: "standalone",
      webPort: 41234,
      webSidecarEntry: "/pkg/app/prebundled/web-sidecar.mjs",
      webStandaloneRoot: "/pkg/open-design-web-standalone",
    });
    expect(runtime.webOrigin).toBe("http://127.0.0.1:41234");
    await runtime.close();
    await runtime.close();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("logs and leaves AGENT24_BIN unset when no CLI is found", async () => {
    const env: NodeJS.ProcessEnv = { PATH: "/nowhere", AGENT24_BIN: "  " };
    const logs: string[] = [];
    let childBaseEnv: NodeJS.ProcessEnv | undefined;
    await startAgent24Resident(
      { port: 4000, dataDir: "/tmp/od-manual" },
      { packageRoot: "/pkg", resourceRoot: "/pkg/open-design" },
      env,
      "/pkg/bin/node",
      {
        startSidecars: (async (_runtime: unknown, _paths: unknown, options: { childBaseEnv?: NodeJS.ProcessEnv }) => {
          childBaseEnv = options.childBaseEnv;
          return {
          close: async () => undefined,
          currentWebUrl: () => "http://127.0.0.1:4000",
          daemon: { state: "running", url: "http://127.0.0.1:5000" },
          web: { state: "running", url: "http://127.0.0.1:4000" },
          };
        }) as never,
        fs: {
          readFile: async () => null,
          writeFileAtomic: async () => undefined,
          hasEntries: async () => false,
          isDirectory: async () => false,
        },
        cliLookup: { isExecutable: async () => false },
        legacyStateRoot: () => null,
        log: (message) => logs.push(message),
      },
    );
    expect(env).toEqual({ PATH: "/nowhere", AGENT24_BIN: "  " });
    expect(childBaseEnv).toEqual({ PATH: "/nowhere" });
    expect(logs.some((line) => line.includes("agent24 CLI not found"))).toBe(true);
  });
});
