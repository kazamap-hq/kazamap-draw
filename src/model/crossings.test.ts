import { describe, expect, it } from "vitest";
import type { Feature, Position } from "geojson";
import { CrossingWatch, PartCrossings } from "./crossings.js";
import { Move, MovingVertices } from "./edit.js";
import { ToCollection } from "./input.js";
import type { DrawCollection, Selection } from "./types.js";
import { NewSelfIntersections, ValidateFeature } from "./validate.js";

// The live check has to give the validator's answer: for a shape that did not cross itself, the moving
// segments cross somewhere exactly when ValidateFeature finds a self-intersection, at the same points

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

const WITH_HOLE = Collection({ type: "Feature", id: "a", properties: {}, geometry: { type: "Polygon", coordinates: [SQUARE, HOLE] } });
const LINE = Collection({
  type: "Feature",
  id: "l",
  properties: {},
  geometry: {
    type: "LineString",
    coordinates: [
      [0, 0],
      [10, 0],
      [10, 5],
      [5, 5],
    ],
  },
});

const Sorted = (points: Position[]) => points.map((p) => p.join(",")).sort();

/** Moves the selection by delta and compares the live check with the validator */
function Compare(value: DrawCollection, selection: Selection, delta: [number, number]) {
  const targets = MovingVertices(value, selection);
  if (!targets.ok) throw new Error(targets.reason);
  const moved = Move(value, selection, delta);
  if (!moved.ok) throw new Error(moved.reason);
  const live = new CrossingWatch(value, targets.value).find(moved.value.value);
  const validator = ValidateFeature(moved.value.value.features[0]!).flatMap((i) => i.points ?? []);
  return { live: Sorted(live.points), validator: Sorted(validator), segments: live.segments.length };
}

describe("CrossingWatch", () => {
  it("gives the validator's answer for every vertex of a polygon with a hole, moved over a grid (touching included)", () => {
    let crossed = 0;
    for (const [ring, count] of [
      [0, 4],
      [1, 4],
    ] as const) {
      for (let i = 0; i < count; i++) {
        for (let x = -2; x <= 12; x += 1) {
          for (let y = -2; y <= 12; y += 1) {
            const start = (ring === 0 ? SQUARE : HOLE)[i]!;
            const r = Compare(WITH_HOLE, [{ kind: "vertex", featureId: "a", path: [ring, i] }], [x - start[0]!, y - start[1]!]);
            expect(r.live, `ring ${ring} vertex ${i} to ${x},${y}`).toEqual(r.validator);
            if (r.live.length > 0) crossed++;
          }
        }
      }
    }
    expect(crossed).toBeGreaterThan(100); // the grid did cross (also at the hole's corners: touching)
  });

  it("a segment and a ring moved as a whole; a line", () => {
    for (let d = -6; d <= 8; d += 0.5) {
      const seg = Compare(WITH_HOLE, [{ kind: "segment", featureId: "a", path: [1, 1] }], [d, d / 2]);
      expect(seg.live).toEqual(seg.validator);
      const hole = Compare(WITH_HOLE, [{ kind: "ring", featureId: "a", path: [1] }], [d, -d / 3]);
      expect(hole.live).toEqual(hole.validator);
      const line = Compare(LINE, [{ kind: "vertex", featureId: "l", path: [3] }], [d, -d]);
      expect(line.live).toEqual(line.validator);
    }
    // the hole over the outer ring's left edge: the crossing segments of both rings
    const r = Compare(WITH_HOLE, [{ kind: "ring", featureId: "a", path: [1] }], [-3, 0]);
    expect(r.live).toEqual(["0,2", "0,4"]);
    expect(r.segments).toBe(3); // the outer ring's left edge and the hole's two horizontal edges
  });

  it("a whole shape moving does not compare its own segments (nothing changes between them)", () => {
    const bow = Collection({
      type: "Feature",
      id: "b",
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
    });
    const targets = MovingVertices(bow, [{ kind: "feature", featureId: "b", path: [] }]);
    const moved = Move(bow, [{ kind: "feature", featureId: "b", path: [] }], [1, 1]);
    expect(targets.ok && moved.ok && new CrossingWatch(bow, targets.value).find(moved.value.value).points).toEqual([]);
    // the whole part (the validator, a shape being drawn)
    expect(PartCrossings((bow.features[0]!.geometry as { coordinates: Position[][] }).coordinates, true).points).toEqual([[1, 1]]);
  });
});

describe("ValidateFeature on vertical edges (line-intersect's sweepline missed these)", () => {
  it("a vertex on a vertical edge of its own ring; a hole along the outer ring's left edge", () => {
    const touch = Collection({
      type: "Feature",
      id: "t",
      properties: {},
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [0, 0],
            [0, 1],
            [10, 10],
            [0, 10],
            [0, 0],
          ],
        ],
      },
    });
    expect(ValidateFeature(touch.features[0]!)).toEqual([{ kind: "self-intersection", featureId: "t", path: [], points: [[0, 1]] }]);
    const along = Collection({
      type: "Feature",
      id: "h",
      properties: {},
      geometry: {
        type: "Polygon",
        coordinates: [
          SQUARE,
          [
            [0, 3],
            [0, 5],
            [2, 5],
            [2, 3],
            [0, 3],
          ],
        ],
      },
    });
    expect(Sorted(ValidateFeature(along.features[0]!)[0]!.points!)).toEqual(["0,3", "0,5"]);
  });
});

describe("NewSelfIntersections", () => {
  const Bow = (id: string, x: number): Feature => ({
    type: "Feature",
    id,
    properties: {},
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [x, 0],
          [x + 2, 2],
          [x + 2, 0],
          [x, 2],
          [x, 0],
        ],
      ],
    },
  });
  const Box = (id: string, x: number): Feature => ({
    type: "Feature",
    id,
    properties: {},
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [x, 0],
          [x + 2, 0],
          [x + 2, 2],
          [x, 2],
          [x, 0],
        ],
      ],
    },
  });

  it("a part that did not cross itself and does now; a new feature; not one that crossed already", () => {
    const before = Collection(Box("a", 0), Bow("b", 10));
    expect(NewSelfIntersections(before, before)).toEqual([]);
    const after = Collection(Bow("a", 0), Bow("b", 10), Bow("c", 20));
    expect(NewSelfIntersections(before, after).map((i) => i.featureId)).toEqual(["a", "c"]);
  });

  it("by part: a Multi*'s part that crossed already does not hide a new one in another part", () => {
    const Multi = (a: Feature, b: Feature): Feature => ({
      type: "Feature",
      id: "m",
      properties: {},
      geometry: { type: "MultiPolygon", coordinates: [(a.geometry as { coordinates: Position[][] }).coordinates, (b.geometry as { coordinates: Position[][] }).coordinates] },
    });
    const before = Collection(Multi(Bow("x", 0), Box("y", 10)));
    expect(NewSelfIntersections(before, Collection(Multi(Bow("x", 0), Bow("y", 10)))).map((i) => i.path)).toEqual([[1]]);
    expect(NewSelfIntersections(before, Collection(Multi(Bow("x", 1), Box("y", 10))))).toEqual([]);
  });
});
