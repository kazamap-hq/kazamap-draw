import { describe, expect, it } from "vitest";
import type { FeatureCollection, Geometry } from "geojson";
import type { Map as MapLibreMap } from "maplibre-gl";
import { GeoJsonSnap, RenderedLayerSnap, SnapDataError, type SnapContext } from "./snap.js";

// The snap providers without a browser. Screen = lng/lat × 100 (y down), as in draw.test.ts, so 1 css px
// = 0.01 degrees. What needs a real MapLibre (tiles, queryRenderedFeatures) is checked in the playground

type Rendered = { geometry: Geometry; _z?: number; _x?: number; _y?: number };

class FakeMap {
  rendered: Rendered[] = [];
  queries: unknown[][] = [];
  project([lng, lat]: [number, number]) {
    return { x: lng * 100, y: -lat * 100 };
  }
  unproject([x, y]: [number, number]) {
    return { lng: x / 100 + 0, lat: -y / 100 + 0 };
  }
  queryRenderedFeatures(...args: unknown[]) {
    this.queries.push(args);
    return this.rendered;
  }
}

/** The snap context with the pointer at a lng/lat */
function Ctx(map: FakeMap, at: [number, number]): SnapContext {
  return {
    map: map as unknown as MapLibreMap,
    point: map.project(at),
    lngLat: at,
    tolerance: 8,
    value: { type: "FeatureCollection", features: [] },
    base: { type: "FeatureCollection", features: [] },
    moving: [],
  };
}

const BOUNDARY: FeatureCollection = {
  type: "FeatureCollection",
  // no ids: data to snap to does not need them
  features: [
    {
      type: "Feature",
      properties: {},
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [0, 0],
            [10, 0],
            [10, 10],
            [0, 10],
            [0, 0],
          ],
        ],
      },
    },
    { type: "Feature", properties: {}, geometry: null as unknown as Geometry }, // allowed by RFC 7946, not by the types
    {
      type: "Feature",
      properties: {},
      geometry: {
        type: "GeometryCollection",
        geometries: [
          { type: "Point", coordinates: [20, 0] },
          {
            type: "LineString",
            coordinates: [
              [20, 5],
              [30, 5],
            ],
          },
        ],
      },
    },
  ],
};

describe("GeoJsonSnap", () => {
  it("snaps to a vertex first, else to the nearest point on an edge (shown with the edge)", () => {
    const map = new FakeMap();
    const snap = GeoJsonSnap(BOUNDARY);
    expect(snap(Ctx(map, [10.03, 0.04]))).toMatchObject({ kind: "vertex", coordinate: [10, 0], source: "geojson" });
    expect(snap(Ctx(map, [10.03, 0.04]))!.distance).toBeCloseTo(5);
    expect(snap(Ctx(map, [5, 0.05]))).toMatchObject({
      kind: "edge",
      coordinate: [5, 0],
      source: "geojson",
      segment: [
        [0, 0],
        [10, 0],
      ],
    });
    expect(snap(Ctx(map, [5, 5]))).toBeNull();
  });

  it("takes the geometries of a GeometryCollection; a feature without a geometry has nothing", () => {
    const map = new FakeMap();
    const snap = GeoJsonSnap(BOUNDARY);
    expect(snap(Ctx(map, [20.02, 0]))?.coordinate).toEqual([20, 0]);
    expect(snap(Ctx(map, [25, 5.02]))).toMatchObject({ kind: "edge", coordinate: [25, 5] });
  });

  it("takes a Feature or a Geometry, and keeps the coordinates (not rounded to 7 digits)", () => {
    const map = new FakeMap();
    expect(GeoJsonSnap({ type: "Point", coordinates: [1.123456789, 2] })(Ctx(map, [1.12, 2]))?.coordinate).toEqual([1.123456789, 2]);
    expect(GeoJsonSnap({ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [1, 2] } })(Ctx(map, [1, 2]))?.coordinate).toEqual([1, 2]);
  });

  it("throws SnapDataError for what is not GeoJSON, saying where", () => {
    const bad = { type: "FeatureCollection", features: [BOUNDARY.features[0], { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: ["a", 0] } }] };
    expect(() => GeoJsonSnap(bad as FeatureCollection)).toThrow(SnapDataError);
    try {
      GeoJsonSnap(bad as FeatureCollection);
    } catch (e) {
      expect(e).toMatchObject({ reason: "invalid-coordinates", detail: { where: { feature: 1 } } });
    }
    expect(() => GeoJsonSnap({ type: "Nothing" } as unknown as Geometry)).toThrow(SnapDataError);
  });

  it("a function: called on every snap, indexed again only when it returns another object; null snaps nowhere", () => {
    const map = new FakeMap();
    let reads = 0;
    const counted = (fc: FeatureCollection): FeatureCollection => ({
      type: "FeatureCollection",
      get features() {
        reads++;
        return fc.features;
      },
    });
    let data: FeatureCollection | null = null;
    const contexts: SnapContext[] = [];
    const snap = GeoJsonSnap((ctx) => (contexts.push(ctx), data));
    expect(snap(Ctx(map, [0, 0]))).toBeNull();
    data = counted(BOUNDARY);
    expect(snap(Ctx(map, [0, 0]))?.coordinate).toEqual([0, 0]);
    expect(snap(Ctx(map, [10, 10]))?.coordinate).toEqual([10, 10]);
    expect(reads).toBe(1);
    data = counted({ type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [50, 50] } }] });
    expect(snap(Ctx(map, [0, 0]))).toBeNull();
    expect(snap(Ctx(map, [50, 50]))?.coordinate).toEqual([50, 50]);
    expect(reads).toBe(2);
    expect(contexts).toHaveLength(5);
  });

  it("a function returning what is not GeoJSON throws on the snap", () => {
    const snap = GeoJsonSnap(() => ({ type: "LineString", coordinates: [[0, Infinity]] }) as Geometry);
    expect(() => snap(Ctx(new FakeMap(), [0, 0]))).toThrow(SnapDataError);
  });
});

