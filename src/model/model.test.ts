import { describe, expect, it } from "vitest";
import type { Feature, FeatureCollection, Polygon, Position } from "geojson";
import { Move } from "./edit.js";
import { LinkedVertices } from "./linked.js";
import { SameJson } from "./equal.js";
import { AssignIds, FromCollection, SINGLE_FEATURE_ID, ToCollection } from "./input.js";
import { ExternalPath, NormalizePath } from "./path.js";
import { CheckPrecision, Round } from "./precision.js";
import type { DrawCollection, EditableType } from "./types.js";
import { Validate, ValidateFeature } from "./validate.js";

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

describe("rounding", () => {
  it("rounds to decimal places, and makes -0 into 0", () => {
    expect(Round(139.123456789, 7)).toBe(139.1234568);
    expect(Round(-0.00000001, 7)).toBe(0);
    expect(Object.is(Round(-0.00000001, 7), 0)).toBe(true);
    expect(Round(35.5, 0)).toBe(36);
  });

  it("throws if the precision is not an integer from 0 to 12", () => {
    expect(CheckPrecision(0)).toBe(0);
    expect(CheckPrecision(12)).toBe(12);
    expect(() => CheckPrecision(13)).toThrow(RangeError);
    expect(() => CheckPrecision(-1)).toThrow(RangeError);
    expect(() => CheckPrecision(1.5)).toThrow(RangeError);
  });
});

describe("paths", () => {
  const cases: [EditableType, number[], [number, number, number]][] = [
    ["Point", [], [0, 0, 0]],
    ["MultiPoint", [2], [2, 0, 0]],
    ["LineString", [3], [0, 0, 3]],
    ["MultiLineString", [1, 3], [1, 0, 3]],
    ["Polygon", [1, 3], [0, 1, 3]],
    ["MultiPolygon", [2, 1, 3], [2, 1, 3]],
  ];
  it.each(cases)("%s：%j ⇔ %j", (type, path, normal) => {
    expect(NormalizePath(type, path)).toEqual(normal);
    expect(ExternalPath(type, normal)).toEqual(path);
  });

  it("is null for a length that does not fit the type, a negative number or a non-integer", () => {
    expect(NormalizePath("Polygon", [0])).toBeNull();
    expect(NormalizePath("LineString", [-1])).toBeNull();
    expect(NormalizePath("LineString", [0.5])).toBeNull();
  });
});

describe("input and output", () => {
  it("FeatureCollection: returns a reason if a feature has no id (does not assign one on its own)", () => {
    const fc: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        { type: "Feature", id: "a", properties: {}, geometry: { type: "Point", coordinates: [0, 0] } },
        { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [1, 1] } },
      ],
    };
    expect(ToCollection(fc)).toMatchObject({ ok: false, reason: "missing-id", detail: { indices: [1] } });
    // Passes once AssignIds assigns them. Existing ids are not changed
    let n = 0;
    const assigned = AssignIds(fc, () => `new-${n++}`);
    expect(assigned.features.map((f) => f.id)).toEqual(["a", "new-0"]);
    expect(ToCollection(assigned).ok).toBe(true);
  });

  it("FeatureCollection: returns a reason if ids are duplicated", () => {
    const f: Feature = { type: "Feature", id: 1, properties: {}, geometry: { type: "Point", coordinates: [0, 0] } };
    expect(ToCollection({ type: "FeatureCollection", features: [f, f] })).toMatchObject({ ok: false, reason: "duplicate-id", detail: { ids: [1] } });
  });

  it("returns a reason for shapes it does not accept", () => {
    expect(ToCollection({ type: "GeometryCollection", geometries: [] })).toMatchObject({ ok: false, reason: "unsupported-geometry" });
    expect(ToCollection({ type: "Feature", properties: {}, geometry: null as never })).toMatchObject({ ok: false, reason: "unsupported-geometry" });
    expect(
      ToCollection({
        type: "Polygon",
        coordinates: [
          [
            [0, 0],
            [1, "x"],
          ],
        ],
      } as never),
    ).toMatchObject({ ok: false, reason: "invalid-coordinates" });
    expect(
      ToCollection({
        type: "LineString",
        coordinates: [
          [0, 0],
          [1, Infinity],
        ],
      }),
    ).toMatchObject({ ok: false, reason: "invalid-coordinates" });
    expect(ToCollection({ type: "Point", coordinates: [[0, 0]] } as never)).toMatchObject({ ok: false, reason: "invalid-coordinates" });
    expect(ToCollection({ type: "Nope" } as never)).toMatchObject({ ok: false, reason: "not-geojson" });
  });

  it("only rounds the precision (does not reject). Does not modify the input", () => {
    const g: Polygon = {
      type: "Polygon",
      coordinates: [
        [
          [0.123456789012, 0],
          [1, 0],
          [1, 1],
          [0.123456789012, 0],
        ],
      ],
    };
    const before = JSON.stringify(g);
    const r = ToCollection(g, { precision: 9 });
    expect(r.ok && r.value.value.features[0]!.geometry.coordinates).toEqual([
      [
        [0.123456789, 0],
        [1, 0],
        [1, 1],
        [0.123456789, 0],
      ],
    ]);
    expect(JSON.stringify(g)).toBe(before);
  });

  it("Geometry gets a temporary id inside, and is returned wrapped in a Feature without an id", () => {
    const r = ToCollection({ type: "Point", coordinates: [1, 2] });
    if (!r.ok) throw new Error(r.reason);
    expect(r.value.value.features[0]!.id).toBe(SINGLE_FEATURE_ID);
    expect(FromCollection(r.value.value, r.value.shape)).toEqual({
      ok: true,
      value: { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [1, 2] } },
    });
  });

  it("Feature: without an id, gets a temporary id that is removed on output. An existing id stays. properties are not touched", () => {
    const noId: Feature = { type: "Feature", properties: { a: 1 }, geometry: { type: "Point", coordinates: [1, 2] } };
    const r1 = ToCollection(noId);
    if (!r1.ok) throw new Error(r1.reason);
    expect(FromCollection(r1.value.value, r1.value.shape)).toEqual({ ok: true, value: noId });

    const withId: Feature = { ...noId, id: "x" };
    const r2 = ToCollection(withId);
    if (!r2.ok) throw new Error(r2.reason);
    expect(r2.value.shape).toEqual({ type: "Feature", assignedId: false });
    expect(FromCollection(r2.value.value, r2.value.shape)).toEqual({ ok: true, value: withId });
  });

  it("returns a reason without changing the shape when a Feature input no longer has exactly one feature", () => {
    const r = ToCollection({ type: "Point", coordinates: [1, 2] });
    if (!r.ok) throw new Error(r.reason);
    const two = { ...r.value.value, features: [...r.value.value.features, { ...r.value.value.features[0]!, id: "b" }] };
    expect(FromCollection(two, r.value.shape)).toMatchObject({ ok: false, reason: "not-single-feature" });
  });
});

