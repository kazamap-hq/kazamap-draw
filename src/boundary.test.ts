import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// The core is headless: it does not import React, the React layer or UI. No tsx either
const SRC = join(import.meta.dirname);
const FORBIDDEN = [/^react($|\/)/, /^react-dom($|\/)/, /^react-maplibre-draw($|\/)/, /^@kazamap\/react-maplibre-draw($|\/)/];

function Specifiers(code: string): string[] {
  const re = /(?:import|export)\s[^'"]*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|import\s+["']([^"']+)["']/g;
  return [...code.matchAll(re)].map((m) => m[1] ?? m[2] ?? m[3] ?? "");
}

describe("kazamap-draw boundary", () => {
  const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((f) => /\.(ts|tsx|mts)$/.test(f) && !/\.test\.tsx?$/.test(f)); // tests contain the strings being checked, so leave them out

  it("has no tsx", () => {
    expect(files.filter((f) => f.endsWith(".tsx"))).toEqual([]);
  });

  it("does not import React or react-maplibre-draw", () => {
    const bad = files.flatMap((f) =>
      Specifiers(readFileSync(join(SRC, f), "utf8"))
        .filter((s) => FORBIDDEN.some((re) => re.test(s)))
        .map((s) => `${relative(SRC, join(SRC, f))}: ${s}`),
    );
    expect(bad).toEqual([]);
  });

  it("detects imports (a check of the check itself)", () => {
    expect(
      Specifiers(`import { useState } from "react";\nimport type { Map } from 'maplibre-gl';\nexport * from "./x.js";\nawait import("react-dom/client");\nimport "./a.css";`),
    ).toEqual(["react", "maplibre-gl", "./x.js", "react-dom/client", "./a.css"]);
  });
});
