import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Position } from "geojson";
import { AddShape, type DrawnGeometry } from "./add.js";
import { DeleteItems, DeleteVertices, InsertVertex, Move } from "./edit.js";
import { ConnectDrawnLine } from "./connect.js";
import { JoinLines } from "./join.js";
import { LinkedVertices } from "./linked.js";
import { FitTypes } from "./types-allowed.js";
import { SubtractPolygons, UnionPolygons } from "./polygons.js";
import { PlaceSplit, SplitByShapes, SplitShapes, type SplitAs, type SplitBlade, type SplitCut } from "./split.js";
import type { DrawCollection, EditableType, FeatureId, Selection, VertexRef } from "./types.js";

// Golden test: calls the operation with input and args from fixtures/<operation>/<case>.json and compares with expected.
// expected is { value, selection (, vertex) }, or { reason } when it refuses (detail is not compared).
// Running with UPDATE_GOLDEN=1 rewrites expected with the current results (check the diff by eye afterwards)

const FIXTURES = join(import.meta.dirname, "../../fixtures");
const UPDATE = process.env.UPDATE_GOLDEN === "1";

type Golden = {
  description: string;
  input: DrawCollection;
  selection?: Selection;
  args: Record<string, unknown>;
  expected: unknown;
};

const RUN: Record<string, (g: Golden) => unknown> = {
  move: (g) => Move(g.input, g.selection ?? [], g.args.delta as [number, number], { precision: g.args.precision as number | undefined }),
  "insert-vertex": (g) => InsertVertex(g.input, g.selection ?? [], g.args.segment as VertexRef, g.args.position as Position, { precision: g.args.precision as number | undefined }),
  "delete-vertices": (g) => DeleteVertices(g.input, g.selection ?? [], g.args.vertices as VertexRef[]),
  // A new feature gets args.id (default "new")
  "add-shape": (g) =>
    AddShape(g.input, g.args.drawn as DrawnGeometry, {
      precision: g.args.precision as number | undefined,
      target: g.args.target as FeatureId | undefined,
      allowNewFeature: g.args.allowNewFeature as boolean | undefined,
      createId: () => (g.args.id as FeatureId | undefined) ?? "new",
    }),
  "join-lines": (g) =>
    JoinLines(g.input, g.selection ?? [], g.args.items as Selection, {
      precision: g.args.precision as number | undefined,
      trim: g.args.trim as number | undefined,
      merge: g.args.merge as number | undefined,
    }),
  "union-polygons": (g) => UnionPolygons(g.input, g.selection ?? [], g.args.items as Selection, { precision: g.args.precision as number | undefined }),
  "subtract-polygons": (g) => SubtractPolygons(g.input, g.selection ?? [], g.args.items as Selection, { precision: g.args.precision as number | undefined }),
  "split-shapes": (g) => SplitShapes(g.input, g.args.items as Selection, g.args.blades as SplitBlade[], { precision: g.args.precision as number | undefined }),
  "split-by-shapes": (g) => SplitByShapes(g.input, g.args.items as Selection, { precision: g.args.precision as number | undefined }),
  // New features get "new-0", "new-1", …
  "place-split": (g) => {
    let n = 0;
    return PlaceSplit(g.input, g.selection ?? [], g.args.cuts as SplitCut[], {
      as: g.args.as as SplitAs | undefined,
      allowNewFeature: g.args.allowNewFeature as boolean | undefined,
      createId: () => `new-${n++}`,
    });
  },
  "connect-drawn-line": (g) =>
    ConnectDrawnLine(
      g.input,
      g.selection ?? [],
      g.args.positions as Position[],
      { start: g.args.start as VertexRef | undefined, end: g.args.end as VertexRef | undefined },
      {
        precision: g.args.precision as number | undefined,
      },
    ),
  // args.allowed: the allowed types, or null for any
  "fit-types": (g) => FitTypes(g.input, g.args.after as { value: DrawCollection; selection: Selection }, g.args.allowed ? new Set(g.args.allowed as EditableType[]) : null),
  "linked-vertices": (g) => LinkedVertices(g.input, g.selection ?? []),
  "delete-items": (g) => DeleteItems(g.input, g.selection ?? [], g.args.items as Selection, { allowRemoveFeature: g.args.allowRemoveFeature as boolean | undefined }),
};

/** Puts arrays of numbers (positions) on one line, for readability */
function Format(v: unknown): string {
  return JSON.stringify(v, null, 2).replace(/\[\s+(-?[\d.e+-]+(?:,\s+-?[\d.e+-]+)*)\s+\]/g, (_, xs: string) => `[${xs.replace(/\s+/g, "")}]`) + "\n";
}

/** Turns a Result into the form of expected in the fixtures */
function Expected(r: unknown): unknown {
  const res = r as { ok: true; value: unknown } | { ok: false; reason: string };
  return res.ok ? res.value : { reason: res.reason };
}

for (const op of readdirSync(FIXTURES).filter((d) => !d.startsWith("."))) {
  const run = RUN[op];
  describe(`golden: ${op}`, () => {
    it("has an operation", () => expect(run, `no operation for fixtures/${op}`).toBeDefined());
    if (!run) return;
    for (const file of readdirSync(join(FIXTURES, op)).filter((f) => f.endsWith(".json"))) {
      const path = join(FIXTURES, op, file);
      const g = JSON.parse(readFileSync(path, "utf8")) as Golden;
      it(`${file}：${g.description}`, () => {
        const inputBefore = JSON.stringify(g.input);
        const actual = Expected(run(g));
        expect(JSON.stringify(g.input), "does not modify the input").toBe(inputBefore);
        if (UPDATE) {
          writeFileSync(path, Format({ ...g, expected: actual }));
          return;
        }
        expect(actual).toEqual(g.expected);
      });
    }
  });
}
