import { execFileSync } from "child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const ROOT = join(__dirname, "../..");

const SEPARATE_COPY_BEDROCK = `
class Messages {
  create() {
    return Promise.resolve({});
  }
}
export class AnthropicBedrock {
  constructor() {
    this.messages = new Messages();
  }
}
export const separateCopyMessages = Messages.prototype;
`;

function installedApp(): string {
  const app = mkdtempSync(join(tmpdir(), "revenium-esm-ready-"));
  const scope = join(app, "node_modules/@anthropic-ai");
  mkdirSync(join(scope, "bedrock-sdk"), { recursive: true });
  symlinkSync(join(ROOT, "node_modules/@anthropic-ai/sdk"), join(scope, "sdk"), "dir");
  writeFileSync(
    join(scope, "bedrock-sdk/package.json"),
    JSON.stringify({ name: "@anthropic-ai/bedrock-sdk", type: "module", main: "index.js" }),
  );
  writeFileSync(join(scope, "bedrock-sdk/index.js"), SEPARATE_COPY_BEDROCK);
  cpSync(join(ROOT, "dist/esm"), join(app, "node_modules/@revenium/middleware"), {
    recursive: true,
  });
  return app;
}

const REPORT_WHETHER_CLOUD_CLIENT_IS_PATCHED = `
  const original = separateCopyMessages.create;
  middleware.configure({
    reveniumApiKey: "hak_test_esm_ready_0000",
    reveniumBaseUrl: "http://127.0.0.1:9",
  });
  await middleware.anthropicReady();
  process.stdout.write("RESULT " + (separateCopyMessages.create !== original));
`;

function runNode(app: string, args: string[]): string {
  return execFileSync(process.execPath, args, {
    cwd: app,
    encoding: "utf-8",
    env: { PATH: process.env.PATH },
    timeout: 60_000,
  });
}

describe("ES module build, anthropicReady()", () => {
  it("settles once a cloud client on its own SDK copy is patched, which happens after initialization returns", () => {
    const app = installedApp();
    const script = `
      const { separateCopyMessages } = await import("@anthropic-ai/bedrock-sdk");
      const original = separateCopyMessages.create;
      const middleware = await import("@revenium/middleware/anthropic/index.js");
      middleware.configure({
        reveniumApiKey: "hak_test_esm_ready_0000",
        reveniumBaseUrl: "http://127.0.0.1:9",
      });
      const patchedOnReturn = separateCopyMessages.create !== original;
      await middleware.anthropicReady();
      const patchedWhenReady = separateCopyMessages.create !== original;
      process.stdout.write("RESULT " + JSON.stringify({ patchedOnReturn, patchedWhenReady }));
    `;

    try {
      const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
        cwd: app,
        encoding: "utf-8",
        env: { PATH: process.env.PATH },
        timeout: 60_000,
      });
      const result = JSON.parse(output.slice(output.indexOf("RESULT ") + "RESULT ".length));

      expect(result).toEqual({ patchedOnReturn: false, patchedWhenReady: true });
    } finally {
      rmSync(app, { recursive: true, force: true });
    }
  });

  it("patches an external cloud client from a webpack ES module bundle", () => {
    const app = installedApp();
    writeFileSync(
      join(app, "entry.mjs"),
      `
      import { separateCopyMessages } from "@anthropic-ai/bedrock-sdk";
      import * as middleware from "@revenium/middleware/anthropic/index.js";
      ${REPORT_WHETHER_CLOUD_CLIENT_IS_PATCHED}
    `,
    );
    writeFileSync(
      join(app, "build.cjs"),
      `
      const webpack = require(${JSON.stringify(join(ROOT, "node_modules/webpack"))});
      webpack(
        {
          mode: "production",
          target: "node",
          context: __dirname,
          entry: "./entry.mjs",
          experiments: { outputModule: true },
          externalsType: "module",
          externals: { "@anthropic-ai/bedrock-sdk": "@anthropic-ai/bedrock-sdk" },
          output: {
            path: __dirname,
            filename: "bundle.mjs",
            module: true,
            library: { type: "module" },
          },
        },
        (error, stats) => {
          if (error || stats.hasErrors()) {
            console.error(error || stats.toString());
            process.exit(1);
          }
        },
      );
    `,
    );

    try {
      runNode(app, ["build.cjs"]);

      expect(runNode(app, ["bundle.mjs"])).toContain("RESULT true");
    } finally {
      rmSync(app, { recursive: true, force: true });
    }
  });

  it("patches a cloud client when the bundler's require cannot load it", () => {
    const app = installedApp();
    writeFileSync(
      join(app, "entry.mjs"),
      `
      globalThis.require = (name) => {
        throw new Error('Dynamic require of "' + name + '" is not supported');
      };
      const { separateCopyMessages } = await import("@anthropic-ai/bedrock-sdk");
      const middleware = await import("@revenium/middleware/anthropic/index.js");
      ${REPORT_WHETHER_CLOUD_CLIENT_IS_PATCHED}
    `,
    );

    try {
      expect(runNode(app, ["entry.mjs"])).toContain("RESULT true");
    } finally {
      rmSync(app, { recursive: true, force: true });
    }
  });
});
