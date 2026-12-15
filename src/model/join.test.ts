import { describe, expect, it } from "vitest";
import { CanJoinLines, JoinLines } from "./join.js";
import type { DrawCollection, SelectionItem } from "./types.js";

// What the golden tests (fixtures/join-lines) do not cover: CanJoinLines, and the cost on long lines

const VALUE: DrawCollection = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      id: "l",
      properties: {},
      geometry: {
        type: "LineString",
        coordinates: [
          [0, 0],
          [1, 0],
          [2, 0],
        ],
      },
    },
    {
      type: "Feature",
      id: 2,
      properties: {},
      geometry: {
        type: "LineString",
        coordinates: [
          [2, 0],
          [3, 0],
        ],
      },
    },
    {
      type: "Feature",
      id: "m",
      properties: {},
      geometry: {
        type: "MultiLineString",
        coordinates: [
          [
            [0, 1],
            [1, 1],
          ],
          [
            [2, 1],
            [3, 1],
          ],
        ],
      },
    },
    {
      type: "Feature",
      id: "p",
      properties: {},
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [0, 5],
            [1, 5],
            [1, 6],
            [0, 5],
          ],
        ],
      },
    },
  ],
};
const I = (kind: SelectionItem["kind"], featureId: string | number, path: number[] = []): SelectionItem => ({ kind, featureId, path });

describe("CanJoinLines", () => {
  it("two lines or more, and nothing but lines", () => {
    expect(CanJoinLines(VALUE, [])).toBe(false);
    expect(CanJoinLines(VALUE, [I("feature", "l")])).toBe(false);
    // Two segments and a vertex of one LineString are one line
    expect(CanJoinLines(VALUE, [I("segment", "l", [0]), I("segment", "l", [1]), I("vertex", "l", [2])])).toBe(false);
    expect(CanJoinLines(VALUE, [I("segment", "l", [1]), I("feature", 2)])).toBe(true);
    // A whole MultiLineString with two parts; one of its parts is one line
    expect(CanJoinLines(VALUE, [I("feature", "m")])).toBe(true);
    expect(CanJoinLines(VALUE, [I("part", "m", [1]), I("segment", "m", [1, 0])])).toBe(false);
    expect(CanJoinLines(VALUE, [I("part", "m", [1]), I("vertex", "m", [0, 1])])).toBe(true);
    expect(CanJoinLines(VALUE, [I("feature", "l"), I("feature", 2), I("feature", "p")])).toBe(false);
    // "2" is not 2
    expect(CanJoinLines(VALUE, [I("feature", "l"), I("feature", "2")])).toBe(false);
  });
});

describe("JoinLines on long lines", () => {
  it("looks only at the ends, and compares only segments whose boxes overlap", () => {
    const n = 50_000;
    const a = Array.from({ length: n }, (_, i) => [i * 1e-4, Math.sin(i / 10) * 1e-3]);
    const b = Array.from({ length: n }, (_, i) => [(n + i) * 1e-4, 0.01 + Math.sin(i / 10) * 1e-3]);
    const value: DrawCollection = {
      type: "FeatureCollection",
      features: [
        { type: "Feature", id: "a", properties: {}, geometry: { type: "LineString", coordinates: a } },
        { type: "Feature", id: "b", properties: {}, geometry: { type: "LineString", coordinates: b } },
      ],
    };
    // The fastest of three runs: the first one also pays for compiling the code, which on a shared CI runner can take
    // longer than the join itself
    const Run = () => JoinLines(value, [], [I("feature", "a"), I("feature", "b")], { trim: 100_000, merge: 10 });
    let ms = Infinity;
    let r = Run();
    for (let i = 0; i < 3; i++) {
      const t = performance.now();
      r = Run();
      ms = Math.min(ms, performance.now() - t);
    }
    expect(r.ok && (r.value.value.features[0]!.geometry.coordinates as unknown[]).length).toBe(2 * n);
    expect(ms).toBeLessThan(50);
  });
});
