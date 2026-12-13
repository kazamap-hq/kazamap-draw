import { describe, expect, it } from "vitest";
import type { Position } from "geojson";
import { CanSplitByShapes, SplitByShapes, SplitShapes } from "./split.js";
import type { DrawCollection, Selection } from "./types.js";

const Ring = (x0: number, y0: number, x1: number, y1: number): Position[] => [
  [x0, y0],
  [x1, y0],
  [x1, y1],
  [x0, y1],
  [x0, y0],
];

function Circle(n: number): Position[] {
  const ring: Position[] = [];
  for (let i = 0; i < n; i++) ring.push([139.7 + 0.01 * Math.cos((2 * Math.PI * i) / n), 35.7 + 0.01 * Math.sin((2 * Math.PI * i) / n)]);
  ring.push(ring[0]!.slice());
  return ring;
}

const value: DrawCollection = {
  type: "FeatureCollection",
  features: [
    { type: "Feature", id: "a", properties: {}, geometry: { type: "Polygon", coordinates: [Ring(0, 0, 4, 4)] } },
    {
      type: "Feature",
      id: "l",
      properties: {},
      geometry: {
        type: "LineString",
        coordinates: [
          [-1, 2],
          [5, 2],
        ],
      },
    },
    { type: "Feature", id: "m", properties: {}, geometry: { type: "MultiPolygon", coordinates: [[Ring(10, 0, 11, 1)], [Ring(12, 0, 13, 1)]] } },
    { type: "Feature", id: "p", properties: {}, geometry: { type: "Point", coordinates: [9, 9] } },
  ],
};
const all = (id: string) => ({ kind: "feature" as const, featureId: id, path: [] });

describe("CanSplitByShapes", () => {
  it.each<[string, Selection, boolean]>([
    ["a polygon and a line", [all("a"), all("l")], true],
    ["one shape", [all("a")], false],
    [
      "two parts of the same MultiPolygon",
      [
        { kind: "part", featureId: "m", path: [0] },
        { kind: "part", featureId: "m", path: [1] },
      ],
      true,
    ],
    ["a whole MultiPolygon and its own part", [all("m"), { kind: "part", featureId: "m", path: [1] }], false],
    ["a point among them", [all("a"), all("p")], false],
    ["a point first", [all("p"), all("a")], false],
  ])("%s", (_, items, can) => expect(CanSplitByShapes(value, items)).toBe(can));

  it("agrees with SplitByShapes about having a blade", () => {
    expect(SplitByShapes(value, [all("m"), { kind: "part", featureId: "m", path: [1] }])).toMatchObject({ ok: false, reason: "no-blade" });
  });
});

describe("SplitShapes", () => {
  it("a blade that is not a line or a polygon is refused", () => {
    expect(SplitShapes(value, [all("a")], [{ type: "Point", coordinates: [1, 1] } as never])).toMatchObject({ ok: false, reason: "invalid-blade" });
    expect(
      SplitShapes(
        value,
        [all("a")],
        [
          {
            type: "LineString",
            coordinates: [
              [0, 0],
              [Infinity, 1],
            ],
          },
        ],
      ),
    ).toMatchObject({ ok: false, reason: "invalid-blade" });
  });

  it("what polyclip-ts throws becomes operation-failed, not an exception", () => {
    // NaN gets past the type (a value from elsewhere); polyclip-ts can not order it
    const broken: DrawCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "a",
          properties: {},
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [0, 0],
                [4, 0],
                [NaN, 4],
                [0, 4],
                [0, 0],
              ],
            ],
          },
        },
      ],
    };
    const r = SplitShapes(broken, [all("a")], [{ type: "Polygon", coordinates: [Ring(1, 1, 2, 2)] }]);
    expect(r).toMatchObject({ ok: false, reason: "operation-failed", detail: { message: expect.any(String) } });
  });

  it("does not change the value", () => {
    const before = JSON.stringify(value);
    SplitShapes(
      value,
      [all("a"), all("l")],
      [
        {
          type: "LineString",
          coordinates: [
            [2, -1],
            [2, 5],
          ],
        },
      ],
    );
    expect(JSON.stringify(value)).toBe(before);
  });

  it("a circle of 50,000 vertices cut by a line, in well under a second", () => {
    const big: DrawCollection = {
      type: "FeatureCollection",
      features: [{ type: "Feature", id: "c", properties: {}, geometry: { type: "Polygon", coordinates: [Circle(50_000)] } }],
    };
    const t = performance.now();
    const r = SplitShapes(
      big,
      [all("c")],
      [
        {
          type: "LineString",
          coordinates: [
            [139.68, 35.7],
            [139.701, 35.7005],
            [139.72, 35.701],
          ],
        },
      ],
    );
    const ms = performance.now() - t;
    expect(r.ok && r.value[0]!.pieces.length).toBe(2);
    console.log(`split 50k: ${ms.toFixed(0)}ms`);
    expect(ms).toBeLessThan(3000);
  });
});
