import { describe, expect, it } from "vitest";
import type { Position } from "geojson";
import { CanSubtractPolygons, CanUnionPolygons, SubtractPolygons, UnionPolygons } from "./polygons.js";
import type { DrawCollection, SelectionItem } from "./types.js";

// What the golden tests (fixtures/union-polygons, subtract-polygons) do not cover: CanUnionPolygons,
// CanSubtractPolygons, what polyclip-ts throws, and the cost on polygons with many vertices

const Square = (x: number, y: number, s: number): Position[] => [
  [x, y],
  [x + s, y],
  [x + s, y + s],
  [x, y + s],
  [x, y],
];

const VALUE: DrawCollection = {
  type: "FeatureCollection",
  features: [
    { type: "Feature", id: "p", properties: {}, geometry: { type: "Polygon", coordinates: [Square(0, 0, 4), Square(1, 1, 1).reverse()] } },
    { type: "Feature", id: 2, properties: {}, geometry: { type: "Polygon", coordinates: [Square(3, 3, 2)] } },
    { type: "Feature", id: "m", properties: {}, geometry: { type: "MultiPolygon", coordinates: [[Square(10, 0, 1)], [Square(12, 0, 1)]] } },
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
  ],
};

const I = (kind: SelectionItem["kind"], featureId: string | number, path: number[] = []): SelectionItem => ({ kind, featureId, path });

describe("CanUnionPolygons / CanSubtractPolygons", () => {
  it("two polygons (parts) or more, only in polygons; something besides the first shape to subtract", () => {
    expect(CanUnionPolygons(VALUE, [])).toBe(false);
    expect(CanSubtractPolygons(VALUE, [])).toBe(false);
    // A polygon, with its hole and a vertex: one polygon
    expect(CanUnionPolygons(VALUE, [I("feature", "p"), I("ring", "p", [1]), I("vertex", "p", [0, 2])])).toBe(false);
    expect(CanUnionPolygons(VALUE, [I("feature", "p"), I("segment", 2, [0, 0])])).toBe(true);
    expect(CanSubtractPolygons(VALUE, [I("feature", "p"), I("segment", 2, [0, 0])])).toBe(true);
    // A whole MultiPolygon with two parts: two polygons to combine, nothing to subtract from it
    expect(CanUnionPolygons(VALUE, [I("feature", "m")])).toBe(true);
    expect(CanSubtractPolygons(VALUE, [I("feature", "m")])).toBe(false);
    expect(CanSubtractPolygons(VALUE, [I("feature", "m"), I("part", "m", [1])])).toBe(false);
    expect(CanSubtractPolygons(VALUE, [I("part", "m", [0]), I("vertex", "m", [1, 0, 2])])).toBe(true);
    // A line among them
    expect(CanUnionPolygons(VALUE, [I("feature", "p"), I("feature", 2), I("feature", "l")])).toBe(false);
    expect(CanSubtractPolygons(VALUE, [I("feature", "p"), I("feature", "l")])).toBe(false);
    // "2" is not 2
    expect(CanUnionPolygons(VALUE, [I("feature", "p"), I("feature", "2")])).toBe(false);
  });
});

describe("what polyclip-ts throws", () => {
  it("becomes operation-failed with its message, not an exception", () => {
    // NaN gets past the type; polyclip-ts can not order it
    const value: DrawCollection = {
      type: "FeatureCollection",
      features: [
        { type: "Feature", id: "a", properties: {}, geometry: { type: "Polygon", coordinates: [Square(0, 0, 1)] } },
        {
          type: "Feature",
          id: "b",
          properties: {},
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [0, 0],
                [NaN, 0],
                [1, 1],
                [0, 0],
              ],
            ],
          },
        },
      ],
    };
    const r = UnionPolygons(value, [], [I("feature", "a"), I("feature", "b")]);
    expect(r).toMatchObject({ ok: false, reason: "operation-failed", detail: { message: expect.any(String) } });
  });
});

describe("on polygons with many vertices", () => {
  // polyclip-ts is the cost (about 0.6 s for two circles of 50,000 vertices each); the containment check
  // before it looks at the boxes first, so overlapping polygons are not compared twice more
  const Circle = (cx: number, n: number): Position[] => {
    const ring = Array.from({ length: n }, (_, i) => [cx + Math.cos((2 * Math.PI * i) / n), Math.sin((2 * Math.PI * i) / n)]);
    return [...ring, ring[0]!];
  };
  const Two = (n: number): DrawCollection => ({
    type: "FeatureCollection",
    features: [
      { type: "Feature", id: "a", properties: {}, geometry: { type: "Polygon", coordinates: [Circle(0, n)] } },
      { type: "Feature", id: "b", properties: {}, geometry: { type: "Polygon", coordinates: [Circle(1, n)] } },
    ],
  });

  it("10,000 vertices each: union and subtraction", () => {
    const value = Two(10_000);
    const items = [I("feature", "a"), I("feature", "b")];
    let t = performance.now();
    const u = UnionPolygons(value, [], items);
    const union = performance.now() - t;
    t = performance.now();
    const s = SubtractPolygons(value, [], items);
    const subtract = performance.now() - t;
    expect(u.ok && s.ok).toBe(true);
    expect(union).toBeLessThan(1000);
    expect(subtract).toBeLessThan(1000);
  });
});
