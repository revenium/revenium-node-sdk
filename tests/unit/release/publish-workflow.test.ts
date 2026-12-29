import { createHash } from "crypto";
import { spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const ROOT = join(__dirname, "../../..");
const WORKFLOW = readFileSync(join(ROOT, ".github/workflows/publish.yml"), "utf8");
const EICAR_SHA256 = "275a021bbfb6489e54d471899f7db9d1663fc695ec2fe2a2c4538aabf651fd0f";

const indentOf = (line: string): number => line.length - line.trimStart().length;

function blockAfter(lines: string[], start: number): string[] {
  const parentIndent = indentOf(lines[start]);
  const end = lines.findIndex(
    (line, index) => index > start && line.trim() !== "" && indentOf(line) <= parentIndent,
  );
  return lines.slice(start + 1, end === -1 ? undefined : end);
}

function jobBlock(job: string): string {
  const lines = WORKFLOW.split("\n");
  const start = lines.indexOf(`  ${job}:`);
  expect(start).toBeGreaterThan(-1);
  return blockAfter(lines, start).join("\n");
}

function stepScript(stepName: string): string {
  const lines = WORKFLOW.split("\n");
  const start = lines.findIndex((line) => line.trim() === `- name: ${stepName}`);
  expect(start).toBeGreaterThan(-1);
  const step = blockAfter(lines, start);
  const runLine = step.findIndex((line) => line.trim().startsWith("run: "));
  const inlineScript = step[runLine].trim().slice("run: ".length);
  if (inlineScript !== "|") {
    return inlineScript;
  }
  const body = blockAfter(step, runLine).filter((line) => line.trim() !== "");
  const bodyIndent = Math.min(...body.map(indentOf));
  return body.map((line) => line.slice(bodyIndent)).join("\n");
}

function runStep(stepName: string, cwd: string, env: Record<string, string> = {}) {
  return spawnSync(
    "bash",
    ["--noprofile", "--norc", "-eo", "pipefail", "-c", stepScript(stepName)],
    { cwd, env: { ...process.env, ...env }, encoding: "utf8" },
  );
}

const workspaces: string[] = [];

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "revenium-publish-workflow-"));
  workspaces.push(dir);
  return dir;
}

afterEach(() => {
  workspaces.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

describe("publish workflow: tag gate", () => {
  const TAG_GATE = "Require the tag to match the package version and to be on main";

  function git(cwd: string, ...args: string[]): string {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    expect(result.status).toBe(0);
    return result.stdout.trim();
  }

  function repositoryWithReleaseOnMain(): { dir: string; offMainCommit: string } {
    const dir = workspace();
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "user.email", "release@example.com");
    git(dir, "config", "user.name", "Release");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "2.4.0" }));
    git(dir, "add", "package.json");
    git(dir, "commit", "-q", "-m", "release");
    git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(dir, "checkout", "-q", "-b", "unmerged");
    git(dir, "commit", "-q", "--allow-empty", "-m", "unmerged");
    const offMainCommit = git(dir, "rev-parse", "HEAD");
    git(dir, "checkout", "-q", "main");
    return { dir, offMainCommit };
  }

  it("passes a tag that names the package version on a commit of main", () => {
    const { dir } = repositoryWithReleaseOnMain();

    expect(runStep(TAG_GATE, dir, { GITHUB_REF_NAME: "v2.4.0" }).status).toBe(0);
  });

  it("refuses a tag that does not match the package version", () => {
    const { dir } = repositoryWithReleaseOnMain();

    const result = runStep(TAG_GATE, dir, { GITHUB_REF_NAME: "v2.4.1" });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("does not match version 2.4.0");
  });

  it("refuses a matching tag on a commit that is not on main", () => {
    const { dir, offMainCommit } = repositoryWithReleaseOnMain();
    git(dir, "checkout", "-q", "--detach", offMainCommit);

    const result = runStep(TAG_GATE, dir, { GITHUB_REF_NAME: "v2.4.0" });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("not on main");
  });
});

