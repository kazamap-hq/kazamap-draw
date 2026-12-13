import { describe, expect, it } from "vitest";
import type { Position } from "geojson";
import { ConnectAt, ConnectionOf, ExtendLine, IsLineEnd } from "./connect.js";
import type { DrawCollection, DrawFeature, EditableGeometry } from "./types.js";

// Joining by snapping. The operations it calls (JoinLines, InsertVertex, UnionPolygons) have their own
// golden tests; these check which one is chosen, the feature kept, and the refusals

const F = (id: string | number, geometry: EditableGeometry): DrawFeature => ({ type: "Feature", id, properties: { id }, geometry });
const Line = (id: string, coordinates: Position[]) => F(id, { type: "LineString", coordinates });
const Square = (id: string, x: number, y: number, size = 10) =>
  F(id, {
    type: "Polygon",
    coordinates: [
      [
        [x, y],
        [x + size, y],
        [x + size, y + size],
        [x, y + size],
        [x, y],
      ],
    ],
  });
const FC = (...features: DrawFeature[]): DrawCollection => ({ type: "FeatureCollection", features });
const Geometry = (value: DrawCollection, id: string | number) => value.features.find((f) => f.id === id)?.geometry;

// c: 0 → 10 along y = 0; d starts at c's end; e: a vertical line ending on c's edge; m: two parts
const LINES = FC(
  Line("c", [
    [0, 0],
    [5, 0],
    [10, 0],
  ]),
  Line("d", [
    [10, 0],
    [20, 0],
  ]),
  Line("e", [
    [3, -5],
    [3, 0],
  ]),
  F("m", {
    type: "MultiLineString",
    coordinates: [
      [
        [0, 10],
        [10, 10],
      ],
      [
        [10, 10],
        [20, 10],
      ],
    ],
  }),
);

describe("ConnectionOf", () => {
  it("a line's end: onto another line's end joins, onto an edge adds a junction, onto a middle vertex is a junction already", () => {
    expect(ConnectionOf(LINES, { featureId: "d", path: [0] }, { kind: "vertex", ref: { featureId: "c", path: [2] } })).toBe("joinLines");
    expect(ConnectionOf(LINES, { featureId: "e", path: [1] }, { kind: "edge", ref: { featureId: "c", path: [0] } })).toBe("addJunction");
    expect(ConnectionOf(LINES, { featureId: "e", path: [1] }, { kind: "vertex", ref: { featureId: "c", path: [1] } })).toBe("junction");
    // The parts of one MultiLineString are other lines
    expect(ConnectionOf(LINES, { featureId: "m", path: [1, 0] }, { kind: "vertex", ref: { featureId: "m", path: [0, 1] } })).toBe("joinLines");
  });

  it("nothing: a vertex in the middle of a line, the same line, a line onto a polygon, an address that is not there", () => {
    const value = FC(...LINES.features, Square("s", 30, 0));
    expect(ConnectionOf(value, { featureId: "c", path: [1] }, { kind: "vertex", ref: { featureId: "d", path: [1] } })).toBeNull();
    expect(ConnectionOf(value, { featureId: "c", path: [2] }, { kind: "vertex", ref: { featureId: "c", path: [0] } })).toBeNull();
    expect(ConnectionOf(value, { featureId: "c", path: [2] }, { kind: "edge", ref: { featureId: "c", path: [0] } })).toBeNull();
    expect(ConnectionOf(value, { featureId: "d", path: [1] }, { kind: "vertex", ref: { featureId: "s", path: [0, 0] } })).toBeNull();
    expect(ConnectionOf(value, { featureId: "s", path: [0, 0] }, { kind: "vertex", ref: { featureId: "d", path: [1] } })).toBeNull();
    expect(ConnectionOf(value, { featureId: "x", path: [0] }, { kind: "vertex", ref: { featureId: "d", path: [1] } })).toBeNull();
  });

  it("a polygon's vertex onto another polygon (a vertex or an edge) combines; not onto its own part", () => {
    const value = FC(Square("a", 0, 0), Square("b", 10, 0));
    expect(ConnectionOf(value, { featureId: "b", path: [0, 0] }, { kind: "vertex", ref: { featureId: "a", path: [0, 1] } })).toBe("unionPolygons");
    expect(ConnectionOf(value, { featureId: "b", path: [0, 0] }, { kind: "edge", ref: { featureId: "a", path: [0, 1] } })).toBe("unionPolygons");
    expect(ConnectionOf(value, { featureId: "b", path: [0, 0] }, { kind: "edge", ref: { featureId: "b", path: [0, 2] } })).toBeNull();
  });

  it("IsLineEnd: the first and the last vertex of a line or a part", () => {
    expect(IsLineEnd(LINES, { featureId: "c", path: [0] })).toBe(true);
    expect(IsLineEnd(LINES, { featureId: "c", path: [2] })).toBe(true);
    expect(IsLineEnd(LINES, { featureId: "c", path: [1] })).toBe(false);
    expect(IsLineEnd(LINES, { featureId: "m", path: [1, 1] })).toBe(true);
    expect(IsLineEnd(FC(Square("s", 0, 0)), { featureId: "s", path: [0, 0] })).toBe(false);
  });
});

