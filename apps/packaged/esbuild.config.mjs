import { build } from "esbuild";
import { writeFile } from "node:fs/promises";

const sharedOptions = {
  bundle: true,
  format: "esm",
  packages: "external",
  platform: "node",
  target: "node24",
};

await build({
  ...sharedOptions,
  entryPoints: ["./src/index.ts"],
  outfile: "./dist/index.mjs",
});

await build({
  ...sharedOptions,
  entryPoints: ["./src/headless.ts"],
  outfile: "./dist/headless.mjs",
});

// Agent24 entries: the Electron-hosted headless entry (--config) and the
// resident-service entry the Agent24 kernel runs with its bundled node. Both
// bundle everything except @open-design/sidecar, which they load from the
// packaged app's node_modules.
for (const [name, runner] of [
  ["agent24-headless", "runAgent24HeadlessCli"],
  ["agent24-resident", "runAgent24ResidentCli"],
]) {
  const agent24Build = await build({
    bundle: true,
    entryPoints: [`./src/${name}.ts`],
    external: ["@open-design/sidecar"],
    format: "esm",
    metafile: true,
    outfile: `./dist/${name}.mjs`,
    platform: "node",
    target: "node24",
  });

  const agent24WorkspaceExternals = Object.values(agent24Build.metafile.outputs)
    .flatMap((output) => output.imports)
    .filter((entry) => entry.external && entry.path.startsWith("@open-design/"))
    .map((entry) => entry.path);
  if (agent24WorkspaceExternals.length !== 1 || agent24WorkspaceExternals[0] !== "@open-design/sidecar") {
    throw new Error(`${name} has unexpected workspace externals: ${agent24WorkspaceExternals.join(", ")}`);
  }

  await writeFile(
    `./dist/${name}.cjs`,
    `'use strict';\nvoid import('./${name}.mjs')\n  .then((module) => module.${runner}())\n  .catch((error) => {\n    process.stderr.write(\`${name} failed: \${error instanceof Error ? error.message : String(error)}\\n\`);\n    process.exitCode = 1;\n  });\n`,
    "utf8",
  );
}
