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

    // Obsidian theme: tokens imported in all three apps, theme sync mounted client-side, dark by default
    assert.match(
      fs.readFileSync(path.join(tmpDir, "apps/web/styles/globals.css"), "utf8"),
      /@import "\.\.\/bitcafe\/theme\.css";/
    );
    for (const app of ["space", "admin"]) {
      assert.match(
        fs.readFileSync(path.join(tmpDir, `apps/${app}/styles/globals.css`), "utf8"),
        /@import "\.\/bitcafe-theme\.css";/
      );
      assert.ok(fs.existsSync(path.join(tmpDir, `apps/${app}/styles/bitcafe-theme.css`)), app);
    }
    assert.match(
      fs.readFileSync(path.join(tmpDir, "apps/web/app/entry.client.tsx"), "utf8"),
      /^import "@\/bitcafe\/theme-sync";$/m
    );
    assert.match(fs.readFileSync(path.join(tmpDir, "apps/web/app/root.tsx"), "utf8"), /defaultTheme="dark">/);

    // Single shell: no top bar and no gutters, T3 kept mounted beside the workspace Outlet, menu in the sidebar footer
    const contentWrapper = fs.readFileSync(
      path.join(tmpDir, "apps/web/components/workspace/content-wrapper.tsx"),
      "utf8"
    );
    assert.doesNotMatch(contentWrapper, /TopNavigationRoot/);
    assert.doesNotMatch(contentWrapper, /pr-2 pb-2 pl-2/);
    assert.match(contentWrapper, /\{children\}/);
    const workspaceLayout = fs.readFileSync(
      path.join(tmpDir, "apps/web/app/(all)/[workspaceSlug]/(projects)/layout.tsx"),
      "utf8"
    );
    assert.match(workspaceLayout, /^import \{ BitcafeAgentsFrame \} from "@\/bitcafe\/agents-frame";$/m);
    assert.match(workspaceLayout, /^( *)<Outlet \/>\n\1<BitcafeAgentsFrame \/>\n *<\/main>/m);
    assert.doesNotMatch(workspaceLayout, /rounded-lg border/);
    assert.equal(workspaceLayout.match(/<BitcafeAgentsFrame \/>/g).length, 1, "mounted once");
    assert.match(
      fs.readFileSync(path.join(tmpDir, "apps/web/bitcafe/agents.tsx"), "utf8"),
      /^const KEPT_MOUNTED = true;$/m,
      "branded: the layout's frame is the only one"
    );
    const sidebarWrapper = fs.readFileSync(
      path.join(tmpDir, "apps/web/components/sidebar/sidebar-wrapper.tsx"),
      "utf8"
    );
    assert.match(sidebarWrapper, /^import \{ BitcafeBottomMenu \} from "@\/bitcafe\/bottom-menu";$/m);
    assert.match(
      sidebarWrapper,
      /border-t border-subtle bg-surface-1 p-2">\n *<BitcafeBottomMenu \/>\n *<\/div>\n *<\/div>/
    );
    assert.doesNotMatch(sidebarWrapper, /WorkspaceEditionBadge|edition-badge/);
    // the sidebar title is the Bitcafe mark, not "Projects"; Stickies and Drafts are hidden, Workspace (Views/Analytics) stays
    assert.match(sidebarWrapper, /^import \{ BitcafeSidebarBrand \} from "@\/bitcafe\/sidebar";$/m);
    assert.match(sidebarWrapper, /\{title === "Projects" \? <BitcafeSidebarBrand \/> : <span [^>]*>\{title\}<\/span>\}/);
    assert.equal(sidebarWrapper.match(/<BitcafeSidebarBrand \/>/g).length, 1, "swapped once");
    const menuItems = fs.readFileSync(
      path.join(tmpDir, "apps/web/components/workspace/sidebar/sidebar-menu-items.tsx"),
      "utf8"
    );
    assert.match(menuItems, /personalItems\.filter\(\(i\) => i\.key !== "stickies" && i\.key !== "drafts"\)/);
    assert.match(menuItems, /<Collapsible[\s\S]*sortedNavigationItems\.map/);
    assert.match(menuItems, /<BitcafeSidebarItems \/>[\s\S]*filteredStaticNavigationItems\.map/);
    // the app rail stays off: its provider is mounted without isEnabled, which defaults to false
    assert.match(
      fs.readFileSync(path.join(tmpDir, "apps/web/app/(all)/[workspaceSlug]/layout.tsx"), "utf8"),
      /<AppRailVisibilityProvider>/
    );
    assert.match(
      fs.readFileSync(path.join(tmpDir, "apps/web/lib/app-rail/provider.tsx"), "utf8"),
      /isEnabled = false,/
    );
    const logo = fs.readFileSync(path.join(tmpDir, "packages/blocks/src/icons/brand/plane-logo.tsx"), "utf8");
    assert.match(logo, /fill="#131417" stroke="#2f333d"/);
    assert.match(logo, /fill="#5e81f4"/);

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
            ...rules.fileRules.map((r) => r.file).filter((f) => /\\.[cm]?[jt]sx?$/.test(f)),
          ]);
          for (const rel of files) {
            const abs = path.join(root, rel);
            const code = fs.readFileSync(abs, "utf8");
            const res = await transformWithOxc(code, path.join(root, "__check__", path.basename(rel)), {
              lang: rel.endsWith(".tsx") ? "tsx" : "ts",
              jsx: { runtime: "automatic" },
              target: "es2022",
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

const tokens = (block) =>
  Object.fromEntries([...block.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));

test("theme.css carries the canonical Bitcafe Obsidian palette verbatim", () => {
  const css = fs.readFileSync(path.join(DEFAULT_REPO_ROOT, "apps/web/bitcafe/theme.css"), "utf8");
  const [light, dark] = css.split(':is(:root, :host)[data-theme*="dark"]');
  const d = tokens(dark);
  const l = tokens(light);
  const DARK = {
    "--neutral-black": "#0c0d0f",
    "--neutral-100": "#131417",
    "--neutral-200": "#1a1c20",
    "--neutral-300": "#22252b",
    "--neutral-400": "#23262d",
    "--neutral-500": "#2f333d",
    "--neutral-600": "#3c414d",
    "--neutral-700": "#4d5362",
    "--neutral-800": "#6b7280",
    "--neutral-900": "#9aa0ab",
    "--neutral-1000": "#b8bec8",
    "--neutral-1100": "#d6dae2",
    "--neutral-1200": "#f2f3f5",
    "--neutral-white": "#ffffff",
    "--brand-default": "#5e81f4",
    "--brand-600": "#5e81f4",
    "--brand-700": "#7292f6",
    "--brand-800": "#4c70e8",
    "--brand-500": "#4b69cc",
    "--brand-400": "#364b91",
    "--brand-300": "#263566",
    "--brand-200": "#1b2442",
    "--brand-100": "#151b30",
    "--brand-50": "#111524",
    "--brand-900": "#9bb3f9",
    "--brand-1000": "#c0d0fb",
    "--brand-1100": "#dde6fd",
    "--brand-1200": "#f0f4ff",
  };
  const LIGHT = {
    "--neutral-white": "#ffffff",
    "--neutral-100": "#f7f8fa",
    "--neutral-200": "#eff1f5",
    "--neutral-300": "#e5e8ef",
    "--neutral-400": "#e2e5ec",
    "--neutral-500": "#cfd4df",
    "--neutral-600": "#b8bfcc",
    "--neutral-700": "#9aa2b1",
    "--neutral-800": "#8b93a1",
    "--neutral-900": "#5c6370",
    "--neutral-1000": "#434955",
    "--neutral-1100": "#2a2f38",
    "--neutral-1200": "#111318",
    "--neutral-black": "#0c0d0f",
    "--brand-default": "#3b63e6",
    "--brand-700": "#3b63e6",
    "--brand-800": "#2f54d4",
    "--brand-900": "#2545b8",
    "--brand-1000": "#1d3694",
    "--brand-200": "#e8eeff",
    "--brand-300": "#d5e0ff",
    "--brand-400": "#b4c8ff",
  };
  for (const [k, v] of Object.entries(DARK)) assert.equal(d[k], v, `dark ${k}`);
  for (const [k, v] of Object.entries(LIGHT)) assert.equal(l[k], v, `light ${k}`);
  assert.match(l["--font-body"], /^"Inter Variable", "Inter",/);
  assert.match(l["--font-code"], /^"JetBrains Mono", "IBM Plex Mono",/);
  assert.doesNotMatch(
    css.replace(/\/\*[\s\S]*?\*\//g, ""),
    /@layer/,
    "unlayered: beats Propel's layered tokens by cascade order"
  );
  // !important only where next-themes' inline color-scheme must be beaten
  assert.equal((css.replace(/\/\*[\s\S]*?\*\//g, "").match(/!important/g) ?? []).length, 2);
  assert.match(css, /\[data-theme="light-contrast"\] \{\s*color-scheme: light !important;/);
});

test("theme-sync takes bitcafe:theme only from the shell origin and parent window", async () => {
  const { shellOrigin, messageMode, needsChange } = await import("../../apps/web/bitcafe/theme-sync.ts");
  assert.equal(shellOrigin("app.bitcafe.si"), "https://agents.bitcafe.si");
  assert.equal(shellOrigin("APP.Example.co.uk"), "https://agents.example.co.uk");
  assert.equal(shellOrigin("plane.bitcafe.si"), "https://app.bitcafe.si");
  assert.equal(shellOrigin("PLANE.Example.co.uk"), "https://app.example.co.uk");
  assert.equal(shellOrigin("agents.bitcafe.si"), null);
  assert.equal(shellOrigin("localhost"), null);
  assert.equal(shellOrigin("bitcafe.si"), null);
  assert.equal(shellOrigin("10.0.0.5"), null);

  const parent = {};
  const ok = { origin: "https://app.bitcafe.si", source: parent, data: { type: "bitcafe:theme", mode: "light" } };
  const origin = "https://app.bitcafe.si";
  assert.equal(messageMode(ok, origin, parent), "light");
  assert.equal(messageMode({ ...ok, data: { type: "bitcafe:theme", mode: "dark" } }, origin, parent), "dark");
  assert.equal(messageMode({ ...ok, origin: "https://evil.example" }, origin, parent), null);
  assert.equal(messageMode({ ...ok, origin: "https://app.bitcafe.si.evil.example" }, origin, parent), null);
  assert.equal(messageMode({ ...ok, origin: "http://app.bitcafe.si" }, origin, parent), null);
  assert.equal(messageMode({ ...ok, source: {} }, origin, parent), null);
  assert.equal(messageMode(ok, null, parent), null);
  assert.equal(messageMode({ ...ok, data: { type: "bitcafe:theme", mode: "custom" } }, origin, parent), null);
  assert.equal(messageMode({ ...ok, data: { type: "other", mode: "dark" } }, origin, parent), null);
  assert.equal(messageMode({ ...ok, data: "bitcafe:theme" }, origin, parent), null);
  assert.equal(messageMode({ ...ok, data: null }, origin, parent), null);

  assert.equal(needsChange(undefined, "dark"), true);
  assert.equal(needsChange("light", "dark"), true);
  assert.equal(needsChange("dark", "dark"), false);
  assert.equal(needsChange("dark-contrast", "dark"), false);
  assert.equal(needsChange("light-contrast", "dark"), true);
  assert.equal(needsChange("custom", "light"), false);
});

// A frame as startThemeSync sees it: shared localStorage (writes reach the other tabs' "storage" listeners, as
// in a browser), a stand-in for next-themes that paints data-theme from those events, and a synchronous
// MutationObserver on data-theme.
function fakeFrames() {
  const store = new Map();
  const frames = [];
  let writes = 0;
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v, from) => {
      if (++writes > 100) throw new Error("storage write loop");
      store.set(k, v);
      for (const f of frames) if (f !== from) f.emit({ type: "storage", key: k, newValue: v });
    },
  };
  const make = ({ framed = true, hostname = "plane.bitcafe.si" } = {}) => {
    const handlers = {};
    const observers = [];
    const parent = framed ? {} : null;
    const dataset = new Proxy(
      {},
      {
        set(t, k, v) {
          const changed = t[k] !== v;
          t[k] = v;
          if (changed && k === "theme") for (const cb of observers) cb();
          return true;
        },
      }
    );
    const win = {
      location: { hostname },
      document: { documentElement: { dataset, style: {}, __observers: observers } },
      localStorage: { getItem: localStorage.getItem, setItem: (k, v) => localStorage.setItem(k, v, frame) },
      addEventListener: (type, fn) => (handlers[type] ??= []).push(fn),
      dispatchEvent: (e) => frame.emit(e),
    };
    win.parent = framed ? parent : win;
    const frame = {
      win,
      parent,
      emit: (e) => (handlers[e.type] ?? []).forEach((fn) => fn(e)),
      post: (mode, origin = "https://app.bitcafe.si", source = parent) =>
        frame.emit({ type: "message", origin, source, data: { type: "bitcafe:theme", mode } }),
      handlers,
      // next-themes' setTheme (the profile sync): its state, then the DOM
      setTheme: (t) => {
        frame.resolved = t;
        dataset.theme = t;
      },
    };
    // next-themes: a "storage" event for its key sets the theme it paints
    win.addEventListener("storage", (e) => {
      if (e.key === "theme" && e.newValue) dataset.theme = frame.resolved = e.newValue;
    });
    frames.push(frame);
    return frame;
  };
  return { make, store, writes: () => writes };
}

test("startThemeSync: follows the shell, beats a later profile theme, and two disagreeing tabs settle", async () => {
  globalThis.MutationObserver ??= class {
    constructor(cb) {
      this.cb = cb;
    }
    observe(target) {
      target.__observers.push(this.cb);
    }
  };
  globalThis.StorageEvent ??= class extends Event {
    constructor(type, init) {
      super(type);
      Object.assign(this, init);
    }
  };
  const { startThemeSync } = await import("../../apps/web/bitcafe/theme-sync.ts");

  const solo = fakeFrames();
  const top = solo.make({ framed: false });
  startThemeSync(top.win);
  assert.equal(top.handlers.message, undefined, "not framed: no listener");

  const env = fakeFrames();
  const a = env.make();
  a.win.document.documentElement.dataset.theme = "light";
  startThemeSync(a.win);
  a.post("dark", "https://evil.example");
  a.post("dark", "https://app.bitcafe.si", {});
  assert.equal(a.win.document.documentElement.dataset.theme, "light", "foreign origin or source ignored");
  a.post("dark");
  assert.equal(a.win.document.documentElement.dataset.theme, "dark");
  assert.equal(a.win.document.documentElement.style.colorScheme, "dark");
  assert.equal(env.store.get("theme"), "dark");
  assert.equal(env.store.get("bitcafe:shell-theme"), "dark");

  // the profile theme lands after the shell's message: the frame keeps the shell's mode and writes nothing
  const before = env.writes();
  a.setTheme("light");
  assert.equal(a.win.document.documentElement.dataset.theme, "dark");
  assert.equal(a.resolved, "dark", "next-themes' own state follows too");
  assert.equal(env.writes(), before);
  a.win.document.documentElement.dataset.theme = "dark-contrast";
  assert.equal(a.win.document.documentElement.dataset.theme, "dark-contrast", "same-mode contrast stays");

  // a second tab whose shell says light: one write each, then both settle on their own shell's mode
  const b = env.make();
  startThemeSync(b.win);
  b.post("light");
  a.post("dark");
  assert.ok(env.writes() < before + 10, `writes settle (${env.writes() - before})`);
  assert.equal(b.win.document.documentElement.dataset.theme, "light");
  assert.equal(b.resolved, "light");
  assert.ok(a.win.document.documentElement.dataset.theme.includes("dark"));
});

test("single shell helpers: Agents path, theme mode, theme posts pinned to the companion origin, search & sidebar expand messages", async () => {
  const { isAgentsPath, modeOf, postTheme, postExpandSidebar, isSearchMessage, isExpandSidebarMessage } = await import(
    "../../apps/web/bitcafe/theme-sync.ts"
  );
  assert.equal(isAgentsPath("/acme/agents", "acme"), true);
  assert.equal(isAgentsPath("/acme/agents/", "acme"), true);
  assert.equal(isAgentsPath("/acme/agents/t/1", "acme"), true);
  assert.equal(isAgentsPath("/acme/agents-old", "acme"), false);
  assert.equal(isAgentsPath("/acme/agent-inbox", "acme"), false);
  assert.equal(isAgentsPath("/other/agents", "acme"), false);
  assert.equal(isAgentsPath("/agents", ""), false);

  assert.equal(modeOf("light"), "light");
  assert.equal(modeOf("light-contrast"), "light");
  assert.equal(modeOf("dark-contrast"), "dark");
  assert.equal(modeOf(undefined), "dark");
  assert.equal(modeOf("custom"), "dark");

  const sent = [];
  const frame = { contentWindow: { postMessage: (m, o) => sent.push([m, o]) } };
  postTheme("light", [frame, { contentWindow: null }], "https://agents.bitcafe.si");
  assert.deepEqual(sent, [[{ type: "bitcafe:theme", mode: "light" }, "https://agents.bitcafe.si"]]);
  postTheme("dark", [frame], null);
  assert.equal(sent.length, 1, "no origin: nothing posted (never to *)");

  postExpandSidebar([frame, { contentWindow: null }], "https://agents.bitcafe.si");
  assert.deepEqual(sent[1], [{ type: "bitcafe:expand-sidebar" }, "https://agents.bitcafe.si"]);
  postExpandSidebar([frame], null);
  assert.equal(sent.length, 2, "no origin: nothing posted (never to *)");

  const t3 = {};
  const parent = {};
  const ok = { origin: "https://agents.bitcafe.si", source: t3, data: { type: "bitcafe:search" } };
  const origin = "https://agents.bitcafe.si";
  assert.equal(isSearchMessage(ok, origin, [t3]), true);
  assert.equal(isSearchMessage({ ...ok, source: parent }, origin, [t3, parent]), true);
  assert.equal(isSearchMessage({ ...ok, source: {} }, origin, [t3]), false, "unknown window");
  assert.equal(isSearchMessage({ ...ok, source: null }, origin, [null]), false, "no source");
  assert.equal(isSearchMessage({ ...ok, origin: "https://evil.example" }, origin, [t3]), false);
  assert.equal(isSearchMessage({ ...ok, origin: "http://agents.bitcafe.si" }, origin, [t3]), false);
  assert.equal(isSearchMessage(ok, null, [t3]), false);
  assert.equal(isSearchMessage({ ...ok, data: { type: "bitcafe:theme" } }, origin, [t3]), false);
  assert.equal(isSearchMessage({ ...ok, data: "bitcafe:search" }, origin, [t3]), false);

  const expandOk = { origin, source: t3, data: { type: "bitcafe:expand-sidebar" } };
  assert.equal(isExpandSidebarMessage(expandOk, origin, [t3]), true);
  assert.equal(isExpandSidebarMessage({ ...expandOk, source: {} }, origin, [t3]), false);
  assert.equal(isExpandSidebarMessage({ ...expandOk, origin: "https://evil.example" }, origin, [t3]), false);
  assert.equal(isExpandSidebarMessage(expandOk, null, [t3]), false);
  assert.equal(isExpandSidebarMessage({ ...expandOk, data: { type: "bitcafe:search" } }, origin, [t3]), false);
});

test("asideSidebar: Agents moves Plane's sidebar aside once, and gives it back unless the person took it", async () => {
  const { asideSidebar } = await import("../../apps/web/bitcafe/theme-sync.ts");
  const make = (collapsed) => {
    const listeners = new Set();
    const theme = {
      sidebarCollapsed: collapsed,
      toggleSidebar(c) {
        this.sidebarCollapsed = c === undefined ? !this.sidebarCollapsed : c;
        for (const fn of listeners) fn(this.sidebarCollapsed);
      },
    };
    const store = new Map();
    const session = {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, v),
      removeItem: (k) => store.delete(k),
    };
    // the listener is subscribed after asideSidebar's own collapse, as mobx's reaction only sees later changes
    const watch = (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    };
    return { theme, session, watch, listeners };
  };
  const wide = () => true;

  // open sidebar: collapsed on the way in, reopened on the way out
  let t = make(false);
  let leave = asideSidebar(t.theme, false, t.session, wide, t.watch);
  assert.equal(t.theme.sidebarCollapsed, true);
  leave();
  assert.equal(t.theme.sidebarCollapsed, false);
  assert.equal(t.listeners.size, 0, "unsubscribed");

  // already collapsed by the person: left alone both ways
  t = make(true);
  asideSidebar(t.theme, true, t.session, wide, t.watch)();
  assert.equal(t.theme.sidebarCollapsed, true);

  // the person reopens it on Agents, then collapses it again: leaving keeps their choice
  t = make(false);
  leave = asideSidebar(t.theme, false, t.session, wide, t.watch);
  t.theme.toggleSidebar(false);
  t.theme.toggleSidebar(true);
  leave();
  assert.equal(t.theme.sidebarCollapsed, true);

  // reopened on Agents and left open: stays open
  t = make(false);
  leave = asideSidebar(t.theme, false, t.session, wide, t.watch);
  t.theme.toggleSidebar(false);
  leave();
  assert.equal(t.theme.sidebarCollapsed, false);

  // a reload on Agents: the store starts collapsed from localStorage, the session flag still brings it back
  t = make(false);
  asideSidebar(t.theme, false, t.session, wide, t.watch); // first load, page unloaded without cleanup
  const reloaded = { ...make(undefined), session: t.session };
  leave = asideSidebar(reloaded.theme, true, reloaded.session, wide, reloaded.watch);
  reloaded.theme.sidebarCollapsed = true; // the store wrapper's localStorage read
  leave();
  assert.equal(reloaded.theme.sidebarCollapsed, false);

  // first load straight into Agents, store not hydrated yet, nothing stored: collapsed, then given back
  t = make(undefined);
  leave = asideSidebar(t.theme, false, t.session, wide, t.watch);
  assert.equal(t.theme.sidebarCollapsed, true);
  leave();
  assert.equal(t.theme.sidebarCollapsed, false);

  // below 768px nothing reopens it
  t = make(false);
  asideSidebar(t.theme, false, t.session, () => false, t.watch)();
  assert.equal(t.theme.sidebarCollapsed, true);
});

test("appHeaderMode hides redundant section headers, keeps compact project actions, and preserves browse", async () => {
  const { appHeaderMode } = await import("../../apps/web/bitcafe/theme-sync.ts");
  for (const p of [
    "/bitcafe",
    "/bitcafe/",
    "/bitcafe/profile/user-1",
    "/bitcafe/drafts",
    "/bitcafe/stickies",
    "/bitcafe/analytics/work-items",
    "/bitcafe/active-cycles",
  ]) {
    assert.equal(appHeaderMode(p, "bitcafe"), "hidden", p);
  }
  for (const p of ["/bitcafe/settings", "/bitcafe/settings/", "/bitcafe/settings/members", "/bitcafe/settings/projects/p1/features"]) {
    assert.equal(appHeaderMode(p, "bitcafe"), "none", p);
  }
  for (const p of [
    "/bitcafe/projects",
    "/bitcafe/projects/",
    "/bitcafe/projects/p1/issues",
    "/bitcafe/projects/p1/modules",
    "/bitcafe/projects/p1/views",
    "/bitcafe/projects/p1/pages",
    "/bitcafe/projects/p1/cycles",
    "/bitcafe/workspace-views",
    "/bitcafe/workspace-views/assigned",
  ]) {
    assert.equal(appHeaderMode(p, "bitcafe"), "actions", p);
  }
  assert.equal(appHeaderMode("/bitcafe/browse/WB-14", "bitcafe"), "full");
  assert.equal(appHeaderMode("/profile", ""), "full");
  assert.equal(appHeaderMode("/other/projects", "bitcafe"), "full");
});

test("single shell wiring: routes, Agents then Dashboards first in the sidebar, kept-mounted frame, bottom menu", () => {
  const read = (rel) => fs.readFileSync(path.join(DEFAULT_REPO_ROOT, rel), "utf8");
  const routes = read("apps/web/app/routes/extended.ts");
  assert.match(routes, /route\(":workspaceSlug\/agents", "\.\.\/bitcafe\/agents\.tsx"\)/);
  assert.match(routes, /route\(":workspaceSlug\/accounts", "\.\.\/bitcafe\/accounts\.tsx"\)/);
  assert.match(routes, /route\(":workspaceSlug\/alerts", "\.\.\/bitcafe\/alerts\.tsx"\)/);
  assert.match(routes, /route\(":workspaceSlug\/dashboards", "\.\.\/bitcafe\/dashboards\.tsx"\)/);

  // Agents above Home: the bitcafe items render before Plane's static items; Agents first and not hub-gated
  const menuItems = read("apps/web/components/workspace/sidebar/sidebar-menu-items.tsx");
  const itemsAt = menuItems.indexOf("<BitcafeSidebarItems />");
  const homeAt = menuItems.indexOf("filteredStaticNavigationItems.map");
  assert.ok(itemsAt >= 0 && homeAt >= 0, "both present");
  assert.ok(itemsAt < homeAt, "BitcafeSidebarItems above Home");
  const sidebar = read("apps/web/bitcafe/sidebar.tsx");
  assert.match(sidebar, /const items = data\?\.length \? \[AGENTS, DASHBOARDS, \.\.\.HUB_ITEMS\] : \[AGENTS, DASHBOARDS\];/);
  assert.match(sidebar, /const DASHBOARDS = \{ path: "dashboards", label: "Dashboards"/);
  assert.match(sidebar, /const AGENTS = \{ path: "agents", label: "Agents"/);

  // the frame: made on the first Agents visit, then only hidden; T3 bare, from the derived app origin
  const frame = read("apps/web/bitcafe/agents-frame.tsx");
  assert.match(frame, /if \(active\) setOpened\(true\);/);
  assert.match(frame, /if \(!opened\) return null;/);
  assert.match(frame, /src=\{`\$\{origin\}\/\?bare=1`\}/);
  assert.match(frame, /className=\{active \? "[^"]*flex-1[^"]*" : "hidden"\}/);
  assert.match(frame, /shellOrigin\(window\.location\.hostname\)/);
  assert.doesNotMatch(frame, /postMessage\([^)]*"\*"/);
  assert.match(read("apps/web/bitcafe/accounts.tsx"), /<FramedAppPage title="Accounts" path="\/accounts" \/>/);
  assert.match(read("apps/web/bitcafe/alerts.tsx"), /<FramedAppPage title="Alerts" path="\/alerts" \/>/);
  assert.match(read("apps/web/bitcafe/dashboards.tsx"), /<FramedAppPage title="Dashboards" path=\{dashboardsFramePath\(search\)\} \/>/);
  assert.match(frame, /src=\{`\$\{origin\}\$\{props\.path\}`\}/);
  // without the brand pass Agents frames T3 itself; both iframe pages carry the collapsed-sidebar toggle
  const agentsPage = read("apps/web/bitcafe/agents.tsx");
  assert.match(agentsPage, /^const KEPT_MOUNTED = false;$/m);
  assert.match(agentsPage, /KEPT_MOUNTED \? null : origin \?/);
  assert.match(agentsPage, /src=\{`\$\{origin\}\/\?bare=1`\}/);
  assert.match(agentsPage, /<CollapsedSidebarToggle \/>/);
  assert.match(frame, /export function FramedAppPage[\s\S]*<CollapsedSidebarToggle \/>/);
  assert.match(frame, /if \(!sidebarCollapsed\) return null;[\s\S]*<AppSidebarToggleButton \/>/);
  // the toggle is a tab on the left edge, centred: never T3's top-left toggle or bottom-left settings
  assert.match(frame, /className="absolute top-1\/2 left-0 [^"]*-translate-y-1\/2[^"]*rounded-r-md/);
  // Agents moves Plane's sidebar aside on the way in and brings it back on the way out
  assert.match(agentsPage, /useSidebarAsideOnAgents\(\);/);
  assert.match(frame, /asideSidebar\(\s*theme,[\s\S]*reaction\(\(\) => theme\.sidebarCollapsed, onChange\)/);

  // hub pages: no header bar, the collapsed-sidebar tab inside their content
  const common = read("apps/web/bitcafe/common.tsx");
  assert.doesNotMatch(common, /AppHeader|Breadcrumbs/);
  assert.match(common, /<ContentWrapper>\s*<div [^>]*>\s*<CollapsedSidebarToggle \/>/);
  const channels = read("apps/web/bitcafe/channels.tsx");
  assert.match(channels, /placeholder="Search messages…"/);
  assert.match(channels, /rounded-lg border border-subtle bg-surface-2/);

  const menu = read("apps/web/bitcafe/bottom-menu.tsx");
  for (const needle of [
    "togglePowerKModal(true)",
    '<WorkspaceMenuRoot variant="top-navigation" />',
    "<UserMenuRoot />",
    "href={`/${slug}/accounts`}",
    "href={`/${slug}/alerts`}",
    "href={`/${slug}/notifications/`}",
    "setTheme(next);",
    "postShellTheme(next);",
    "hidden: !open",
  ]) {
    assert.ok(menu.includes(needle), `bottom menu: ${needle}`);
  }
});