describe("validation (reports only)", () => {
  it("reports nothing for a polygon with holes or a valid line", () => {
    expect(
      Validate(
        Collection(
          { type: "Feature", id: "p", properties: {}, geometry: { type: "Polygon", coordinates: [SQUARE, HOLE] } },
          {
            type: "Feature",
            id: "l",
            properties: {},
            geometry: {
              type: "LineString",
              coordinates: [
                [0, 0],
                [1, 1],
                [2, 0],
              ],
            },
          },
          {
            type: "Feature",
            id: "pt",
            properties: {},
            geometry: {
              type: "MultiPoint",
              coordinates: [
                [0, 0],
                [0, 0],
              ],
            },
          },
        ),
      ),
    ).toEqual([]);
  });

  it("polygon self-intersection (bowtie), and a hole sticking out of the outer ring", () => {
    const fc = Collection(
      {
        type: "Feature",
        id: "bow",
        properties: {},
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [0, 0],
              [2, 2],
              [2, 0],
              [0, 2],
              [0, 0],
            ],
          ],
        },
      },
      {
        type: "Feature",
        id: "out",
        properties: {},
        geometry: {
          type: "Polygon",
          coordinates: [
            SQUARE,
            [
              [8, 2],
              [12, 2],
              [12, 4],
              [8, 4],
              [8, 2],
            ],
          ],
        },
      },
    );
    expect(Validate(fc)).toEqual([
      { kind: "self-intersection", featureId: "bow", path: [], points: [[1, 1]] },
      {
        kind: "self-intersection",
        featureId: "out",
        path: [],
        points: expect.arrayContaining([
          [10, 2],
          [10, 4],
        ]),
      },
    ]);
  });

  it("line self-intersection is per line (crossings between the lines of a MultiLineString do not count)", () => {
    const fc = Collection({
      type: "Feature",
      id: "ml",
      properties: {},
      geometry: {
        type: "MultiLineString",
        coordinates: [
          [
            [0, 0],
            [2, 2],
          ],
          [
            [0, 2],
            [2, 0],
          ],
          [
            [0, 0],
            [2, 2],
            [2, 0],
            [0, 2],
          ],
        ],
      },
    });
    expect(Validate(fc)).toEqual([{ kind: "self-intersection", featureId: "ml", path: [2], points: [[1, 1]] }]);
  });

  it("reports rings that are not closed and too few vertices. Does not change the shape", () => {
    const fc = Collection(
      {
        type: "Feature",
        id: "open",
        properties: {},
        geometry: {
          type: "MultiPolygon",
          coordinates: [
            [SQUARE],
            [
              [
                [0, 0],
                [1, 0],
                [1, 1],
                [0, 1],
              ],
            ],
          ],
        },
      },
      {
        type: "Feature",
        id: "short",
        properties: {},
        geometry: {
          type: "Polygon",
          coordinates: [
            SQUARE,
            [
              [2, 2],
              [3, 3],
              [2, 2],
            ],
          ],
        },
      },
      { type: "Feature", id: "dot", properties: {}, geometry: { type: "LineString", coordinates: [[0, 0]] } },
    );
    const before = JSON.stringify(fc);
    expect(Validate(fc)).toEqual([
      { kind: "ring-not-closed", featureId: "open", path: [1, 0] },
      { kind: "too-few-vertices", featureId: "short", path: [1] },
      { kind: "too-few-vertices", featureId: "dot", path: [] },
    ]);
    expect(JSON.stringify(fc)).toBe(before);
  });
});

