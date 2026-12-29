import { execFileSync, spawnSync } from "child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { pathToFileURL } from "url";
import ts from "typescript";

const ROOT = join(__dirname, "../..");
const distCjs = join(ROOT, "dist/cjs");
const distEsm = join(ROOT, "dist/esm");

interface PackageManifest {
  name: string;
  exports: Record<string, { import: { default: string }; require: { default: string } }>;
  sideEffects: string[];
}

const pkg: PackageManifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8"));

const IMPORT_TIMEOUT_MS = 15_000;

const EXPORTED_SUBPATHS = [
  ".",
  "./openai",
  "./anthropic",
  "./google/genai",
  "./google/vertex",
  "./perplexity",
  "./litellm",
  "./fal",
  "./tools",
  "./webhooks",
];

interface InstalledPackageRun {
  dist: string;
  envFileDir: string;
  workingDir: string;
  keyValue: string;
  nodeArgs: (loaderPath: string) => string[];
}

function loadEnvKeyFromInstalledPackage(run: InstalledPackageRun): string {
  const root = mkdtempSync(join(tmpdir(), "revenium-env-"));
  const dirs: Record<string, string> = { root, app: join(root, "app") };
  mkdirSync(dirs.app);

  const installedPackage = join(root, "package");
  cpSync(run.dist, installedPackage, { recursive: true });

  writeFileSync(join(dirs[run.envFileDir], ".env"), `REVENIUM_METERING_API_KEY=${run.keyValue}\n`);

  try {
    return execFileSync(
      process.execPath,
      run.nodeArgs(join(installedPackage, "_core/config/loader.js")),
      { cwd: dirs[run.workingDir], encoding: "utf-8", env: { PATH: process.env.PATH } },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function loadEnvKeyFromEsm(envFileDir: string, workingDir: string): string {
  return loadEnvKeyFromInstalledPackage({
    dist: distEsm,
    envFileDir,
    workingDir,
    keyValue: "hak_esm_key",
    nodeArgs: (loaderPath) => [
      "--input-type=module",
      "-e",
      `const { loadEnvFiles } = await import(${JSON.stringify(pathToFileURL(loaderPath).href)});
       loadEnvFiles();
       process.stdout.write(String(process.env.REVENIUM_METERING_API_KEY));`,
    ],
  });
}

function loadEnvKeyFromCjs(envFileDir: string, workingDir: string): string {
  return loadEnvKeyFromInstalledPackage({
    dist: distCjs,
    envFileDir,
    workingDir,
    keyValue: "hak_cjs_key",
    nodeArgs: (loaderPath) => [
      "-e",
      `const { loadEnvFiles } = require(${JSON.stringify(loaderPath)});
       loadEnvFiles();
       process.stdout.write(String(process.env.REVENIUM_METERING_API_KEY));`,
    ],
  });
}

function stderrOfInstalledAppImport(specifier: string): string {
  const app = mkdtempSync(join(tmpdir(), "revenium-esm-import-"));

  try {
    const installedPackage = join(app, "node_modules", pkg.name);
    mkdirSync(dirname(installedPackage), { recursive: true });
    symlinkSync(ROOT, installedPackage, "junction");

    const { status, signal, error, stderr } = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", `await import(${JSON.stringify(specifier)})`],
      { cwd: app, encoding: "utf-8", env: { PATH: process.env.PATH }, timeout: IMPORT_TIMEOUT_MS },
    );
    if (error) {
      throw error;
    }
    if (status !== 0) {
      throw new Error(
        `Importing ${specifier} exited with status ${status} and signal ${signal}\n${stderr}`,
      );
    }
    return stderr;
  } finally {
    rmSync(app, { recursive: true, force: true });
  }
}

describe("CJS exports", () => {
  it.each(EXPORTED_SUBPATHS)("%s require target is requireable", (subpath) => {
    const mod = require(join(ROOT, pkg.exports[subpath].require.default));
    expect(mod).toBeDefined();
    expect(typeof mod).toBe("object");
  });

  it("openai CJS exports expected names", () => {
    const mod = require(join(ROOT, pkg.exports["./openai"].require.default));
    expect(mod.ReveniumOpenAI).toBeDefined();
    expect(mod.Initialize).toBeDefined();
    expect(mod.trackUsageAsync).toBeDefined();
    expect(mod.DecisionsInterface).toBeDefined();
  });
});

describe("ES module build", () => {
  it.each(EXPORTED_SUBPATHS)("%s imports by package name from an ES module app", (subpath) => {
    expect(stderrOfInstalledAppImport(pkg.name + subpath.slice(1))).not.toContain(
      "MODULE_TYPELESS_PACKAGE_JSON",
    );
  });
});

describe("ESM .env loading", () => {
  it("loads a .env from the working directory with no dotenv installed", () => {
    expect(loadEnvKeyFromEsm("app", "app")).toBe("hak_esm_key");
  });

  it("ignores a .env in the parent of the working directory", () => {
    expect(loadEnvKeyFromEsm("root", "app")).toBe("undefined");
  });
});

describe("CJS .env loading", () => {
  it("loads a .env from the working directory with no dotenv installed", () => {
    expect(loadEnvKeyFromCjs("app", "app")).toBe("hak_cjs_key");
  });

  it("ignores a .env in the parent of the working directory", () => {
    expect(loadEnvKeyFromCjs("root", "app")).toBe("undefined");
  });
});

function actsOnImport(subpath: string): boolean {
  const entry = join(ROOT, pkg.exports[subpath].import.default);
  const { statements } = ts.createSourceFile(
    entry,
    readFileSync(entry, "utf-8"),
    ts.ScriptTarget.ES2020,
  );
  return statements.some(ts.isExpressionStatement);
}

describe("package.json exports map", () => {
  it("defines exactly the tested entry points", () => {
    expect(Object.keys(pkg.exports).sort()).toEqual([...EXPORTED_SUBPATHS].sort());

    for (const entry of EXPORTED_SUBPATHS) {
      expect(pkg.exports[entry].import).toBeDefined();
      expect(pkg.exports[entry].require).toBeDefined();
    }
  });

  it("declares exactly the entry points that act on import as having side effects", () => {
    const keptByBundlers = EXPORTED_SUBPATHS.filter(actsOnImport).map((subpath) =>
      pkg.exports[subpath].import.default.replace("/esm/", "/*/"),
    );

    expect([...pkg.sideEffects].sort()).toEqual(keptByBundlers.sort());
  });
});
