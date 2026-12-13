import { describe, expect, it } from "vitest";
import type { Feature, Position } from "geojson";
import { ToCollection } from "./input.js";
import { AddItems, ContainerOf, Covers, PartAt, SameItem, SelectionMarkers, SummarizeSelection, ToggleItem } from "./selection.js";
import type { DrawCollection, SelectionItem } from "./types.js";

const SQUARE: Position[] = [
  [0, 0],
  [10, 0],
  [10, 10],
  [0, 10],
  [0, 0],
];
const HOLE: Position[] = [
  [2, 2],
  [2, 4],
  [4, 4],
  [4, 2],
  [2, 2],
];

function Collection(...features: Feature[]): DrawCollection {
  const r = ToCollection({ type: "FeatureCollection", features });
  if (!r.ok) throw new Error(r.reason);
  return r.value.value;
}

const fc = Collection(
  { type: "Feature", id: "p", properties: {}, geometry: { type: "Polygon", coordinates: [SQUARE, HOLE] } },
  {
    type: "Feature",
    id: "mp",
    properties: {},
    geometry: {
      type: "MultiPolygon",
      coordinates: [
        [SQUARE, HOLE],
        [
          [
            [20, 0],
            [30, 0],
            [30, 10],
            [20, 0],
          ],
        ],
      ],
    },
  },
  {
    type: "Feature",
    id: "ml",
    properties: {},
    geometry: {
      type: "MultiLineString",
      coordinates: [
        [
          [0, 0],
          [1, 1],
        ],
        [
          [5, 5],
          [6, 6],
          [7, 5],
        ],
      ],
    },
  },
  {
    type: "Feature",
    id: "pts",
    properties: {},
    geometry: {
      type: "MultiPoint",
      coordinates: [
        [0, 0],
        [1, 1],
      ],
    },
  },
  {
    type: "Feature",
    id: "l",
    properties: {},
    geometry: {
      type: "LineString",
      coordinates: [
        [0, 0],
        [1, 1],
      ],
    },
  },
);
const F = (id: string) => fc.features.find((f) => f.id === id)!;
const V = (featureId: string, ...path: number[]): SelectionItem => ({ kind: "vertex", featureId, path });

describe("selection", () => {
  it("SameItem compares kind, feature and path", () => {
    expect(SameItem(V("p", 0, 1), V("p", 0, 1))).toBe(true);
    expect(SameItem(V("p", 0, 1), V("p", 1, 0))).toBe(false);
    expect(SameItem(V("p", 0, 1), { kind: "segment", featureId: "p", path: [0, 1] })).toBe(false);
  });

  it("ToggleItem adds, then removes; AddItems adds only what is missing (once)", () => {
    const a = ToggleItem([], V("p", 0, 0));
    expect(ToggleItem(a, V("p", 0, 1))).toEqual([V("p", 0, 0), V("p", 0, 1)]);
    expect(ToggleItem(a, V("p", 0, 0))).toEqual([]);
    expect(AddItems(a, [V("p", 0, 0), V("p", 1, 2), V("p", 1, 2)])).toEqual([V("p", 0, 0), V("p", 1, 2)]);
    expect(AddItems(a, [V("p", 0, 0)])).toBe(a);
  });

  it("SummarizeSelection counts features and items per kind", () => {
    expect(SummarizeSelection([V("p", 0, 0), V("p", 1, 0), { kind: "feature", featureId: "l", path: [] }])).toEqual({
      features: 2,
      feature: 1,
      part: 0,
      ring: 0,
      vertex: 2,
      segment: 0,
    });
  });

  it("ContainerOf goes one level up per type", () => {
    expect(ContainerOf(F("p"), V("p", 1, 2))).toEqual({ kind: "ring", featureId: "p", path: [1] });
    expect(ContainerOf(F("mp"), { kind: "segment", featureId: "mp", path: [0, 1, 3] })).toEqual({ kind: "ring", featureId: "mp", path: [0, 1] });
    expect(ContainerOf(F("ml"), V("ml", 1, 2))).toEqual({ kind: "part", featureId: "ml", path: [1] });
    expect(ContainerOf(F("pts"), V("pts", 1))).toEqual({ kind: "part", featureId: "pts", path: [1] });
    expect(ContainerOf(F("l"), V("l", 1))).toEqual({ kind: "feature", featureId: "l", path: [] });
    expect(ContainerOf(F("p"), { kind: "ring", featureId: "p", path: [1] })).toEqual({ kind: "feature", featureId: "p", path: [] });
  });

  it("PartAt finds the MultiPolygon part under a position, not inside its holes", () => {
    expect(PartAt(F("mp"), [25, 2])).toEqual({ kind: "part", featureId: "mp", path: [1] });
    expect(PartAt(F("mp"), [1, 1])).toEqual({ kind: "part", featureId: "mp", path: [0] });
    expect(PartAt(F("mp"), [3, 3])).toBeNull(); // in the hole
    expect(PartAt(F("p"), [1, 1])).toBeNull(); // not a MultiPolygon
  });

  it("SelectionMarkers: vertices as points, segments / rings / line parts as lines, whole features and invalid items as nothing", () => {
    const m = SelectionMarkers(fc, [
      V("p", 1, 2),
      { kind: "segment", featureId: "p", path: [0, 3] }, // the last segment goes back to vertex 0
      { kind: "ring", featureId: "p", path: [1] },
      { kind: "part", featureId: "ml", path: [1] },
      { kind: "part", featureId: "pts", path: [1] },
      { kind: "feature", featureId: "l", path: [] },
      V("p", 9, 9),
    ]);
    expect(m.vertices).toEqual([
      [4, 4],
      [1, 1],
    ]);
    expect(m.lines).toEqual([
      [
        [0, 10],
        [0, 0],
      ],
      HOLE,
      [
        [5, 5],
        [6, 6],
        [7, 5],
      ],
    ]);
  });

  it("Covers: a vertex only by itself; a segment also by its ring, part or feature", () => {
    const S = (featureId: string, ...path: number[]): SelectionItem => ({ kind: "segment", featureId, path });
    const R = (featureId: string, ...path: number[]): SelectionItem => ({ kind: "ring", featureId, path });
    const whole: SelectionItem = { kind: "feature", featureId: "p", path: [] };
    expect(Covers(F("p"), [V("p", 1, 2)], V("p", 1, 2))).toBe(true);
    expect(Covers(F("p"), [S("p", 1, 3)], V("p", 1, 0))).toBe(false); // the end of a selected segment moves on its own
    expect(Covers(F("p"), [S("p", 1, 3)], V("p", 1, 1))).toBe(false);
    expect(Covers(F("p"), [whole], V("p", 0, 1))).toBe(false); // a vertex of a whole shape moves on its own
    expect(Covers(F("p"), [whole], S("p", 0, 1))).toBe(true);
    expect(Covers(F("p"), [R("p", 1)], S("p", 1, 0))).toBe(true);
    expect(Covers(F("p"), [R("p", 1)], S("p", 0, 0))).toBe(false);
    expect(Covers(F("mp"), [R("mp", 1, 0)], S("mp", 1, 0, 0))).toBe(true);
    expect(Covers(F("mp"), [R("mp", 1, 0)], S("mp", 0, 0, 0))).toBe(false);
    expect(Covers(F("ml"), [{ kind: "part", featureId: "ml", path: [1] }], S("ml", 1, 1))).toBe(true);
    expect(Covers(F("l"), [S("l", 0)], V("l", 1))).toBe(false);
    expect(Covers(F("l"), [V("l", 1)], S("l", 0))).toBe(false); // one end is not the segment
  });
});