describe("RenderedLayerSnap", () => {
  it("queries the given layers (and filter) in a box of the tolerance around the pointer", () => {
    const map = new FakeMap();
    const filter = ["==", ["get", "kind"], "road"];
    RenderedLayerSnap({ layers: ["roads", "borders"], filter: filter as never })(Ctx(map, [1, 2]));
    expect(map.queries).toEqual([
      [
        [
          [92, -208],
          [108, -192],
        ],
        { layers: ["roads", "borders"], filter },
      ],
    ]);
    RenderedLayerSnap({ layers: ["roads"] })(Ctx(map, [1, 2]));
    expect(map.queries[1]![1]).toEqual({ layers: ["roads"] });
  });

  it("snaps to the vertices and edges of what is rendered (points too)", () => {
    const map = new FakeMap();
    const snap = RenderedLayerSnap({ layers: ["x"] });
    expect(snap(Ctx(map, [0, 0]))).toBeNull();
    map.rendered = [
      {
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [10, 0],
          ],
        },
      },
      { geometry: { type: "Point", coordinates: [5, 1] } },
    ];
    expect(snap(Ctx(map, [9.97, 0]))).toMatchObject({ kind: "vertex", coordinate: [10, 0], source: "rendered" });
    expect(snap(Ctx(map, [3, 0.04]))).toMatchObject({ kind: "edge", coordinate: [3, 0], source: "rendered" });
    expect(snap(Ctx(map, [5, 0.97]))).toMatchObject({ kind: "vertex", coordinate: [5, 1] });
  });

  // Tile z1 x1 y0 is lng 0..180, lat 0..85; z1 x0 y0 is lng -180..0. A feature crossing lng 0 comes once per tile, cut
  // a little beyond the tile's edge (here at ±0.1)
  const East = (geometry: Geometry): Rendered => ({ geometry, _z: 1, _x: 1, _y: 0 });
  const West = (geometry: Geometry): Rendered => ({ geometry, _z: 1, _x: 0, _y: 0 });

  it("leaves out where a tile cut a line: the vertex at the cut, not the line", () => {
    const map = new FakeMap();
    const snap = RenderedLayerSnap({ layers: ["x"] });
    map.rendered = [
      East({
        type: "LineString",
        coordinates: [
          [-0.1, 10],
          [5, 10],
        ],
      }),
      West({
        type: "LineString",
        coordinates: [
          [-5, 10],
          [0.1, 10],
        ],
      }),
    ];
    expect(snap(Ctx(map, [-0.09, 10.03]))).toMatchObject({ kind: "edge", coordinate: [-0.09, 10] });
    expect(snap(Ctx(map, [0.09, 10.03]))).toMatchObject({ kind: "edge", coordinate: [0.09, 10] });
    // without the tile (MapLibre did not say), nothing is left out
    map.rendered = map.rendered.map(({ geometry }) => ({ geometry }));
    expect(snap(Ctx(map, [-0.09, 10.03]))).toMatchObject({ kind: "vertex", coordinate: [-0.1, 10] });
  });

  it("leaves out the edge a tile cut a polygon along (outside the tile), and keeps real vertices on the tile's edge", () => {
    const map = new FakeMap();
    const snap = RenderedLayerSnap({ layers: ["x"] });
    map.rendered = [
      East({
        type: "Polygon",
        coordinates: [
          [
            [-0.1, 5],
            [5, 5],
            [5, 15],
            [-0.1, 15],
            [-0.1, 5],
          ],
        ],
      }),
    ];
    expect(snap(Ctx(map, [-0.08, 10]))).toBeNull();
    expect(snap(Ctx(map, [2, 5.02]))).toMatchObject({ kind: "edge", coordinate: [2, 5] });
    map.rendered = [East({ type: "Point", coordinates: [0, 10] })];
    expect(snap(Ctx(map, [-0.02, 10]))).toMatchObject({ kind: "vertex", coordinate: [0, 10] });
  });
});
