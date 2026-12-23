#!/usr/bin/env node
// Copyright (c) 2026-present Cambria Research and contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Unit and integration test suite for `bitcafe/brand/apply.mjs`:
 * - Rule engine helpers (`brandEnabled`, `rewritePreservingBraces`, `brandLocaleObject`, `brandSourceText`)
 * - Temp-copy full tree pass: touchpoints, JSON validity, binary asset parity, idempotency, drift fail-closed
 * - TypeScript + Vite build compilation on the branded temp copy
 * - `--check` output verifier: passes clean output and fails closed on every forbidden leak class
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_REPO_ROOT,
  RULES,
  applyBrand,
  brandEnabled,
  brandLocaleObject,
  brandSourceText,
  checkBuildOutput,
  rewritePreservingBraces,
} from "./apply.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "apply.mjs");

function copyRepoSourceTree(srcRoot, dstRoot) {
  const skipNames = new Set(["node_modules", ".git", "dist", "build", ".turbo", ".react-router", ".cache"]);
  const copyRecursive = (src, dst) => {
    const stat = fs.lstatSync(src);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      const base = path.basename(src);
      if (skipNames.has(base)) return;
      fs.mkdirSync(dst, { recursive: true });
      for (const entry of fs.readdirSync(src)) {
        copyRecursive(path.join(src, entry), path.join(dst, entry));
      }
      return;
    }
    if (stat.isFile()) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
  };

  for (const top of [
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "turbo.json",
    ".npmrc",
    "apps/web",
    "apps/space",
    "apps/admin",
    "packages",
    "bitcafe/brand",
  ]) {
    const s = path.join(srcRoot, top);
    if (fs.existsSync(s)) {
      copyRecursive(s, path.join(dstRoot, top));
    }
  }
}

function walkJsonFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJsonFiles(full, out);
    else if (entry.name.endsWith(".json") || entry.name.endsWith(".webmanifest")) out.push(full);
  }
  return out;
}

test("brandEnabled honors BITCAFE_BRAND toggle", () => {
  assert.equal(brandEnabled({}), true);
  assert.equal(brandEnabled({ BITCAFE_BRAND: "1" }), true);
  assert.equal(brandEnabled({ BITCAFE_BRAND: "0" }), false);
  assert.equal(brandEnabled({ BITCAFE_BRAND: "off" }), false);
  assert.equal(brandEnabled({ BITCAFE_BRAND: "FALSE" }), false);
});

test("rewritePreservingBraces rewrites plain text while preserving ICU / interpolation braces", () => {
  const compiled = [
    { re: /plane\.so\b/g, replacement: "bitcafe.si" },
    { re: /(?<![A-Za-z0-9_@/.$-])Plane(?![A-Za-z0-9_])/g, replacement: "Bitcafe" },
  ];
  assert.equal(
    rewritePreservingBraces(
      "{app} is requesting access to your Plane workspace ({Plane}) in {days, plural, one {# day} other {# days}} at plane.so.",
      compiled
    ),
    "{app} is requesting access to your Bitcafe workspace ({Plane}) in {days, plural, one {# day} other {# days}} at bitcafe.si."
  );
});

test("brandLocaleObject rewrites values only and clears GitHub star / Powered by Plane keys", () => {
  const compiled = [
    { re: /Plane Pages\b/g, replacement: "Bitcafe" },
    { re: /(?<![A-Za-z0-9_@/.$-])Plane(?![A-Za-z0-9_])/g, replacement: "Bitcafe" },
  ];
  const input = {
    home: {
      star_us_on_github: "Star us on GitHub",
      new_at_plane: { title: "New at Plane" },
    },
    powered_by_plane_pages: "Powered by Plane Pages",
    consent: "{app} wants access to Plane",
  };
  const out = brandLocaleObject(input, compiled, RULES.i18n.exactKeyValues);
  assert.equal(out.home.star_us_on_github, "");
  assert.equal(out.powered_by_plane_pages, "");
  assert.equal(out.home.new_at_plane.title, "New at Bitcafe");
  assert.equal(out.consent, "{app} wants access to Bitcafe");
  assert.ok("new_at_plane" in out.home);
  assert.ok("powered_by_plane_pages" in out);
});