describe("publish workflow: runtime dependency gate", () => {
  const DEPENDENCY_GATE =
    "Require no runtime dependencies, since the scan covers only the package and the lockfile";

  function packageDirectory(manifest: object): string {
    const dir = workspace();
    writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
    return dir;
  }

  it("passes the package as it is today", () => {
    expect(runStep(DEPENDENCY_GATE, ROOT).status).toBe(0);
  });

  it("passes development and optional peer dependencies, which npm does not install for customers", () => {
    const dir = packageDirectory({
      devDependencies: { jest: "^30.2.0" },
      peerDependencies: { openai: "*" },
      peerDependenciesMeta: { openai: { optional: true } },
    });

    expect(runStep(DEPENDENCY_GATE, dir).status).toBe(0);
  });

  it("refuses a required peer dependency, which npm installs for customers", () => {
    const dir = packageDirectory({
      peerDependencies: { openai: "*", "@google/genai": "*" },
      peerDependenciesMeta: { "@google/genai": { optional: true } },
    });

    const result = runStep(DEPENDENCY_GATE, dir);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      "required peer dependencies that npm installs for customers: openai\n",
    );
  });

  it.each([["dependencies"], ["optionalDependencies"]])(
    "refuses a package that declares %s",
    (field) => {
      const dir = packageDirectory({ [field]: { "left-pad": "1.3.0" } });

      const result = runStep(DEPENDENCY_GATE, dir);

      expect(result.status).toBe(1);
      expect(result.stdout).toContain("runtime dependencies");
    },
  );
});

describe("publish workflow: EICAR rehearsal", () => {
  it("packs the standard EICAR anti-virus test file", () => {
    const dir = workspace();
    mkdirSync(join(dir, "dist"));

    expect(runStep("Add the EICAR test file", dir).status).toBe(0);

    const eicar = readFileSync(join(dir, "dist/eicar.com"));
    expect(eicar.length).toBe(68);
    expect(createHash("sha256").update(eicar).digest("hex")).toBe(EICAR_SHA256);
  });

  it("adds the file only when a manual run asks for it, before the package is packed", () => {
    expect(WORKFLOW).toMatch(/- name: Add the EICAR test file\n\s+if: inputs\.inject_eicar\n/);
    expect(WORKFLOW.indexOf("- name: Add the EICAR test file")).toBeLessThan(
      WORKFLOW.indexOf("- name: Pack the package"),
    );
  });
});

describe("publish workflow: scanned checksum gate", () => {
  const CHECKSUM_GATE = "Require the package to have the checksum that was scanned";
  const PACKAGE = "revenium-middleware-2.4.0.tgz";

  const sha256Of = (content: string): string => createHash("sha256").update(content).digest("hex");

  function cleanReport(files: Array<{ path: string; content: string }>) {
    return {
      verdict: "clean",
      scannedAt: "2026-12-28T11:47:52Z",
      files: files.map(({ path, content }) => ({
        path,
        size: Buffer.byteLength(content),
        sha256: sha256Of(content),
      })),
      clamav: {
        result: "clean",
        version: "1.5.5",
        definitions: { version: "28224", date: "2026-12-28T06:25:39Z" },
        findings: [],
      },
      osvScanner: {
        result: "clean",
        version: "2.8.1",
        lockfiles: [{ path: "package-lock.json", packages: 412, malicious: [] }],
      },
    };
  }

  function publishWorkspace(packageContent: string, report: object): string {
    const dir = workspace();
    mkdirSync(join(dir, "release"));
    mkdirSync(join(dir, "scan-report"));
    writeFileSync(join(dir, "release", PACKAGE), packageContent);
    writeFileSync(join(dir, "scan-report/report.json"), JSON.stringify(report));
    return dir;
  }

  it("lets through the package the scan recorded as clean", () => {
    const dir = publishWorkspace("scanned", cleanReport([{ path: PACKAGE, content: "scanned" }]));

    const result = runStep(CHECKSUM_GATE, dir);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`${sha256Of("scanned")} matches the scan report`);
  });

  it("refuses a package whose scan found a threat", () => {
    const threat = {
      ...cleanReport([{ path: PACKAGE, content: "scanned" }]),
      verdict: "threat",
    };
    const dir = publishWorkspace("scanned", threat);

    expect(runStep(CHECKSUM_GATE, dir).status).toBe(1);
  });

  it("refuses a package whose scan could not complete", () => {
    const dir = publishWorkspace("scanned", {
      verdict: "error",
      error: "the ClamAV definitions could not be updated.",
    });

    expect(runStep(CHECKSUM_GATE, dir).status).toBe(1);
  });

  it("refuses a package other than the one that was scanned", () => {
    const dir = publishWorkspace("rebuilt", cleanReport([{ path: PACKAGE, content: "scanned" }]));

    const result = runStep(CHECKSUM_GATE, dir);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("is not the one clean file recorded in the scan report");
  });

  it("refuses a scan that covered more files than the package", () => {
    const dir = publishWorkspace(
      "scanned",
      cleanReport([
        { path: PACKAGE, content: "scanned" },
        { path: "extra.tgz", content: "extra" },
      ]),
    );

    expect(runStep(CHECKSUM_GATE, dir).status).toBe(1);
  });
});

