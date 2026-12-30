#!/usr/bin/env node
/**
 * i18n Validation Script for Obsidian Plugins (Zero-dependency ESM)
 * Checks:
 * 1. Missing keys in target locales vs base locale (en.json)
 * 2. Extraneous keys in target locales
 * 3. Placeholder consistency (e.g. {name}, {count}) between base and target
 * 4. Empty translations
 * 5. Unreferenced (orphan) base keys warning when >20% are absent from src/
 */

import fs from "node:fs";
import path from "node:path";

const SOURCE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".svelte", ".vue"]);
const IGNORE_DIRS = new Set(["node_modules", ".git"]);
const ORPHAN_WARN_THRESHOLD = 0.2;

function extractPlaceholders(text) {
    const matches = text.match(/\{(\w+)\}/g) || [];
    return matches.sort();
}

function collectSourceText(dir, excludeDir, chunks = []) {
    if (!fs.existsSync(dir)) return chunks;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (IGNORE_DIRS.has(entry.name)) continue;
            if (path.resolve(fullPath) === path.resolve(excludeDir)) continue;
            collectSourceText(fullPath, excludeDir, chunks);
        } else if (SOURCE_EXTS.has(path.extname(entry.name))) {
            chunks.push(fs.readFileSync(fullPath, "utf-8").replace(/\r\n/g, "\n"));
        }
    }
    return chunks;
}

function checkUnreferencedKeys(localesDir, baseKeys) {
    if (baseKeys.length === 0) return 0;
    const srcDir = path.resolve(localesDir, "..");
    const chunks = collectSourceText(srcDir, localesDir);
    if (chunks.length === 0) return 0;

    const allSrc = chunks.join("\n");
    const unusedKeys = baseKeys.filter(
        (k) =>
            !allSrc.includes(k) &&
            !allSrc.includes(JSON.stringify(k).slice(1, -1))
    );
    const unusedRatio = unusedKeys.length / baseKeys.length;

    console.log("\n--- Checking source references ---");
    if (unusedKeys.length === 0) {
        console.log(`[PASS] All ${baseKeys.length} base keys appear in src/.`);
        return 0;
    }
    if (unusedRatio > ORPHAN_WARN_THRESHOLD) {
        console.warn(
            `[WARN] High ratio of unreferenced keys in src/: ${unusedKeys.length}/${baseKeys.length} (${(unusedRatio * 100).toFixed(1)}%). Large refactoring may have dropped t() calls.`
        );
        unusedKeys.slice(0, 10).forEach((k) => console.warn(`  ? "${k}"`));
        if (unusedKeys.length > 10) {
            console.warn(`  ... and ${unusedKeys.length - 10} more.`);
        }
        return 1;
    }
    console.log(
        `[INFO] Unreferenced keys in src/: ${unusedKeys.length}/${baseKeys.length} (${(unusedRatio * 100).toFixed(1)}%)`
    );
    return 0;
}

function checkI18n(options) {
    const { localesDir, baseLocale, strict } = options;
    const baseFilePath = path.join(localesDir, `${baseLocale}.json`);

    if (!fs.existsSync(baseFilePath)) {
        console.error(`[ERROR] Base locale file not found: ${baseFilePath}`);
        return false;
    }

    let baseDict;
    try {
        baseDict = JSON.parse(fs.readFileSync(baseFilePath, "utf-8"));
    } catch (e) {
        console.error(`[ERROR] Failed to parse base locale JSON: ${baseFilePath}`, e);
        return false;
    }

    const baseKeys = Object.keys(baseDict);
    console.log(`[INFO] Base locale (${baseLocale}) contains ${baseKeys.length} keys.`);

    const files = fs.readdirSync(localesDir);
    const targetFiles = files.filter(
        (f) => f.endsWith(".json") && f !== `${baseLocale}.json`
    );

    let hasErrors = false;
    let totalWarnings = 0;

    for (const file of targetFiles) {
        const targetLocale = path.basename(file, ".json");
        const targetFilePath = path.join(localesDir, file);
        console.log(`\n--- Checking [${targetLocale}] (${file}) ---`);

        let targetDict;
        try {
            targetDict = JSON.parse(fs.readFileSync(targetFilePath, "utf-8"));
        } catch (e) {
            console.error(`[ERROR] Failed to parse JSON: ${targetFilePath}`, e);
            hasErrors = true;
            continue;
        }

        const targetKeys = Object.keys(targetDict);

        // 1. Missing keys
        const missingKeys = baseKeys.filter((k) => !(k in targetDict));
        if (missingKeys.length > 0) {
            console.error(`[FAIL] Missing ${missingKeys.length} keys in ${targetLocale}:`);
            missingKeys.slice(0, 10).forEach((k) => console.error(`  - "${k}"`));
            if (missingKeys.length > 10) {
                console.error(`  ... and ${missingKeys.length - 10} more.`);
            }
            hasErrors = true;
        } else {
            console.log(`[PASS] All ${baseKeys.length} base keys are present.`);
        }

        // 2. Extraneous keys
        const extraKeys = targetKeys.filter((k) => !(k in baseDict));
        if (extraKeys.length > 0) {
            console.warn(`[WARN] Found ${extraKeys.length} extraneous keys in ${targetLocale} (not in base):`);
            extraKeys.slice(0, 5).forEach((k) => console.warn(`  + "${k}"`));
            totalWarnings += extraKeys.length;
            if (strict) hasErrors = true;
        }

        // 3. Placeholder & Empty check
        let placeholderMismatchCount = 0;
        let emptyCount = 0;

        for (const key of baseKeys) {
            if (!(key in targetDict)) continue;

            const baseVal = baseDict[key] || key;
            const targetVal = targetDict[key];

            if (targetVal === "" || targetVal === undefined) {
                console.warn(`[WARN] Empty translation for key: "${key}"`);
                emptyCount++;
                totalWarnings++;
                if (strict) hasErrors = true;
                continue;
            }

            const basePlaceholders = extractPlaceholders(baseVal);
            const targetPlaceholders = extractPlaceholders(targetVal);

            if (basePlaceholders.join(",") !== targetPlaceholders.join(",")) {
                console.error(
                    `[FAIL] Placeholder mismatch for key "${key}":\n` +
                    `  Base:   "${baseVal}" -> [${basePlaceholders.join(", ")}]\n` +
                    `  Target: "${targetVal}" -> [${targetPlaceholders.join(", ")}]`
                );
                placeholderMismatchCount++;
                hasErrors = true;
            }
        }

        if (emptyCount > 0) {
            console.warn(`[WARN] Found ${emptyCount} empty translations in ${targetLocale}.`);
        }

        if (placeholderMismatchCount === 0) {
            console.log(`[PASS] All placeholders match base locale.`);
        }
    }

    totalWarnings += checkUnreferencedKeys(localesDir, baseKeys);

    console.log("\n=================================");
    if (hasErrors) {
        console.error(`[RESULT] FAILED with errors.`);
        return false;
    } else {
        console.log(`[RESULT] SUCCESS! (Warnings: ${totalWarnings})`);
        return true;
    }
}

// CLI entrypoint
const targetDir = process.argv[2] || path.join(process.cwd(), "src", "locales");
const isStrict = process.argv.includes("--strict");

const ok = checkI18n({
    localesDir: path.resolve(targetDir),
    baseLocale: "en",
    strict: isStrict,
});

if (!ok) {
    process.exit(1);
}