test("brandSourceText skips comments, imports, and identifiers while renaming UI strings", () => {
  const rules = RULES.sourceLineRules.map((r) => ({
    id: r.id,
    re: new RegExp(r.find, "g"),
    replacement: r.replace.replaceAll("${name}", RULES.brand.name),
  }));
  const sample = [
    "// Plane comment stays untouched",
    "/* Plane block comment",
    " * PlaneSoftware comment */",
    'import { PlaneLogo } from "@plane/blocks/icons";',
    'const key = "plane_tab_prefs";',
    'const cls = "plane-ui-header";',
    'const title = "Welcome back to Plane.";',
    "const jsx = <h1>Manage your Plane instance</h1>;",
  ].join("\n");
  const [out, count] = brandSourceText(sample, rules);
  assert.equal(count, 2);
  assert.match(out, /\/\/ Plane comment stays untouched/);
  assert.match(out, /import \{ PlaneLogo \} from "@plane\/blocks\/icons";/);
  assert.match(out, /"plane_tab_prefs"/);
  assert.match(out, /"plane-ui-header"/);
  assert.match(out, /"Welcome back to Bitcafe\."/);
  assert.match(out, /<h1>Manage your Bitcafe instance<\/h1>/);
});

test("temp copy: applyBrand is idempotent, produces valid JSON & TSX, compiles with Vite/esbuild, and fails closed on drift", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "plane-brand-test-"));
  try {
    copyRepoSourceTree(DEFAULT_REPO_ROOT, tmpDir);

    // First pass applies changes
    const first = applyBrand(tmpDir);
    assert.equal(first.skipped, false);
    assert.ok(first.filesChanged > 20, `expected >20 source/manifest updates, got ${first.filesChanged}`);
    assert.ok(first.localesUpdated > 20, `expected >20 locale updates, got ${first.localesUpdated}`);
    assert.ok(first.assetsCopied > 10, `expected >10 copied assets, got ${first.assetsCopied}`);

    // Second pass is strictly idempotent (0 mutations)
    const second = applyBrand(tmpDir);
    assert.deepEqual(second, {
      skipped: false,
      filesChanged: 0,
      assetsCopied: 0,
      localesUpdated: 0,
    });

    // Verify specific whitelabel touchpoints
    const starLink = fs.readFileSync(
      path.join(tmpDir, "apps/web/app/(all)/[workspaceSlug]/(projects)/star-us-link.tsx"),
      "utf8"
    );
    assert.match(starLink, /return null;/);
    assert.doesNotMatch(starLink, /makeplane/);

    const helpRoot = fs.readFileSync(
      path.join(tmpDir, "apps/web/components/workspace/sidebar/help-section/root.tsx"),
      "utf8"
    );
    assert.match(helpRoot, /keyboard_shortcuts/);
    assert.doesNotMatch(helpRoot, /plane\.so|TALK_TO_SALES_URL|ProductUpdatesModal|Forum/);

    const powerKHelp = fs.readFileSync(
      path.join(tmpDir, "apps/web/components/power-k/config/help-commands.ts"),
      "utf8"
    );
    assert.match(powerKHelp, /open_keyboard_shortcuts/);
    assert.doesNotMatch(powerKHelp, /plane\.so|github\.com\/makeplane/);

    for (const rel of ["apps/web/app/root.tsx", "apps/space/app/root.tsx", "apps/admin/app/root.tsx"]) {
      const rootTsx = fs.readFileSync(path.join(tmpDir, rel), "utf8");
      assert.match(rootTsx, /const APP_TITLE = "Bitcafe";/, rel);
      assert.match(rootTsx, /<meta name="application-name" content="Bitcafe" \/>/, rel);
      assert.doesNotMatch(rootTsx, /plane\.so|planepowers/, rel);
    }

    // Verify every JSON & webmanifest file parses cleanly and English strings are branded
    for (const jf of walkJsonFiles(path.join(tmpDir, "packages/i18n/src/locales"))) {
      JSON.parse(fs.readFileSync(jf, "utf8"));
    }
    const enHome = JSON.parse(fs.readFileSync(path.join(tmpDir, "packages/i18n/src/locales/en/home.json"), "utf8"));
    assert.equal(enHome.home.star_us_on_github, "");
    assert.equal(enHome.home.new_at_plane.title, "New at Bitcafe");

    const enCommon = JSON.parse(fs.readFileSync(path.join(tmpDir, "packages/i18n/src/locales/en/common.json"), "utf8"));
    assert.equal(enCommon.powered_by_plane_pages, "");

    for (const relManifest of RULES.manifests) {
      const m = JSON.parse(fs.readFileSync(path.join(tmpDir, relManifest), "utf8"));
      assert.equal(m.name, "Bitcafe", relManifest);
      assert.equal(m.short_name, "Bitcafe", relManifest);
    }

    // Verify copied binary assets match bitcafe/brand/assets byte-for-byte
    for (const [srcRel, targets] of Object.entries(RULES.assets)) {
      const expected = fs.readFileSync(path.join(HERE, srcRel));
      for (const targetRel of targets) {
        const actual = fs.readFileSync(path.join(tmpDir, targetRel));
        assert.ok(actual.equals(expected), `asset mismatch at ${targetRel}`);
      }
    }

    // Compile all overridden and rule-modified TypeScript/TSX modules through Vite's transform
    // and run a real Vite production bundle build on the branded temp copy.
    const rootNodeModules = path.join(DEFAULT_REPO_ROOT, "node_modules");
    const pnpmDir = path.join(rootNodeModules, ".pnpm");
    if (fs.existsSync(pnpmDir)) {
      fs.symlinkSync(rootNodeModules, path.join(tmpDir, "node_modules"), "dir");
      const subDirs = [
        "apps/web",
        "apps/space",
        "apps/admin",
        ...fs.readdirSync(path.join(DEFAULT_REPO_ROOT, "packages")).map((p) => `packages/${p}`),
      ];
      for (const sub of subDirs) {
        const subNm = path.join(DEFAULT_REPO_ROOT, sub, "node_modules");
        if (fs.existsSync(subNm) && fs.existsSync(path.join(tmpDir, sub))) {
          fs.symlinkSync(subNm, path.join(tmpDir, sub, "node_modules"), "dir");
        }
      }
      const vitePkg = fs.readdirSync(pnpmDir).find((d) => d.startsWith("vite@"));
      if (vitePkg) {
        const viteEntry = path.join(pnpmDir, vitePkg, "node_modules/vite/dist/node/index.js");
        const viteOut = path.join(tmpDir, ".vite-brand-bundle");
        const entryFile = path.join(tmpDir, "brand-entry.tsx");
        fs.writeFileSync(
          entryFile,
          [
            'export { StarUsOnGitHubLink } from "./apps/web/app/(all)/[workspaceSlug]/(projects)/star-us-link";',
            'export { PoweredBy } from "./apps/space/components/common/powered-by";',
            'export { ProductUpdatesFooter } from "./apps/web/components/global/product-updates/footer";',
            'export { PlaneLogo } from "./packages/blocks/src/icons/brand/plane-logo";',
            'export { PlaneLockup } from "./packages/blocks/src/icons/brand/plane-lockup";',
            'export { LogoSpinner } from "./apps/web/components/common/logo-spinner";',
            'export * from "./packages/constants/src/metadata";',
            'export * from "./packages/constants/src/endpoints";',
            'export * from "./packages/constants/src/settings/docs";',
          ].join("\n"),
          "utf8"
        );
        const checkScript = `
          import * as fs from "node:fs";
          import * as path from "node:path";
          import { build, transformWithOxc } from ${JSON.stringify(viteEntry)};
          const root = process.argv[1];
          const outDir = process.argv[2];
          const rules = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(HERE, "rules.json"))}, "utf8"));
          const files = new Set([
            ...rules.overrides.map((o) => o.file),
            ...rules.fileRules.map((r) => r.file),
          ]);
          for (const rel of files) {
            const abs = path.join(root, rel);
            const code = fs.readFileSync(abs, "utf8");
            const res = await transformWithOxc(code, abs, {
              lang: rel.endsWith(".tsx") ? "tsx" : "ts",
              jsx: { runtime: "automatic" },
              target: "es2022",
              tsconfigRaw: { compilerOptions: { jsx: "react-jsx" } },
            });
            if (!res.code) throw new Error("Empty transform output for " + rel);
          }
          await build({
            root,
            logLevel: "silent",
            build: {
              outDir,
              emptyOutDir: true,
              lib: { entry: path.join(root, "brand-entry.tsx"), formats: ["es"], fileName: () => "bundle.js" },
              rollupOptions: { external: ["react", "react/jsx-runtime"] },
            },
          });
        `;
        execFileSync(process.execPath, ["--input-type=module", "-e", checkScript, tmpDir, viteOut], {
          stdio: "pipe",
        });
        const bundleCheck = checkBuildOutput([viteOut]);
        assert.equal(bundleCheck.filesScanned, 1);
        assert.deepEqual(bundleCheck.violations, []);
      }
    }

    // Drift detection: mutating an upstream file to neither pre- nor post-state fails closed
    const brokenPageTitle = path.join(tmpDir, "apps/web/components/core/page-title.tsx");
    fs.writeFileSync(brokenPageTitle, "export function PageHead() { return null; }\n", "utf8");
    assert.throws(() => applyBrand(tmpDir), /web-page-head-fallback/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("checkBuildOutput (--check) passes clean bundle and catches every forbidden leak class", () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "plane-brand-check-"));
  try {
    fs.mkdirSync(path.join(outDir, "assets"), { recursive: true });
    fs.writeFileSync(
      path.join(outDir, "index.html"),
      '<!doctype html><html><head><meta name="application-name" content="Bitcafe"><title>Bitcafe</title></head><body></body></html>',
      "utf8"
    );
    fs.writeFileSync(
      path.join(outDir, "manifest.json"),
      JSON.stringify({ name: "Bitcafe", short_name: "Bitcafe" }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(outDir, "site.webmanifest.json"),
      JSON.stringify({ name: "Bitcafe", short_name: "Bitcafe" }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(outDir, "assets/app.js"),
      '/* Copyright (c) 2023-present Plane Software, Inc. */\nconst app = "Bitcafe"; const cls = "plane-ui-header";\n',
      "utf8"
    );

    const clean = checkBuildOutput([outDir]);
    assert.equal(clean.filesScanned, 4);
    assert.deepEqual(clean.violations, []);

    // CLI exits 0 on clean dir
    execFileSync(process.execPath, [CLI, "--check", outDir], { stdio: "pipe" });

    const leakSamples = [
      ["star-on-github", 'const x = "Star on GitHub";'],
      ["star-on-github", 'const x = "Star us on GitHub";'],
      ["makeplane", 'const u = "https://github.com/makeplane/plane";'],
      ["plane-domain", 'const u = "https://docs.plane.so/intro";'],
      ["plane-domain", 'const u = "https://forum.plane.so";'],
      ["powered-by-plane", 'const s = "Powered by Plane Pages";'],
      ["visible-plane", 'const s = "Welcome back to Plane";'],
    ];

    for (const [expectedRule, content] of leakSamples) {
      fs.writeFileSync(path.join(outDir, "assets/leak.js"), content, "utf8");
      const res = checkBuildOutput([outDir]);
      assert.ok(
        res.violations.some((v) => v.rule === expectedRule),
        `expected violation ${expectedRule} for ${content}, got ${JSON.stringify(res.violations)}`
      );
      assert.throws(
        () => execFileSync(process.execPath, [CLI, "--check", outDir], { stdio: "pipe" }),
        /Command failed/
      );
    }
    fs.rmSync(path.join(outDir, "assets/leak.js"));

    // HTML title / application-name checks
    fs.writeFileSync(
      path.join(outDir, "index.html"),
      '<!doctype html><html><head><meta name="application-name" content="Plane"><title>Plane</title></head></html>',
      "utf8"
    );
    const badHtml = checkBuildOutput([outDir]);
    assert.ok(badHtml.violations.some((v) => v.rule === "title-plane"));
    assert.ok(badHtml.violations.some((v) => v.rule === "app-name-plane"));
    assert.ok(badHtml.violations.some((v) => v.rule === "expect-bitcafe-title"));
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});