describe("publish workflow: release route", () => {
  it("scans the packed package and the lockfile after the build", () => {
    const scan = jobBlock("scan");

    expect(scan).toContain("needs: build");
    expect(scan).toMatch(
      /uses: revenium\/\.github\/malware-scan@[0-9a-f]{40}\n\s+with:\n\s+path: release\n\s+lockfiles: package-lock\.json\n/,
    );
  });

  it("publishes only a pushed tag of the public repository, after the scan, from the scanned artifact", () => {
    const publish = jobBlock("publish");

    expect(publish).toContain("needs: scan");
    expect(publish).toContain("github.event_name == 'push' && github.ref_type == 'tag'");
    expect(publish).toContain("github.repository == 'revenium/revenium-node-sdk'");
    expect(publish).toContain("name: npm\n");
    expect(publish).toMatch(
      /- name: Require the package to have the checksum that was scanned[\s\S]*npm publish/,
    );
    expect(publish).toContain("npm publish --ignore-scripts --access public ./release/*.tgz");
  });

  it("authenticates to npm with the workflow identity and no stored token", () => {
    expect(jobBlock("publish")).toMatch(/permissions:\n\s+id-token: write\n/);
    expect(WORKFLOW).not.toContain("secrets.");
    expect(WORKFLOW).not.toContain("NODE_AUTH_TOKEN");
  });

  it("attaches the scan report to the GitHub release of the published version", () => {
    const release = jobBlock("release");

    expect(release).toContain("needs: publish");
    expect(release).toContain("name: malware-scan-report");
  });
});

describe("publish workflow: scan report attachment", () => {
  const ATTACH_REPORT =
    "Attach the scan report to the release, creating the release when the tag has none";

  function ghCalls(releaseExists: boolean): string[] {
    const dir = workspace();
    mkdirSync(join(dir, "bin"));
    writeFileSync(
      join(dir, "bin/gh"),
      '#!/bin/bash\necho "$*" >> "$GH_CALLS"\n[ "$1 $2" != "release view" ] || exit "$GH_VIEW_STATUS"\n',
      { mode: 0o755 },
    );
    const calls = join(dir, "gh-calls");

    const result = runStep(ATTACH_REPORT, dir, {
      GITHUB_REF_NAME: "v2.4.0",
      GH_CALLS: calls,
      GH_VIEW_STATUS: releaseExists ? "0" : "1",
      PATH: `${join(dir, "bin")}:${process.env.PATH}`,
    });

    expect(result.status).toBe(0);
    return readFileSync(calls, "utf8").trim().split("\n");
  }

  it("creates the release with the report when the tag has no release", () => {
    const [, create] = ghCalls(false);

    expect(create).toMatch(/^release create v2\.4\.0 scan-report\/report\.json --verify-tag /);
  });

  it("adds the report to the release the tag already has, so a rerun does not fail", () => {
    expect(ghCalls(true)).toEqual([
      "release view v2.4.0",
      "release upload v2.4.0 scan-report/report.json --clobber",
    ]);
  });
});
