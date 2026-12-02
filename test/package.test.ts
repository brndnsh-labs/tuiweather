import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import packageJson from "../package.json";

interface PackMetadata {
  filename: string;
  files: Array<{ path: string }>;
  name: string;
}

const ROOT = join(import.meta.dir, "..");

test("the packed artifact contains only the supported product surface and can execute", async () => {
  const work = mkdtempSync(join(tmpdir(), "tuiweather-package-"));
  try {
    execFileSync("bun", ["run", "build"], { cwd: ROOT, stdio: "pipe" });
    const pack = Bun.spawnSync(
      ["npm", "pack", "--json", "--pack-destination", work, "--cache", join(work, "npm-cache")],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    if (pack.exitCode !== 0) {
      throw new Error(`npm pack failed: ${pack.stderr.toString()}`);
    }
    const parsed = JSON.parse(pack.stdout.toString()) as
      | PackMetadata[]
      | Record<string, PackMetadata>;
    const metadata = Array.isArray(parsed) ? parsed[0] : parsed.tuiweather;
    if (metadata === undefined) throw new Error("npm pack did not return package metadata");

    expect(metadata.name).toBe("tuiweather");
    const files = metadata.files.map((entry) => entry.path);
    for (const expected of [
      "LICENSE",
      "README.md",
      "bin/tuiweather.js",
      "dist/index.js",
      "package.json",
    ]) {
      expect(files).toContain(expected);
    }
    for (const excluded of [".github/", "docs/", "scripts/", "src/", "test/", "AGENTS.md"]) {
      expect(files.some((path) => path.startsWith(excluded))).toBe(false);
    }

    const unpacked = join(work, "unpacked");
    mkdirSync(unpacked);
    execFileSync("tar", ["-xzf", join(work, metadata.filename), "-C", unpacked]);
    const packageRoot = join(unpacked, "package");
    const versionOutputPath = join(work, "version-output.txt");
    const versionOutputFd = openSync(versionOutputPath, "w");
    try {
      execFileSync("node", [join(packageRoot, "bin", "tuiweather.js"), "--version"], {
        cwd: packageRoot,
        stdio: ["ignore", versionOutputFd, "pipe"],
      });
    } finally {
      closeSync(versionOutputFd);
    }
    expect(readFileSync(versionOutputPath, "utf8").trim()).toBe(
      `tuiweather ${packageJson.version}`,
    );

    const eagerQueue = ["dist/index.js"];
    const eagerChunks = new Set<string>();
    while (eagerQueue.length > 0) {
      const rel = eagerQueue.shift();
      if (!rel || eagerChunks.has(rel)) continue;
      eagerChunks.add(rel);
      const code = readFileSync(join(packageRoot, rel), "utf8");
      for (const match of code.matchAll(
        /(?:^|[;\s}])(?:import|export)\s+(?:[^"']*?\s+from\s*)?["'](\.\/[^"']+\.js)["']/g,
      )) {
        const target = match[1]?.slice(2);
        if (target) eagerQueue.push(`dist/${target}`);
      }
    }
    expect(eagerChunks.size).toBeGreaterThanOrEqual(1);
    for (const chunk of eagerChunks) {
      const code = readFileSync(join(packageRoot, chunk), "utf8");
      expect(code).not.toContain("react-reconciler");
      expect(code).not.toContain("createCliRenderer");
      expect(code).not.toContain("AppearanceApp");
      expect(code).not.toContain("resolveTerminalAppearance");
      expect(code).not.toContain("appStore");
      expect(code).not.toContain("react-devtools-core");
    }

    const distJsFiles = files.filter((path) => path.startsWith("dist/") && path.endsWith(".js"));
    expect(distJsFiles.length).toBeGreaterThan(1);
    for (const distFile of distJsFiles) {
      const content = readFileSync(join(packageRoot, distFile), "utf8");
      // @opentui/react inlines its package.json metadata (peerDependencies/devDependencies);
      // verify no react-devtools-core code, warning, or loader remains in any chunk.
      const withoutPkgMeta = content.replaceAll(
        /"react-devtools-core":(?:"[^"]+"|\{optional:(?:!0|true)\})/g,
        "",
      );
      expect(withoutPkgMeta).not.toContain("react-devtools-core");
      expect(content).not.toContain("connectToDevTools");
      expect(content).not.toContain("__REACT_DEVTOOLS_COMPONENT_FILTERS__");
      expect(content).not.toContain("react.development.js");
      expect(content).not.toContain("react-reconciler.development.js");
      expect(content).not.toContain("Maximum update depth exceeded");
    }

    const bin = await Bun.file(join(ROOT, "bin", "tuiweather.js")).text();
    expect(bin.startsWith("#!/usr/bin/env node")).toBe(true);
    expect(bin.includes("--experimental-ffi")).toBe(true);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}, 30_000);