describe("ConnectAt", () => {
  it("joins the lines: the line snapped to keeps its feature and direction, the one moved goes", () => {
    // d was moved so that its last end is on c's first end (d runs towards c, the other way round)
    const value = FC(
      Line("c", [
        [0, 0],
        [10, 0],
      ]),
      Line("d", [
        [-10, 5],
        [0, 0],
      ]),
    );
    const r = ConnectAt(
      value,
      [{ kind: "vertex", featureId: "d", path: [1] }],
      { featureId: "d", path: [1] },
      { kind: "vertex", ref: { featureId: "c", path: [0] }, position: [0, 0] },
    );
    expect(r).toMatchObject({ ok: true, value: { connection: "joinLines", selection: [{ kind: "feature", featureId: "c", path: [] }] } });
    if (!r.ok) return;
    expect(r.value.value.features.map((f) => f.id)).toEqual(["c"]);
    expect(Geometry(r.value.value, "c")).toEqual({
      type: "LineString",
      coordinates: [
        [-10, 5],
        [0, 0],
        [10, 0],
      ],
    });
    expect(r.value.value.features[0]!.properties).toEqual({ id: "c" });
  });

  it("joins the parts of one MultiLineString", () => {
    const r = ConnectAt(LINES, [], { featureId: "m", path: [1, 0] }, { kind: "vertex", ref: { featureId: "m", path: [0, 1] }, position: [10, 10] });
    expect(r.ok && Geometry(r.value.value, "m")).toEqual({
      type: "MultiLineString",
      coordinates: [
        [
          [0, 10],
          [10, 10],
          [20, 10],
        ],
      ],
    });
  });

  it("a T junction: the line snapped to gets a vertex at the point (rounded); the selection's addresses move past it", () => {
    const value = FC(
      Line("c", [
        [0, 0],
        [10, 0],
      ]),
      Line("e", [
        [3, -5],
        [3.123456789, 0],
      ]),
    );
    const selection = [
      { kind: "vertex" as const, featureId: "e", path: [1] },
      { kind: "vertex" as const, featureId: "c", path: [1] },
    ];
    const r = ConnectAt(value, selection, { featureId: "e", path: [1] }, { kind: "edge", ref: { featureId: "c", path: [0] }, position: [3.123456789, 0] });
    expect(r).toMatchObject({ ok: true, value: { connection: "addJunction" } });
    if (!r.ok) return;
    expect(Geometry(r.value.value, "c")).toEqual({
      type: "LineString",
      coordinates: [
        [0, 0],
        [3.1234568, 0],
        [10, 0],
      ],
    });
    expect(Geometry(r.value.value, "e")).toBe(value.features[1]!.geometry); // not touched
    expect(r.value.selection).toEqual([
      { kind: "vertex", featureId: "e", path: [1] },
      { kind: "vertex", featureId: "c", path: [2] },
    ]);
  });

  it("onto a vertex in the middle of a line: nothing more to do", () => {
    const r = ConnectAt(LINES, [], { featureId: "e", path: [1] }, { kind: "vertex", ref: { featureId: "c", path: [1] }, position: [5, 0] });
    expect(r).toEqual({ ok: true, value: { value: LINES, selection: [], connection: "junction" } });
  });

  it("combines polygons that share an edge; the one snapped to keeps its feature", () => {
    const value = FC(Square("a", 0, 0), Square("b", 10, 0));
    const r = ConnectAt(value, [], { featureId: "b", path: [0, 0] }, { kind: "vertex", ref: { featureId: "a", path: [0, 1] }, position: [10, 0] });
    expect(r).toMatchObject({ ok: true, value: { connection: "unionPolygons", selection: [{ kind: "feature", featureId: "a", path: [] }] } });
    if (!r.ok) return;
    expect(r.value.value.features.map((f) => f.id)).toEqual(["a"]);
    expect(Geometry(r.value.value, "a")).toEqual({
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [20, 0],
          [20, 10],
          [0, 10],
          [0, 0],
        ],
      ],
    });
  });

  it("combines parts of one MultiPolygon (one part fewer)", () => {
    const value = FC(
      F("mp", { type: "MultiPolygon", coordinates: [Square("", 0, 0).geometry.coordinates as Position[][], Square("", 10, 0).geometry.coordinates as Position[][]] }),
    );
    const r = ConnectAt(value, [], { featureId: "mp", path: [1, 0, 0] }, { kind: "vertex", ref: { featureId: "mp", path: [0, 0, 1] }, position: [10, 0] });
    expect(r.ok && Geometry(r.value.value, "mp")).toMatchObject({ type: "MultiPolygon", coordinates: [[expect.any(Array)]] });
  });

  it("refuses polygons that only touch at a point (`not-connected`), and what does not connect (`nothing-to-join`)", () => {
    const value = FC(Square("a", 0, 0), Square("b", 10, 10));
    expect(ConnectAt(value, [], { featureId: "b", path: [0, 0] }, { kind: "vertex", ref: { featureId: "a", path: [0, 2] }, position: [10, 10] })).toEqual({
      ok: false,
      reason: "not-connected",
    });
    expect(ConnectAt(LINES, [], { featureId: "c", path: [1] }, { kind: "vertex", ref: { featureId: "d", path: [1] }, position: [20, 0] })).toEqual({
      ok: false,
      reason: "nothing-to-join",
    });
  });
});

