#!/usr/bin/env node
// Copyright (c) 2026-present Cambria Research and contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Build-time Bitcafe brand pass and fail-closed output verifier for Plane.
 *
 * Usage:
 *   node bitcafe/brand/apply.mjs [--root <repo-dir>]
 *   node bitcafe/brand/apply.mjs --check <build-dir>...
 *
 * Setting BITCAFE_BRAND=0 (or off/false) turns `apply` into a no-op for upstream-parity builds.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.resolve(HERE, "../..");
export const RULES = JSON.parse(fs.readFileSync(path.join(HERE, "rules.json"), "utf8"));

export function brandEnabled(env = process.env) {
  const raw = env.BITCAFE_BRAND?.trim().toLowerCase();
  return raw !== "0" && raw !== "off" && raw !== "false";
}

function toPosix(p) {
  return p.split(path.sep).join("/");
}

export function isNeverRewritten(relPath, spec = RULES) {
  const rel = toPosix(relPath);
  return spec.neverRewriteGlobs.some((glob) => path.posix.matchesGlob(rel, glob));
}

function expandBrandVars(str, brand = RULES.brand) {
  return str
    .replaceAll("${name}", brand.name)
    .replaceAll("${shortName}", brand.shortName)
    .replaceAll("${description}", brand.description);
}

/**
 * Rewrites plain text outside balanced `{...}` ICU / interpolation blocks so placeholder keys
 * like `{app}`, `{plan}`, or `{days, plural, one {# day} other {# days}}` are never altered.
 */
export function rewritePreservingBraces(text, compiledRules) {
  if (!text) return text;
  let out = "";
  let plainStart = 0;
  let depth = 0;
  let braceStart = 0;

  const flushPlain = (slice) => {
    let s = slice;
    for (const rule of compiledRules) {
      s = s.replace(rule.re, rule.replacement);
    }
    return s;
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "{") {
      if (depth === 0) {
        out += flushPlain(text.slice(plainStart, i));
        braceStart = i;
      }
      depth += 1;
    } else if (ch === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0) {
        out += text.slice(braceStart, i + 1);
        plainStart = i + 1;
      }
    }
  }
  if (depth > 0) {
    // Unbalanced `{` in plain copy: rewrite normally rather than dropping text.
    out += flushPlain(text.slice(braceStart));
  } else if (plainStart < text.length) {
    out += flushPlain(text.slice(plainStart));
  }
  return out;
}

/**
 * Recursively transforms string values in a parsed i18n JSON object while leaving all JSON keys
 * and `{interpolation}` placeholders untouched.
 */
export function brandLocaleObject(value, compiledValueRules, exactKeyValues, keyPrefix = "") {
  if (typeof value === "string") {
    if (Object.hasOwn(exactKeyValues, keyPrefix)) {
      return exactKeyValues[keyPrefix];
    }
    return rewritePreservingBraces(value, compiledValueRules);
  }
  if (Array.isArray(value)) {
    return value.map((item, idx) =>
      brandLocaleObject(item, compiledValueRules, exactKeyValues, `${keyPrefix}[${idx}]`)
    );
  }
  if (value !== null && typeof value === "object") {
    const next = {};
    for (const [k, v] of Object.entries(value)) {
      const childKey = keyPrefix ? `${keyPrefix}.${k}` : k;
      next[k] = brandLocaleObject(v, compiledValueRules, exactKeyValues, childKey);
    }
    return next;
  }
  return value;
}

/**
 * Applies line-scoped source rules to a TypeScript/JavaScript source string, skipping comments
 * and module import/export specifiers.
 */