describe("cost and copying", () => {
  // A polygon with 50,000 vertices (2 holes)
  function Ring(n: number, r: number, cx: number, cy: number): Position[] {
    const c: Position[] = [];
    for (let i = 0; i < n; i++) {
      const a = (i / n) * 2 * Math.PI;
      c.push([Round(cx + r * Math.cos(a), 7), Round(cy + r * Math.sin(a), 7)]);
    }
    return [...c, c[0]!.slice()];
  }
  const big = Collection(
    {
      type: "Feature",
      id: "big",
      properties: {},
      geometry: { type: "Polygon", coordinates: [Ring(40000, 0.1, 139.7, 35.6), Ring(5000, 0.02, 139.67, 35.6), Ring(5000, 0.02, 139.73, 35.6)] },
    },
    { type: "Feature", id: "other", properties: {}, geometry: { type: "Point", coordinates: [0, 0] } },
  );

  it("moving a vertex copies only the changed ring (other rings and features are the same objects)", () => {
    const r = Move(big, [{ kind: "vertex", featureId: "big", path: [1, 10] }], [0.001, 0]);
    if (!r.ok) throw new Error(r.reason);
    const before = big.features[0]!.geometry as Polygon;
    const after = r.value.value.features[0]!.geometry as Polygon;
    expect(after.coordinates[0]).toBe(before.coordinates[0]);
    expect(after.coordinates[1]).not.toBe(before.coordinates[1]);
    expect(after.coordinates[2]).toBe(before.coordinates[2]);
    expect(r.value.value.features[1]).toBe(big.features[1]);
  });

  it("on a 50,000-vertex polygon, moving a vertex takes a few ms and validation is cheap enough to run once at the end of an operation", () => {
    let t = performance.now();
    for (let i = 0; i < 20; i++) Move(big, [{ kind: "vertex", featureId: "big", path: [0, i] }], [0.0001, 0]);
    const move = (performance.now() - t) / 20;
    t = performance.now();
    const issues = ValidateFeature(big.features[0]!);
    const validate = performance.now() - t;
    expect(issues).toEqual([]);
    // Typically: move about 0.03ms, validate about 43ms. Fails only on an order-of-magnitude change, so a slow CI still passes
    expect(move).toBeLessThan(20);
    expect(validate).toBeLessThan(1000);
  });
  it("on a 50,000-vertex value, the linked vertices are found within a frame (the index once per value, then a lookup)", () => {
    const value = { ...big, features: [...big.features] }; // a value of its own: no index built for it yet
    let t = performance.now();
    const first = LinkedVertices(value, [{ kind: "vertex", featureId: "big", path: [0, 0] }]);
    const build = performance.now() - t;
    t = performance.now();
    for (let i = 0; i < 20; i++) LinkedVertices(value, [{ kind: "vertex", featureId: "big", path: [0, i] }]);
    const lookup = (performance.now() - t) / 20;
    // The first vertex of a ring is not linked to its closing position
    expect(first).toEqual({ ok: true, value: [] });
    // Typically: build about 16ms, lookup about 0.01ms. Fails only on an order-of-magnitude change
    expect(build).toBeLessThan(200);
    expect(lookup).toBeLessThan(20);
  });
});

describe("SameJson", () => {
  it("compares JSON values by content: keys in any order, arrays in order", () => {
    expect(SameJson({ a: [1, [2, 3]], b: { c: null } }, { b: { c: null }, a: [1, [2, 3]] })).toBe(true);
    expect(SameJson({ a: [1, 2] }, { a: [2, 1] })).toBe(false);
    expect(SameJson({ a: 1 }, { a: 1, b: undefined })).toBe(false);
    expect(SameJson([1], { 0: 1 })).toBe(false);
    expect(SameJson(null, {})).toBe(false);
  });
});