describe("ExtendLine", () => {
  const C = FC(
    Line("c", [
      [0, 0],
      [10, 0],
    ]),
    Line("x", [
      [50, 50],
      [60, 50],
    ]),
  );

  it("from its last end: the positions go after it (the first one, at the end, and repeats are dropped; rounded)", () => {
    const r = ExtendLine(C, [{ kind: "feature", featureId: "x", path: [] }], { featureId: "c", path: [1] }, [
      [10, 0],
      [15, 0.123456789],
      [15, 0.123456789],
      [20, 5],
    ]);
    expect(r).toMatchObject({
      ok: true,
      value: {
        selection: [
          { kind: "feature", featureId: "x", path: [] },
          { kind: "feature", featureId: "c", path: [] },
        ],
      },
    });
    expect(r.ok && Geometry(r.value.value, "c")).toEqual({
      type: "LineString",
      coordinates: [
        [0, 0],
        [10, 0],
        [15, 0.1234568],
        [20, 5],
      ],
    });
  });

  it("from its first end: before it, turned around, so the line keeps its direction", () => {
    const r = ExtendLine(C, [], { featureId: "c", path: [0] }, [
      [0, 0],
      [-5, 0],
      [-5, 5],
    ]);
    expect(r.ok && Geometry(r.value.value, "c")).toEqual({
      type: "LineString",
      coordinates: [
        [-5, 5],
        [-5, 0],
        [0, 0],
        [10, 0],
      ],
    });
  });

  it("a part of a MultiLineString (the part is selected)", () => {
    const r = ExtendLine(LINES, [], { featureId: "m", path: [1, 1] }, [
      [20, 10],
      [30, 10],
    ]);
    expect(r).toMatchObject({ ok: true, value: { selection: [{ kind: "part", featureId: "m", path: [1] }] } });
    expect(r.ok && (Geometry(r.value.value, "m") as { coordinates: Position[][] }).coordinates[1]).toEqual([
      [10, 10],
      [20, 10],
      [30, 10],
    ]);
  });

  it("refuses a vertex that is not a line's end, and nothing besides the end", () => {
    expect(ExtendLine(LINES, [], { featureId: "c", path: [1] }, [[5, 5]])).toMatchObject({ ok: false, reason: "not-a-line-end" });
    expect(ExtendLine(C, [], { featureId: "c", path: [1] }, [[10, 0]])).toMatchObject({ ok: false, reason: "too-few-vertices" });
    expect(ExtendLine(C, [], { featureId: "nope", path: [1] }, [[10, 0]])).toMatchObject({ ok: false, reason: "unknown-feature" });
  });
});