export function brandSourceText(text, compiledLineRules) {
  if (!text.includes("Plane") && !text.includes("plane")) return [text, 0];
  let total = 0;
  let inBlockComment = false;
  const lines = text.split("\n").map((line) => {
    const trimmed = line.trim();
    if (inBlockComment) {
      if (trimmed.includes("*/")) inBlockComment = false;
      return line;
    }
    if (trimmed.startsWith("/*") && !trimmed.includes("*/")) {
      inBlockComment = true;
      return line;
    }
    if (
      trimmed.startsWith("//") ||
      trimmed.startsWith("/*") ||
      trimmed.startsWith("*") ||
      /^(?:import|export)\s[\s\S]*\sfrom\s+["']/.test(trimmed) ||
      /^import\s+["']/.test(trimmed)
    ) {
      return line;
    }
    let next = line;
    for (const rule of compiledLineRules) {
      rule.re.lastIndex = 0;
      next = next.replace(rule.re, (...args) => {
        total += 1;
        const groups = args.slice(1, -2);
        return rule.replacement.replace(/\$(\d)/g, (_, i) => groups[Number(i) - 1] ?? "");
      });
    }
    return next;
  });
  return [lines.join("\n"), total];
}

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === "node_modules" ||
      entry.name === ".git" ||
      entry.name === "dist" ||
      entry.name === "build" ||
      entry.name === ".react-router"
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function checkAfterCondition(content, afterCheck) {
  if (!afterCheck) return true;
  if (afterCheck.startsWith("!")) {
    return !content.includes(afterCheck.slice(1));
  }
  return content.includes(afterCheck);
}

/**
 * Applies all Bitcafe brand overrides, targeted file rules, source line rules, i18n locale
 * rewrites, manifest updates, and icon/favicon assets to `rootDir`. Idempotent and fail-closed.
 */
export function applyBrand(rootDir = DEFAULT_REPO_ROOT, spec = RULES, env = process.env) {
  if (!brandEnabled(env)) {
    return { skipped: true, filesChanged: 0, assetsCopied: 0, localesUpdated: 0 };
  }

  const brand = spec.brand;
  let filesChanged = 0;
  let assetsCopied = 0;
  let localesUpdated = 0;

  const overriddenFiles = new Set();

  // 1. Component & constant module overrides
  for (const ov of spec.overrides) {
    const abs = path.join(rootDir, ov.file);
    if (!fs.existsSync(abs)) {
      throw new Error(`bitcafe brand: override target missing: ${ov.file}`);
    }
    overriddenFiles.add(ov.file);
    const desired = `${ov.lines.join("\n")}\n`;
    const current = fs.readFileSync(abs, "utf8");
    if (current === desired) continue;
    if (ov.expectBefore && !current.includes(ov.expectBefore)) {
      throw new Error(
        `bitcafe brand: override target ${ov.file} missing expected signature ${JSON.stringify(ov.expectBefore)}`
      );
    }
    fs.writeFileSync(abs, desired, "utf8");
    filesChanged += 1;
  }

  // 2. Targeted multi-line / exact file rules
  const byFile = new Map();
  for (const rule of spec.fileRules) {
    const list = byFile.get(rule.file) ?? [];
    list.push(rule);
    byFile.set(rule.file, list);
  }
  for (const [relFile, rules] of byFile.entries()) {
    const abs = path.join(rootDir, relFile);
    if (!fs.existsSync(abs)) {
      throw new Error(`bitcafe brand: rule target missing: ${relFile}`);
    }
    const before = fs.readFileSync(abs, "utf8");
    let current = before;
    for (const rule of rules) {
      const re = new RegExp(rule.find, "g");
      const replacement = expandBrandVars(rule.replace, brand);
      let matched = 0;
      const next = current.replace(re, (...args) => {
        matched += 1;
        const groups = args.slice(1, -2);
        return replacement.replace(/\$(\d)/g, (_, i) => groups[Number(i) - 1] ?? "");
      });
      if (matched === 0 && !checkAfterCondition(next, rule.afterCheck)) {
        throw new Error(`bitcafe brand: rule "${rule.id}" matched nothing in ${relFile} (upstream drift?)`);
      }
      if (!checkAfterCondition(next, rule.afterCheck)) {
        throw new Error(`bitcafe brand: rule "${rule.id}" post-check (${rule.afterCheck}) failed in ${relFile}`);
      }
      current = next;
    }
    if (current !== before) {
      fs.writeFileSync(abs, current, "utf8");
      filesChanged += 1;
    }
  }

  // 3. Source-wide line rules across apps and packages
  const compiledLineRules = spec.sourceLineRules.map((r) => ({
    id: r.id,
    re: new RegExp(r.find, "g"),
    replacement: expandBrandVars(r.replace, brand),
  }));

  for (const rootRel of spec.sourceRoots) {
    const absRoot = path.join(rootDir, rootRel);
    for (const absFile of walkFiles(absRoot)) {
      const rel = toPosix(path.relative(rootDir, absFile));
      if (overriddenFiles.has(rel)) continue;
      if (!spec.sourceExtensions.some((ext) => rel.endsWith(ext))) continue;
      if (isNeverRewritten(rel, spec)) continue;
      const before = fs.readFileSync(absFile, "utf8");
      const [after] = brandSourceText(before, compiledLineRules);
      if (after !== before) {
        fs.writeFileSync(absFile, after, "utf8");
        filesChanged += 1;
      }
    }
  }

  // 4. i18n locale JSON rewrites (values only, preserving keys and {interpolation} blocks)
  const localesDir = path.join(rootDir, spec.i18n.localesRoot);
  if (!fs.existsSync(localesDir)) {
    throw new Error(`bitcafe brand: locales directory missing: ${spec.i18n.localesRoot}`);
  }
  const compiledValueRules = spec.i18n.valueRules.map((r) => ({
    id: r.id,
    re: new RegExp(r.find, "g"),
    replacement: expandBrandVars(r.replace, brand),
  }));
  for (const absJson of walkFiles(localesDir)) {
    if (!absJson.endsWith(".json")) continue;
    const before = fs.readFileSync(absJson, "utf8");
    const parsed = JSON.parse(before);
    const transformed = brandLocaleObject(parsed, compiledValueRules, spec.i18n.exactKeyValues);
    const after = `${JSON.stringify(transformed, null, 2)}\n`;
    if (after !== before) {
      fs.writeFileSync(absJson, after, "utf8");
      localesUpdated += 1;
    }
  }

  // 5. Web app manifests & site.webmanifest files
  for (const relManifest of spec.manifests) {
    const absManifest = path.join(rootDir, relManifest);
    if (!fs.existsSync(absManifest)) {
      throw new Error(`bitcafe brand: manifest missing: ${relManifest}`);
    }
    const before = fs.readFileSync(absManifest, "utf8");
    const parsed = JSON.parse(before);
    parsed.name = brand.name;
    parsed.short_name = brand.shortName;
    if ("description" in parsed) {
      parsed.description = brand.description;
    }
    const after = `${JSON.stringify(parsed, null, 2)}\n`;
    if (after !== before) {
      fs.writeFileSync(absManifest, after, "utf8");
      filesChanged += 1;
    }
  }

  // 6. Copy official Bitcafe favicons, app icons, and og-image
  for (const [srcRel, targets] of Object.entries(spec.assets)) {
    const srcAbs = path.join(HERE, srcRel);
    if (!fs.existsSync(srcAbs)) {
      throw new Error(`bitcafe brand: source asset missing: ${srcRel}`);
    }
    const srcBytes = fs.readFileSync(srcAbs);
    for (const targetRel of targets) {
      const targetAbs = path.join(rootDir, targetRel);
      fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
      if (fs.existsSync(targetAbs) && fs.readFileSync(targetAbs).equals(srcBytes)) {
        continue;
      }
      fs.writeFileSync(targetAbs, srcBytes);
      assetsCopied += 1;
    }
  }

  return { skipped: false, filesChanged, assetsCopied, localesUpdated };
}

const OUTPUT_EXT = /\.(?:m?js|cjs|html|json|webmanifest)$/i;
const LICENSE_ARTIFACT = /^(?:LICEN[CS]E|NOTICE|COPYRIGHT|third-party-licenses)/i;

/**
 * Scans built output directories (JS/HTML/JSON/webmanifest) and fails closed if any forbidden
 * upstream branding/URL string remains, or if HTML/manifest files lack Bitcafe branding.
 */
export function checkBuildOutput(dirs, spec = RULES) {
  if (!dirs || dirs.length === 0) {
    throw new Error("bitcafe brand --check: at least one build directory is required");
  }

  const forbidden = spec.forbiddenInOutput.map((f) => ({
    id: f.id,
    re: new RegExp(f.pattern, f.flags ? (f.flags.includes("g") ? f.flags : `${f.flags}g`) : "g"),
  }));
  const allowPatterns = (spec.allowInOutput ?? []).map((p) =>
    typeof p === "string" ? new RegExp(p, "g") : new RegExp(p.pattern, p.flags ?? "g")
  );

  const isAllowed = (context, relOffset, matchLen) =>
    allowPatterns.some((re) =>
      [...context.matchAll(re)].some((m) => m.index <= relOffset && m.index + m[0].length >= relOffset + matchLen)
    );

  let filesScanned = 0;
  const violations = [];

  for (const dir of dirs) {
    if (!fs.existsSync(dir)) {
      violations.push({
        file: dir,
        rule: "missing-dir",
        snippet: "Build output directory does not exist",
      });
      continue;
    }
    for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (entry.name.endsWith(".map") || LICENSE_ARTIFACT.test(entry.name)) continue;
      if (!OUTPUT_EXT.test(entry.name)) continue;

      const full = path.join(entry.parentPath, entry.name);
      const rel = `${toPosix(dir)}/${toPosix(path.relative(dir, full))}`;
      const text = fs.readFileSync(full, "utf8");
      filesScanned += 1;

      if (entry.name === "index.html") {
        if (!text.includes(`<title>${spec.brand.name}</title>`)) {
          violations.push({
            file: rel,
            rule: "expect-bitcafe-title",
            snippet: `Missing <title>${spec.brand.name}</title>`,
          });
        }
        if (!/name="application-name"\s+content="Bitcafe"|content="Bitcafe"\s+name="application-name"/.test(text)) {
          violations.push({
            file: rel,
            rule: "expect-bitcafe-application-name",
            snippet: 'Missing <meta name="application-name" content="Bitcafe">',
          });
        }
      }

      if (
        entry.name === "manifest.json" ||
        entry.name.endsWith(".webmanifest") ||
        entry.name.endsWith(".webmanifest.json")
      ) {
        try {
          const parsed = JSON.parse(text);
          if (parsed.name !== spec.brand.name) {
            violations.push({
              file: rel,
              rule: "expect-manifest-name",
              snippet: `Expected manifest "name": "${spec.brand.name}", found ${JSON.stringify(parsed.name)}`,
            });
          }
        } catch (err) {
          violations.push({
            file: rel,
            rule: "invalid-manifest-json",
            snippet: String(err),
          });
        }
      }

      for (const rule of forbidden) {
        rule.re.lastIndex = 0;
        for (const match of text.matchAll(rule.re)) {
          const lineStart = text.lastIndexOf("\n", match.index) + 1;
          const lineEndIdx = text.indexOf("\n", match.index);
          const fullLine = text.slice(lineStart, lineEndIdx === -1 ? text.length : lineEndIdx);
          const linePrefix = text.slice(lineStart, match.index);
          const trimmedPrefix = linePrefix.trimStart();
          // Skip unminified // or /* ... */ JSDoc comment lines (e.g. SSR server bundle or license header)
          if (trimmedPrefix.startsWith("//") || (/^\/?\*/.test(trimmedPrefix) && !linePrefix.includes("*/"))) {
            continue;
          }
          // Skip Node ESM external package specifiers (`import ... from "@makeplane/propel/..."`) in SSR server output
          if (rule.id === "makeplane" && /^(?:import|export)\b[^;\n]*\bfrom\s+["']@makeplane\//.test(fullLine.trim())) {
            continue;
          }
          const start = Math.max(0, match.index - 60);
          const end = Math.min(text.length, match.index + match[0].length + 60);
          const context = text.slice(start, end);
          // Skip licence banner comments preserved in JS bundles ("Copyright (c) ... Plane Software, Inc.")
          if (rule.id === "visible-plane" && /Plane Software,\s*Inc\./.test(context)) {
            continue;
          }
          if (isAllowed(context, match.index - start, match[0].length)) {
            continue;
          }
          violations.push({
            file: rel,
            rule: rule.id,
            snippet: context.replace(/\s+/g, " ").trim(),
          });
        }
      }
    }
  }

  return { filesScanned, violations };
}

function main() {
  const args = process.argv.slice(2);
  if (args[0] === "--check") {
    const dirs = args.slice(1);
    if (dirs.length === 0) {
      console.error("usage: node bitcafe/brand/apply.mjs --check <build-dir>...");
      process.exit(2);
    }
    const { filesScanned, violations } = checkBuildOutput(dirs);
    if (violations.length > 0) {
      console.error(`bitcafe brand check FAILED: ${violations.length} leak(s) across ${filesScanned} files:`);
      for (const v of violations.slice(0, 50)) {
        console.error(`  [${v.rule}] ${v.file}: ...${v.snippet}...`);
      }
      process.exit(1);
    }
    console.log(`bitcafe brand check ok: ${filesScanned} built files scanned across ${dirs.length} dir(s), 0 leaks`);
    return;
  }

  let rootDir = DEFAULT_REPO_ROOT;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--root" && args[i + 1]) {
      rootDir = path.resolve(args[++i]);
    } else {
      console.error(`unknown argument: ${args[i]}`);
      process.exit(2);
    }
  }

  const res = applyBrand(rootDir);
  if (res.skipped) {
    console.log("bitcafe brand: skipped (BITCAFE_BRAND=0)");
  } else {
    console.log(
      `bitcafe brand applied: ${res.filesChanged} source/manifest files, ${res.localesUpdated} locale files, ${res.assetsCopied} assets`
    );
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
