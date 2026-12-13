import { distance } from "@turf/distance";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Feature, FeatureCollection, LineString, Polygon, Position } from "geojson";
import type { Map as MapLibreMap } from "maplibre-gl";
import { CreateDraw, DrawInputError, type FinishEvent, type RejectEvent } from "./draw.js";
import { PreserveDrawLayers } from "./layers.js";
import { BaseSnap, type SnapContext } from "./snap.js";
import { RenderDiff, RenderIds } from "./render.js";
import { LayerIds, MergeStyles } from "./styles.js";
import { ToCollection } from "../model/input.js";

// The map layer without a browser: a fake map with just the methods the draw uses. Screen = lng/lat × 100
// (y down), so 1 css px = 0.01 degrees. What needs a real MapLibre (rendering, queryRenderedFeatures, setStyle)
// is checked in the playground

type Handler = (e: unknown) => void;

class FakeSource {
  data: unknown;
  diffs: unknown[] = [];
  constructor(spec: { data: unknown }) {
    this.data = spec.data;
  }
  setData(d: unknown) {
    this.data = d;
  }
  updateData(d: { add?: Feature[]; remove?: unknown[] }) {
    this.diffs.push(d);
    // as MapLibre does: remove by id, then add (replacing a feature with the same id)
    const fc = this.data as FeatureCollection;
    const gone = new Set([...(d.remove ?? []), ...(d.add ?? []).map((f) => f.id)]);
    const kept = fc.features.filter((f) => !gone.has(f.id));
    const order = new Map(fc.features.map((f, i) => [f.id, i]));
    const added = (d.add ?? []).map((f) => ({ f, i: order.get(f.id) ?? Infinity }));
    // keep each replaced feature in its place, so the tests can compare lists
    const all = [...kept.map((f) => ({ f, i: order.get(f.id)! })), ...added].sort((x, y) => x.i - y.i).map((x) => x.f);
    this.data = { ...fc, features: all };
    return Promise.resolve();
  }
}

class FakeDocument {
  listeners = new Map<string, Set<Handler>>();
  addEventListener(t: string, h: Handler) {
    if (!this.listeners.has(t)) this.listeners.set(t, new Set());
    this.listeners.get(t)!.add(h);
  }
  removeEventListener(t: string, h: Handler) {
    this.listeners.get(t)?.delete(h);
  }
  fire(t: string, e: unknown) {
    for (const h of [...(this.listeners.get(t) ?? [])]) h(e);
  }
}

class FakeMap {
  _removed = false;
  handlers = new Map<string, Set<Handler>>();
  sources = new Map<string, FakeSource>();
  layers: { id: string; filter?: unknown; paint?: Record<string, unknown> }[] = [];
  styleLoaded = true;
  doc = new FakeDocument();
  /** Listeners on the canvas container (keys) */
  keys = new FakeDocument();
  canvas = { style: { cursor: "" } };
  container = {
    ownerDocument: this.doc,
    getBoundingClientRect: () => ({ width: 1000, height: 1000 }),
    offsetWidth: 1000,
    offsetHeight: 1000,
    addEventListener: (t: string, h: Handler) => this.keys.addEventListener(t, h),
    removeEventListener: (t: string, h: Handler) => this.keys.removeEventListener(t, h),
  };
  rendered: { id: number }[] = [];

  on(t: string, h: Handler) {
    if (!this.handlers.has(t)) this.handlers.set(t, new Set());
    this.handlers.get(t)!.add(h);
  }
  off(t: string, h: Handler) {
    this.handlers.get(t)?.delete(h);
  }
  fire(t: string, e: unknown = {}) {
    for (const h of [...(this.handlers.get(t) ?? [])]) h(e);
  }
  private checkLoaded() {
    if (!this.styleLoaded) throw new Error("Style is not done loading.");
  }
  getSource(id: string) {
    return this.sources.get(id);
  }
  addSource(id: string, spec: { data: unknown }) {
    this.checkLoaded();
    if (this.sources.has(id)) throw new Error(`There is already a source with ID "${id}".`);
    this.sources.set(id, new FakeSource(spec));
    this.fire("styledata");
  }
  removeSource(id: string) {
    this.sources.delete(id);
  }
  getLayer(id: string) {
    return this.layers.find((l) => l.id === id);
  }
  addLayer(layer: { id: string }, before?: string) {
    this.checkLoaded();
    if (this.getLayer(layer.id)) throw new Error(`Layer "${layer.id}" already exists.`);
    const i = before ? this.layers.findIndex((l) => l.id === before) : -1;
    if (i < 0) this.layers.push({ ...layer });
    else this.layers.splice(i, 0, { ...layer });
    this.fire("styledata");
  }
  removeLayer(id: string) {
    this.layers = this.layers.filter((l) => l.id !== id);
  }
  setFilter(id: string, filter: unknown) {
    this.getLayer(id)!.filter = filter;
  }
  setPaintProperty(id: string, key: string, value: unknown) {
    const l = this.getLayer(id)!;
    l.paint = { ...l.paint, [key]: value };
  }
  getCanvas() {
    return this.canvas;
  }
  getCanvasContainer() {
    return this.container;
  }
  /** 100 css px per degree is about this zoom at the equator (512 px world at zoom 0) */
  zoom = Math.log2((100 * 360) / 512);
  getZoom() {
    return this.zoom;
  }
  queryRenderedFeatures() {
    return this.rendered;
  }
  project([lng, lat]: [number, number]) {
    return { x: lng * 100, y: -lat * 100 };
  }
  unproject([x, y]: [number, number]) {
    return { lng: x / 100 + 0, lat: -y / 100 + 0 };
  }
  // A simulated `setStyle(…, { diff: true })` without our layers in the next style
  dropOurLayers(prefix: string) {
    this.layers = this.layers.filter((l) => !l.id.startsWith(prefix));
    for (const id of [...this.sources.keys()]) if (id.startsWith(prefix)) this.sources.delete(id);
    this.fire("styledata");
  }
}

const SQUARE: Polygon = {
  type: "Polygon",
  coordinates: [
    [
      [0, 0],
      [10, 0],
      [10, 10],
      [0, 10],
      [0, 0],
    ],
    [
      [2, 2],
      [2, 4],
      [4, 4],
      [4, 2],
      [2, 2],
    ],
  ],
};
const VALUE: FeatureCollection = {
  type: "FeatureCollection",
  features: [
    { type: "Feature", id: "a", properties: { name: "with a hole" }, geometry: SQUARE },
    {
      type: "Feature",
      id: "b",
      properties: {},
      geometry: {
        type: "LineString",
        coordinates: [
          [20, 0],
          [30, 0],
        ],
      },
    },
  ],
};

let frames: (() => void)[] = [];
beforeEach(() => {
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => frames.push(cb));
  vi.stubGlobal("cancelAnimationFrame", () => {});
});
afterEach(() => vi.unstubAllGlobals());
const RunFrames = () => {
  const f = frames;
  frames = [];
  f.forEach((cb) => cb());
};
/** Waits for an operation that is worked out after the next paint (joining, combining, subtracting) */
async function Settle<T>(p: Promise<T>): Promise<T> {
  RunFrames();
  await new Promise((resolve) => setTimeout(resolve, 0));
  return p;
}

function Setup(options: Parameters<typeof CreateDraw>[1] = {}) {
  const map = new FakeMap();
  const draw = CreateDraw(map as unknown as MapLibreMap, { value: VALUE, ...options });
  const finish: FinishEvent[] = [];
  const reject: RejectEvent[] = [];
  draw.on("finish", (e) => finish.push(e));
  draw.on("reject", (e) => reject.push(e));
  return { map, draw, finish, reject };
}

const Shapes = (map: FakeMap) => map.sources.get("kzd-shapes")!.data as FeatureCollection;

/** Presses at a screen point, moves by (dx, dy) css px and releases */
function DragVertex(map: FakeMap, at: [number, number], by: [number, number]) {
  const prevented = { value: false };
  map.fire("mousedown", {
    point: { x: at[0], y: at[1] },
    lngLat: map.unproject(at),
    originalEvent: { button: 0, clientX: at[0], clientY: at[1] },
    preventDefault: () => (prevented.value = true),
  });
  map.doc.fire("mousemove", { clientX: at[0] + by[0], clientY: at[1] + by[1] });
  RunFrames();
  map.doc.fire("mouseup", {});
  return prevented.value;
}

/** Presses at a screen point (with modifier keys), moves by (dx, dy) css px and releases; then MapLibre's click */
function Press(map: FakeMap, at: [number, number], by: [number, number], keys: { metaKey?: boolean; ctrlKey?: boolean } = {}) {
  const prevented = { value: false };
  map.fire("mousedown", {
    point: { x: at[0], y: at[1] },
    lngLat: map.unproject(at),
    originalEvent: { button: 0, clientX: at[0], clientY: at[1], ...keys },
    preventDefault: () => (prevented.value = true),
  });
  if (by[0] !== 0 || by[1] !== 0) {
    map.doc.fire("mousemove", { clientX: at[0] + by[0], clientY: at[1] + by[1] });
    RunFrames();
  }
  map.doc.fire("mouseup", {});
  map.fire("click", { point: { x: at[0] + by[0], y: at[1] + by[1] } });
  return prevented.value;
}

type KeyMods = { shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean; repeat?: boolean };

/** A key pressed down on the map (not released); whether the draw took it (stopped it from reaching MapLibre) */
function KeyDown(map: FakeMap, key: string, mods: KeyMods = {}) {
  const taken = { value: false };
  map.keys.fire("keydown", { key, ...mods, preventDefault() {}, stopPropagation: () => (taken.value = true) });
  return taken.value;
}

/** A key pressed and released on the map; whether the draw took it */
function Key(map: FakeMap, key: string, mods: KeyMods = {}) {
  const taken = KeyDown(map, key, mods);
  map.keys.fire("keyup", { key });
  return taken;
}

/** Presses with Shift at a screen point, moves to another and releases */
function ShiftDrag(map: FakeMap, from: [number, number], to: [number, number]) {
  const prevented = { value: false };
  map.fire("mousedown", {
    point: { x: from[0], y: from[1] },
    lngLat: map.unproject(from),
    originalEvent: { button: 0, shiftKey: true, clientX: from[0], clientY: from[1] },
    preventDefault: () => (prevented.value = true),
  });
  if (to[0] !== from[0] || to[1] !== from[1]) {
    map.doc.fire("mousemove", { clientX: to[0], clientY: to[1] });
    RunFrames();
  }
  map.doc.fire("mouseup", {});
  map.fire("click", { point: { x: to[0], y: to[1] } }); // MapLibre's click after the press; ignored
  return prevented.value;
}

function Click(map: FakeMap, at: [number, number], rendered: { id: number }[] = []) {
  map.rendered = rendered;
  map.fire("click", { point: { x: at[0], y: at[1] } });
}

/** A double click as browsers send it: two clicks, then dblclick */
function DblClick(map: FakeMap, at: [number, number], rendered: { id: number }[] = []) {
  const prevented = { value: false };
  Click(map, at, rendered);
  Click(map, at, rendered);
  map.fire("dblclick", { point: { x: at[0], y: at[1] }, lngLat: map.unproject(at), preventDefault: () => (prevented.value = true) });
  return prevented.value;
}

const Handles = (map: FakeMap) => (map.sources.get("kzd-handles")!.data as FeatureCollection).features;
/** The markers other than the midpoints, without their ids (fixed per kind) */
const Markers = (map: FakeMap) =>
  Handles(map)
    .filter((f) => f.properties!.kind !== "midpoint")
    .map(({ id: _id, ...f }) => f);
/** The midpoints shown */
const Midpoints = (map: FakeMap) => (Handles(map).find((f) => f.properties!.kind === "midpoint")?.geometry as { coordinates: number[][] } | undefined)?.coordinates ?? [];
const A_WHOLE = { kind: "feature", featureId: "a", path: [] };

function SelectFeature(map: FakeMap, renderId: number) {
  map.rendered = [{ id: renderId }];
  map.fire("click", { point: { x: 500, y: -500 } });
}

describe("CreateDraw: layers", () => {
  it("adds three sources and the layers in drawing order, with the shapes under numeric render ids", () => {
    const { map } = Setup();
    expect([...map.sources.keys()]).toEqual(["kzd-base", "kzd-shapes", "kzd-handles"]);
    expect(map.layers.map((l) => l.id)).toEqual(Object.values(LayerIds("kzd")));
    const shapes = Shapes(map);
    expect(shapes.features.map((f) => f.id)).toEqual([1, 2]);
    expect(shapes.features[0]!.properties).toEqual({ name: "with a hole" });
  });

  it("waits for the style when it is still loading", () => {
    const map = new FakeMap();
    map.styleLoaded = false;
    CreateDraw(map as unknown as MapLibreMap, { value: VALUE });
    expect(map.sources.size).toBe(0);
    map.styleLoaded = true;
    map.fire("styledata");
    expect(map.layers).toHaveLength(33);
    expect(Shapes(map).features).toHaveLength(2);
  });

  it("puts the layers, the shapes and the selection back after they were removed (styledata)", () => {
    const { map } = Setup();
    SelectFeature(map, 1);
    map.dropOurLayers("kzd-");
    expect(map.layers.map((l) => l.id)).toEqual(Object.values(LayerIds("kzd")));
    expect(Shapes(map).features).toHaveLength(2);
    expect(map.getLayer("kzd-vertex")!.filter).toEqual(["in", ["id"], ["literal", [1]]]);
  });

  it("re-adds only the missing layers, in their place", () => {
    const { map } = Setup();
    map.removeLayer("kzd-line");
    map.fire("styledata");
    expect(map.layers.map((l) => l.id)).toEqual(Object.values(LayerIds("kzd")));
  });

  it("destroy removes everything, can be called twice, and does nothing after map.remove()", () => {
    const { map, draw } = Setup();
    draw.destroy();
    draw.destroy();
    expect(map.layers).toEqual([]);
    expect(map.sources.size).toBe(0);
    expect([...map.handlers.values()].every((s) => s.size === 0)).toBe(true);
    expect(() => draw.setMode("static")).toThrow(/destroyed/);

    const other = Setup();
    other.map._removed = true;
    other.map.getLayer = () => {
      throw new Error("style is gone");
    };
    expect(() => other.draw.destroy()).not.toThrow();
  });

  it("is not created on a map that has been removed", () => {
    const map = new FakeMap();
    map._removed = true;
    expect(() => CreateDraw(map as unknown as MapLibreMap)).toThrow(/removed/);
    expect(map.layers).toEqual([]);
    expect([...map.handlers.values()].every((s) => s.size === 0)).toBe(true);
  });

  it("a second draw on the same map needs another idPrefix", () => {
    const { map } = Setup();
    expect(() => CreateDraw(map as unknown as MapLibreMap)).toThrow(/already/);
    expect(() => CreateDraw(map as unknown as MapLibreMap, { idPrefix: "other" })).not.toThrow();
  });

  it("setStyles changes only the paint properties that differ, and resets the ones left out", () => {
    const { map, draw } = Setup({ styles: { line: { "line-width": 4 } } });
    expect(map.getLayer("kzd-line")!.paint).toMatchObject({ "line-width": 4, "line-color": "#2563eb" });
    draw.setStyles({ line: { "line-color": ["get", "color"] } });
    expect(map.getLayer("kzd-line")!.paint).toMatchObject({ "line-width": 2, "line-color": ["get", "color"] });
  });
});

describe("CreateDraw: value", () => {
  it("throws DrawInputError for an initial value that is not accepted", () => {
    const map = new FakeMap();
    const bad = { type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry: SQUARE }] };
    expect(() => CreateDraw(map as unknown as MapLibreMap, { value: bad as FeatureCollection })).toThrow(DrawInputError);
  });

  it("setValue returns the reason and emits reject, and keeps the value", () => {
    const { draw, reject } = Setup();
    const before = draw.getValue();
    const r = draw.setValue({ type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry: SQUARE }] });
    expect(r).toMatchObject({ ok: false, reason: "missing-id" });
    expect(reject).toEqual([{ action: "setValue", reason: "missing-id", detail: { indices: [0] } }]);
    expect(draw.getValue()).toBe(before);
  });

  it("passing back what it handed out is a no-op; a new value is validated", () => {
    const { draw } = Setup();
    expect(draw.setValue(draw.getValue())).toEqual({ ok: true, value: { changed: false, issues: [] } });
    const bowtie: Feature = {
      type: "Feature",
      id: "x",
      properties: {},
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [0, 0],
            [1, 1],
            [1, 0],
            [0, 1],
            [0, 0],
          ],
        ],
      },
    };
    const r = draw.setValue({ type: "FeatureCollection", features: [bowtie] });
    expect(r.ok && r.value.changed).toBe(true);
    expect(r.ok && r.value.issues.map((i) => i.kind)).toEqual(["self-intersection"]);
  });

  it("returns the value in the shape it was given (a Feature without id stays without id)", () => {
    const map = new FakeMap();
    const feature: Feature = { type: "Feature", properties: { a: 1 }, geometry: SQUARE };
    const draw = CreateDraw(map as unknown as MapLibreMap, { value: feature });
    expect(draw.getValue()).toEqual(feature);
  });
});

describe("CreateDraw: select and drag a vertex", () => {
  it("click selects a shape, empty click deselects; vertices are filtered to it", () => {
    const { map, draw } = Setup();
    const states: unknown[] = [];
    draw.on("state", (s) => states.push(s.selection));
    SelectFeature(map, 1);
    expect(draw.getSelection()).toEqual([{ kind: "feature", featureId: "a", path: [] }]);
    expect(map.getLayer("kzd-vertex")!.filter).toEqual(["in", ["id"], ["literal", [1]]]);
    expect(map.getLayer("kzd-line-selected")!.filter).toEqual(["all", ["!", ["in", ["geometry-type"], ["literal", ["Point", "MultiPoint"]]]], ["in", ["id"], ["literal", [1]]]]);
    SelectFeature(map, 1); // the same again: no new state
    Click(map, [5000, 5000]); // far from everything
    expect(draw.getSelection()).toEqual([]);
    expect(states).toHaveLength(2);
  });

  it("drags a vertex of the hole: one finish, updateData of that feature only, undo / redo", () => {
    const { map, draw, finish } = Setup();
    SelectFeature(map, 1);
    // hole vertex [4, 4] is at screen (400, -400); move it by (+50, -50) px = (+0.5°, +0.5°)
    expect(DragVertex(map, [401, -401], [50, -50])).toBe(true);
    expect(finish).toHaveLength(1);
    const after = finish[0]!.after as FeatureCollection<Polygon>;
    expect(after.features[0]!.geometry.coordinates[1]).toEqual([
      [2, 2],
      [2, 4],
      [4.5, 4.5],
      [4, 2],
      [2, 2],
    ]);
    expect(finish[0]).toMatchObject({ action: "moveVertices", before: VALUE, issues: [] });
    const diffs = map.sources.get("kzd-shapes")!.diffs as { add: Feature[]; remove: number[] }[];
    expect(diffs.at(-1)!.add.map((f) => f.id)).toEqual([1]);
    expect(diffs.at(-1)!.remove).toEqual([]);
    expect(draw.getState()).toMatchObject({ canUndo: true, canRedo: false, dragging: false });

    expect(draw.undo()).toBe(true);
    expect(draw.getValue()).toEqual(VALUE);
    expect(finish.at(-1)!.action).toBe("undo");
    expect(draw.redo()).toBe(true);
    expect(draw.getValue()).toEqual(after);
    expect(draw.getState()).toMatchObject({ canUndo: true, canRedo: false });
  });

  it("does not grab vertices of a shape that is not selected, nor in static mode", () => {
    const { map, draw, finish } = Setup();
    expect(DragVertex(map, [400, -400], [50, 0])).toBe(false);
    SelectFeature(map, 1);
    draw.setMode("static");
    expect(draw.getSelection()).toEqual([]);
    expect(DragVertex(map, [400, -400], [50, 0])).toBe(false);
    expect(finish).toEqual([]);
  });

  it("Escape during a drag puts the vertex back and records nothing", () => {
    const { map, draw, finish } = Setup();
    SelectFeature(map, 1);
    map.fire("mousedown", { point: { x: 0, y: 0 }, lngLat: { lng: 0, lat: 0 }, originalEvent: { button: 0, clientX: 0, clientY: 0 }, preventDefault() {} });
    map.doc.fire("mousemove", { clientX: 30, clientY: 0 });
    RunFrames();
    expect((draw.getValue() as FeatureCollection<Polygon>).features[0]!.geometry.coordinates[0]![0]).toEqual([0.3, 0]);
    map.doc.fire("keydown", { key: "Escape" });
    map.doc.fire("mouseup", {});
    expect(draw.getValue()).toEqual(VALUE);
    expect(finish).toEqual([]);
    expect(draw.getState().dragging).toBe(false);
  });

  it("refuses to drag a vertex of a ring that is not closed (reason, value kept)", () => {
    const open: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "o",
          properties: {},
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [0, 0],
                [1, 0],
                [1, 1],
                [0, 1],
              ],
            ],
          },
        },
      ],
    };
    const { map, draw, finish, reject } = Setup({ value: open });
    SelectFeature(map, 1);
    DragVertex(map, [100, 0], [10, 0]);
    expect(reject).toMatchObject([{ action: "moveVertices", reason: "ring-not-closed" }]);
    expect(finish).toEqual([]);
    expect(draw.getValue()).toEqual(open);
  });
});

describe("CreateDraw: direct selection", () => {
  it("hit rule: a vertex of an active shape, then an edge of any shape, then the shape", () => {
    const { map, draw } = Setup();
    map.rendered = [{ id: 1 }];
    // not active yet: its vertices are not hit, its edges are
    expect(draw.hitTest({ x: 401, y: -401 })).toMatchObject({ kind: "segment", featureId: "a" });
    expect(draw.hitTest({ x: 2500, y: 2 })).toMatchObject({ kind: "segment", featureId: "b", path: [0] });
    expect(draw.hitTest({ x: 500, y: -500 })).toEqual({ kind: "feature", featureId: "a" });
    SelectFeature(map, 1);
    expect(draw.hitTest({ x: 401, y: -401 })).toMatchObject({ kind: "vertex", featureId: "a", path: [1, 2] });
    // on the hole's edge [2,4]→[4,4], 2px from it and 6px from the vertex [4,4]: the vertex is within tolerance
    expect(draw.hitTest({ x: 394, y: -402 })).toMatchObject({ kind: "vertex", path: [1, 2] });
    // on that edge, 14px from its midpoint and 26px from its ends: the edge (the nearest point on it)
    expect(draw.hitTest({ x: 260, y: -402 })).toMatchObject({ kind: "segment", featureId: "a", path: [1, 1], position: [2.6, 4] });
    // near the middle: the midpoint
    expect(draw.hitTest({ x: 302, y: -402 })).toMatchObject({ kind: "midpoint", featureId: "a", path: [1, 1], position: [3, 4] });
    expect(draw.hitTest({ x: 500, y: -500 })).toEqual({ kind: "feature", featureId: "a" });
    draw.setMode("static");
    expect(draw.hitTest({ x: 401, y: -401 })).toBeNull();
  });

  it("click on an edge of the active shape selects the edge; the marker shows it", () => {
    const { map, draw } = Setup();
    SelectFeature(map, 1);
    Click(map, [500, -3]); // near the outer edge [0,0]→[10,0]
    expect(draw.getSelection()).toEqual([{ kind: "segment", featureId: "a", path: [0, 0] }]);
    expect(Markers(map)).toEqual([
      {
        type: "Feature",
        properties: { kind: "segment" },
        geometry: {
          type: "MultiLineString",
          coordinates: [
            [
              [0, 0],
              [10, 0],
            ],
          ],
        },
      },
    ]);
    // the shape is active but no longer selected as a whole: vertices shown, selected layers off
    expect(map.getLayer("kzd-vertex")!.filter).toEqual(["in", ["id"], ["literal", [1]]]);
    expect(map.getLayer("kzd-fill-selected")!.filter).toEqual(["all", ["in", ["geometry-type"], ["literal", ["Polygon", "MultiPolygon"]]], ["in", ["id"], ["literal", []]]]);
  });

  it("pressing a vertex selects it (and the drag moves it); a selected vertex keeps the selection", () => {
    const { map, draw } = Setup();
    SelectFeature(map, 1);
    DragVertex(map, [0, 0], [0, 0]);
    expect(draw.getSelection()).toEqual([{ kind: "vertex", featureId: "a", path: [0, 0] }]);
    expect(Markers(map)).toEqual([{ type: "Feature", properties: { kind: "vertex" }, geometry: { type: "MultiPoint", coordinates: [[0, 0]] } }]);
    expect(draw.getState().canUndo).toBe(false); // not moved: nothing recorded
    DragVertex(map, [0, 0], [2, 0]); // within the click tolerance (3px): not moved either
    expect(draw.getState().canUndo).toBe(false);
    expect(draw.getValue()).toEqual(VALUE);
  });

  it("Shift + click adds and removes; Shift + click on nothing changes nothing", () => {
    const { map, draw } = Setup();
    SelectFeature(map, 1);
    ShiftDrag(map, [200, -200], [200, -200]);
    ShiftDrag(map, [400, -400], [400, -400]);
    expect(draw.getSelection()).toEqual([A_WHOLE, { kind: "vertex", featureId: "a", path: [1, 0] }, { kind: "vertex", featureId: "a", path: [1, 2] }]);
    ShiftDrag(map, [200, -200], [200, -200]);
    expect(draw.getSelection()).toEqual([A_WHOLE, { kind: "vertex", featureId: "a", path: [1, 2] }]);
    map.rendered = [];
    ShiftDrag(map, [5000, 5000], [5000, 5000]);
    expect(draw.getSelection()).toHaveLength(2);
    // Shift + click on another shape adds it as a whole
    // Shift + click on another shape's edge adds that edge
    ShiftDrag(map, [2500, 1], [2500, 1]);
    expect(draw.getSelection().at(-1)).toEqual({ kind: "segment", featureId: "b", path: [0] });
  });

  it("Shift + drag selects the vertices inside the rectangle (of any shape), added; the map does not pan", () => {
    const { map, draw } = Setup();
    expect(ShiftDrag(map, [150, -450], [450, -150])).toBe(true);
    expect(draw.getSelection()).toEqual([0, 1, 2, 3].map((i) => ({ kind: "vertex", featureId: "a", path: [1, i] })));
    // the rectangle is gone after release, the vertices are marked
    expect(Markers(map).map((f) => f.properties!.kind)).toEqual(["vertex"]);
    // again over the line's first vertex: added to what is there
    ShiftDrag(map, [1990, 10], [2010, -10]);
    expect(draw.getSelection()).toHaveLength(5);
    expect(draw.getSelection().at(-1)).toEqual({ kind: "vertex", featureId: "b", path: [0] });
  });

  it("shows the rectangle while dragging, and Esc cancels it", () => {
    const { map, draw } = Setup();
    map.fire("mousedown", { point: { x: 0, y: 0 }, lngLat: { lng: 0, lat: 0 }, originalEvent: { button: 0, shiftKey: true, clientX: 0, clientY: 0 }, preventDefault() {} });
    map.doc.fire("mousemove", { clientX: 100, clientY: 100 });
    RunFrames();
    expect(Markers(map)).toEqual([
      {
        type: "Feature",
        properties: { kind: "box" },
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [0, 0],
              [1, 0],
              [1, -1],
              [0, -1],
              [0, 0],
            ],
          ],
        },
      },
    ]);
    map.doc.fire("keydown", { key: "Escape" });
    map.doc.fire("mouseup", {});
    expect(Markers(map)).toEqual([]);
    expect(draw.getSelection()).toEqual([]);
  });

  it("double click goes one level up: the ring of a vertex or edge; on nothing the map zooms", () => {
    const { map, draw } = Setup();
    SelectFeature(map, 1);
    expect(DblClick(map, [300, -402])).toBe(true); // hole edge
    expect(draw.getSelection()).toEqual([{ kind: "ring", featureId: "a", path: [1] }]);
    expect(Markers(map)[0]!.geometry).toEqual({ type: "MultiLineString", coordinates: [SQUARE.coordinates[1]] });
    expect(DblClick(map, [5000, 5000])).toBe(false);
  });

  it("an edge of a shape that is not selected is selected in one click; it shows under the pointer first", () => {
    const { map, draw } = Setup();
    map.fire("mousemove", { point: { x: 2500, y: 2 }, originalEvent: {} });
    RunFrames();
    expect(Markers(map)).toEqual([
      {
        type: "Feature",
        properties: { kind: "hover" },
        geometry: {
          type: "LineString",
          coordinates: [
            [20, 0],
            [30, 0],
          ],
        },
      },
    ]);
    expect(map.canvas.style.cursor).toBe("pointer");
    Click(map, [2500, 2]);
    expect(draw.getSelection()).toEqual([{ kind: "segment", featureId: "b", path: [0] }]);
    expect(Markers(map).map((f) => f.properties!.kind)).toEqual(["segment"]); // the hover marker is gone
  });

  it("repeated double clicks go up: edge → ring → whole shape; a line's edge → the whole line", () => {
    const { map, draw } = Setup();
    DblClick(map, [300, -402]); // hole edge of a shape that was not selected
    expect(draw.getSelection()).toEqual([{ kind: "ring", featureId: "a", path: [1] }]);
    DblClick(map, [300, -402]);
    expect(draw.getSelection()).toEqual([A_WHOLE]);
    DblClick(map, [2500, 2]);
    expect(draw.getSelection()).toEqual([{ kind: "feature", featureId: "b", path: [] }]);
  });

  it("double click inside a MultiPolygon selects the part under the pointer", () => {
    const multi: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "m",
          properties: {},
          geometry: {
            type: "MultiPolygon",
            coordinates: [
              SQUARE.coordinates,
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
      ],
    };
    const { map, draw } = Setup({ value: multi });
    DblClick(map, [2700, -300], [{ id: 1 }]);
    expect(draw.getSelection()).toEqual([{ kind: "part", featureId: "m", path: [1] }]);
    DblClick(map, [300, -300], [{ id: 1 }]); // inside the hole of part 0: not part 0 → the whole feature
    expect(draw.getSelection()).toEqual([{ kind: "feature", featureId: "m", path: [] }]);
  });

  it("Esc on the map deselects, unless keyboard is off", () => {
    const { map, draw } = Setup();
    SelectFeature(map, 1);
    map.keys.fire("keydown", { key: "Escape" });
    expect(draw.getSelection()).toEqual([]);
    SelectFeature(map, 1);
    draw.setKeyboard(false);
    map.keys.fire("keydown", { key: "Escape" });
    expect(draw.getSelection()).toEqual([A_WHOLE]);
  });
});

describe("CreateDraw: move, insert and delete", () => {
  const Value = (draw: ReturnType<typeof CreateDraw>) => draw.getValue() as FeatureCollection;
  const Outer = (draw: ReturnType<typeof CreateDraw>) => (Value(draw).features[0]!.geometry as Polygon).coordinates[0];
  const Hole = (draw: ReturnType<typeof CreateDraw>) => (Value(draw).features[0]!.geometry as Polygon).coordinates[1];

  it("drags the selected vertices together", () => {
    const { map, draw, finish } = Setup();
    ShiftDrag(map, [150, -450], [450, -150]); // the 4 hole vertices
    expect(Press(map, [200, -200], [100, 0])).toBe(true); // one of them, 1° to the right
    expect(Hole(draw)).toEqual([
      [3, 2],
      [3, 4],
      [5, 4],
      [5, 2],
      [3, 2],
    ]);
    expect(finish.map((e) => e.action)).toEqual(["moveVertices"]);
    expect(draw.getSelection()).toHaveLength(4); // still selected
  });

  it("a vertex of a shape selected as a whole moves on its own", () => {
    const { map, draw, finish } = Setup();
    SelectFeature(map, 1);
    Press(map, [1000, 0], [0, -100]);
    expect(Outer(draw)).toEqual([
      [0, 0],
      [10, 1],
      [10, 10],
      [0, 10],
      [0, 0],
    ]);
    expect(finish.map((e) => e.action)).toEqual(["moveVertices"]);
    expect(draw.getSelection()).toEqual([{ kind: "vertex", featureId: "a", path: [0, 1] }]);
  });

  it("dragging an edge of the active shape moves both its ends; undo brings back the selection", () => {
    const { map, draw, finish } = Setup();
    const hole = { kind: "vertex", featureId: "a", path: [1, 0] };
    SelectFeature(map, 1);
    Press(map, [200, -200], [0, 0]); // a hole vertex alone
    expect(Press(map, [250, -2], [0, 100])).toBe(true); // the outer edge [0,0]→[10,0], at 2.5° (not its midpoint), down 1°
    expect(Outer(draw)).toEqual([
      [0, -1],
      [10, -1],
      [10, 10],
      [0, 10],
      [0, -1],
    ]);
    expect(finish.map((e) => e.action)).toEqual(["moveSegment"]);
    expect(draw.getSelection()).toEqual([{ kind: "segment", featureId: "a", path: [0, 0] }]);
    draw.undo();
    expect(draw.getSelection()).toEqual([hole]);
  });

  it("the end of a line whose edge was selected by clicking it moves on its own (not the whole edge)", () => {
    const { map, draw, finish } = Setup();
    Click(map, [2500, 0]); // the line's only edge
    expect(draw.getSelection()).toEqual([{ kind: "segment", featureId: "b", path: [0] }]);
    DragVertex(map, [3000, 0], [0, 100]);
    expect((Value(draw).features[1]!.geometry as LineString).coordinates).toEqual([
      [20, 0],
      [30, -1],
    ]);
    expect(finish.map((e) => e.action)).toEqual(["moveVertices"]);
    expect(draw.getSelection()).toEqual([{ kind: "vertex", featureId: "b", path: [1] }]);
    // the edge itself still drags the edge
    Click(map, [2200, 20]); // on the edge, away from its midpoint
    Press(map, [2200, 20], [0, 100]);
    expect((Value(draw).features[1]!.geometry as LineString).coordinates).toEqual([
      [20, -1],
      [30, -2],
    ]);
  });

  it("dragging an edge of a shape selected as a whole moves the shape", () => {
    const { map, draw, finish } = Setup();
    SelectFeature(map, 1);
    Press(map, [250, -2], [0, 100]);
    expect(Outer(draw)).toEqual([
      [0, -1],
      [10, -1],
      [10, 9],
      [0, 9],
      [0, -1],
    ]);
    expect(finish.map((e) => e.action)).toEqual(["moveFeature"]);
  });

  it("dragging an edge that is in the selection moves the whole selection", () => {
    const { map, draw, finish } = Setup();
    DblClick(map, [260, -402]); // the hole's ring
    Press(map, [400, -260], [-100, 0]); // its right edge [4,4]→[4,2], 1° to the left
    expect(Hole(draw)).toEqual([
      [1, 2],
      [1, 4],
      [3, 4],
      [3, 2],
      [1, 2],
    ]);
    expect(finish.map((e) => e.action)).toEqual(["moveFeature"]);
  });

  it("a press on an edge that does not move is a click (it selects the edge)", () => {
    const { map, draw, finish } = Setup();
    SelectFeature(map, 1);
    Press(map, [250, -2], [1, 0]);
    expect(draw.getSelection()).toEqual([{ kind: "segment", featureId: "a", path: [0, 0] }]);
    expect(finish).toEqual([]);
  });

  it("an edge of a shape that is not active is not dragged (the map pans)", () => {
    const { map, draw } = Setup();
    expect(Press(map, [2250, 2], [0, 100])).toBe(false);
    expect(draw.getValue()).toEqual(VALUE);
  });

  it("dragging inside a shape selected as a whole moves it; inside one that is not, the map pans", () => {
    const { map, draw, finish } = Setup();
    map.rendered = [{ id: 1 }];
    expect(Press(map, [600, -600], [100, 0])).toBe(false);
    SelectFeature(map, 1);
    expect(Press(map, [600, -600], [100, 0])).toBe(true);
    expect(Outer(draw)).toEqual([
      [1, 0],
      [11, 0],
      [11, 10],
      [1, 10],
      [1, 0],
    ]);
    expect(Hole(draw)).toEqual([
      [3, 2],
      [3, 4],
      [5, 4],
      [5, 2],
      [3, 2],
    ]);
    expect(finish.map((e) => e.action)).toEqual(["moveFeature"]);
    expect(draw.getSelection()).toEqual([A_WHOLE]);
  });

  it("midpoints are shown on the edges of the active shape that are long enough on screen", () => {
    const { map } = Setup();
    expect(Midpoints(map)).toEqual([]);
    SelectFeature(map, 1);
    expect(Midpoints(map)).toHaveLength(8);
    map.zoom -= 4; // the hole's edges become 12.5px, under twice the tolerance (16px)
    map.fire("zoomend");
    expect(Midpoints(map)).toEqual(
      expect.arrayContaining([
        [5, 0],
        [10, 5],
        [5, 10],
        [0, 5],
      ]),
    );
    expect(Midpoints(map)).toHaveLength(4);
  });

  it("pressing a midpoint and dragging inserts a vertex and moves it: one finish, the new vertex selected", () => {
    const { map, draw, finish } = Setup();
    SelectFeature(map, 1);
    const changes: unknown[] = [];
    draw.on("change", (e) => changes.push(e.action));
    expect(Press(map, [500, 0], [0, 100])).toBe(true); // the midpoint of [0,0]→[10,0], down 1°
    expect(Outer(draw)).toEqual([
      [0, 0],
      [5, -1],
      [10, 0],
      [10, 10],
      [0, 10],
      [0, 0],
    ]);
    expect(finish.map((e) => e.action)).toEqual(["insertVertex"]);
    expect(changes).toEqual(["insertVertex"]);
    expect(draw.getSelection()).toEqual([{ kind: "vertex", featureId: "a", path: [0, 1] }]);
    draw.undo();
    expect(draw.getValue()).toEqual(VALUE);
    expect(draw.getSelection()).toEqual([A_WHOLE]);
  });

  it("a click on a midpoint inserts the vertex there; Esc during the drag inserts nothing", () => {
    const { map, draw, finish } = Setup();
    SelectFeature(map, 1);
    Press(map, [500, 0], [0, 0]);
    expect(Outer(draw)).toEqual([
      [0, 0],
      [5, 0],
      [10, 0],
      [10, 10],
      [0, 10],
      [0, 0],
    ]);
    expect(finish).toHaveLength(1);
    draw.undo();
    map.fire("mousedown", { point: { x: 1000, y: -500 }, lngLat: map.unproject([1000, -500]), originalEvent: { button: 0, clientX: 0, clientY: 0 }, preventDefault() {} });
    map.doc.fire("mousemove", { clientX: 50, clientY: 0 });
    RunFrames();
    expect(Outer(draw)).toHaveLength(6);
    map.doc.fire("keydown", { key: "Escape" });
    map.doc.fire("mouseup", {});
    expect(draw.getValue()).toEqual(VALUE);
    expect(draw.getSelection()).toEqual([A_WHOLE]);
    expect(finish.map((e) => e.action)).toEqual(["insertVertex", "undo"]);
  });

  it("Cmd / Ctrl + press on an edge inserts a vertex at the nearest point on it (any shape)", () => {
    const { map, draw, finish } = Setup();
    expect(Press(map, [2250, 3], [0, 0], { metaKey: true })).toBe(true);
    expect((Value(draw).features[1]!.geometry as { coordinates: unknown }).coordinates).toEqual([
      [20, 0],
      [22.5, 0],
      [30, 0],
    ]);
    expect(finish.map((e) => e.action)).toEqual(["insertVertex"]);
    expect(draw.getSelection()).toEqual([{ kind: "vertex", featureId: "b", path: [1] }]);
    Press(map, [2600, 2], [0, 0], { ctrlKey: true });
    expect((Value(draw).features[1]!.geometry as { coordinates: unknown }).coordinates).toEqual([
      [20, 0],
      [22.5, 0],
      [26, 0],
      [30, 0],
    ]);
  });

  it("Delete deletes the selected vertices; too few left or no vertex selected is refused with a reason", () => {
    // the outer ring's diagonal left by deleting [10,0] touches the hole's corners (refusing it is tested under "self-intersections")
    const { map, draw, finish, reject } = Setup({ selfIntersection: "allow" });
    ShiftDrag(map, [150, -450], [450, -150]); // the 4 hole vertices
    expect(Key(map, "Delete")).toBe(true);
    expect(reject).toMatchObject([{ action: "deleteVertices", reason: "too-few-vertices" }]);
    expect(draw.getValue()).toEqual(VALUE);
    Press(map, [1000, 0], [0, 0]); // an outer vertex alone
    expect(Key(map, "Backspace")).toBe(true);
    expect(Outer(draw)).toEqual([
      [0, 0],
      [10, 10],
      [0, 10],
      [0, 0],
    ]);
    expect(finish.map((e) => e.action)).toEqual(["deleteVertices"]);
    expect(draw.getSelection()).toEqual([]);
    draw.setSelection([{ kind: "segment", featureId: "a", path: [0, 0] }]);
    expect(Key(map, "Delete")).toBe(true);
    expect(reject.at(-1)).toMatchObject({ action: "deleteVertices", reason: "no-vertices-selected" });
  });

  it("arrow keys move the selection by 1px (Shift: 10px); with nothing selected they are the map's", () => {
    const { map, draw, finish } = Setup();
    expect(Key(map, "ArrowRight")).toBe(false);
    SelectFeature(map, 1);
    expect(Key(map, "ArrowRight")).toBe(true);
    expect(Outer(draw)![0]).toEqual([0.01, 0]);
    Key(map, "ArrowUp", { shiftKey: true });
    expect(Outer(draw)![0]).toEqual([0.01, 0.1]);
    expect(finish.map((e) => e.action)).toEqual(["moveFeature", "moveFeature"]);
    draw.setKeyboard(false);
    expect(Key(map, "ArrowRight")).toBe(false);
  });

  it("API: moveSelection / insertVertex / deleteVertices return the new value or the reason", () => {
    const { draw, reject } = Setup();
    expect(draw.moveSelection([1, 1])).toEqual({ ok: false, reason: "nothing-selected" });
    expect(reject.at(-1)).toMatchObject({ action: "moveVertices", reason: "nothing-selected" });
    const r = draw.insertVertex({ featureId: "b", path: [0] }, [25, 0]);
    expect(r.ok && (r.value as FeatureCollection).features[1]!.geometry).toEqual({
      type: "LineString",
      coordinates: [
        [20, 0],
        [25, 0],
        [30, 0],
      ],
    });
    expect(draw.moveSelection([0, 1]).ok).toBe(true);
    expect(draw.deleteVertices().ok).toBe(true);
    expect(draw.getValue()).toEqual(VALUE);
    expect(draw.getState()).toMatchObject({ canUndo: true });
  });

  it("hovering sends only the markers that changed (not the midpoints again)", () => {
    const { map } = Setup();
    SelectFeature(map, 1);
    const diffs = map.sources.get("kzd-handles")!.diffs as { add: Feature[]; remove: number[] }[];
    const n = diffs.length;
    map.fire("mousemove", { point: { x: 1, y: -1 }, originalEvent: {} });
    RunFrames();
    expect(diffs.slice(n).map((d) => d.add.map((f) => f.properties!.kind))).toEqual([["active"]]);
  });
});

describe("CreateDraw: history and controlled", () => {
  const Value = (draw: ReturnType<typeof CreateDraw>) => draw.getValue() as FeatureCollection;
  const Outer = (draw: ReturnType<typeof CreateDraw>) => (Value(draw).features[0]!.geometry as Polygon).coordinates[0];
  /** Drags the outer vertex [10, 0] of the selected square by (dx, dy) css px */
  const DragCorner = (map: FakeMap, by: [number, number]) => Press(map, [1000, 0], by);

  it("the controlled round trip: passing back `after` changes nothing; `before` is the object the controller holds", () => {
    const { map, draw, finish } = Setup();
    SelectFeature(map, 1);
    DragCorner(map, [100, 0]);
    expect(finish[0]!.before).toBe(VALUE); // the very object given (not an equal copy)
    expect(draw.setValue(finish[0]!.after)).toEqual({ ok: true, value: { changed: false, issues: [] } });
    // `change` events hand out other values during the drag; `before` is still the object passed back
    draw.on("change", () => undefined);
    DragCorner(map, [0, -100]);
    expect(finish[1]!.before).toBe(finish[0]!.after);
    expect(draw.getState()).toMatchObject({ canUndo: true });
  });

  it("passing back `before` refuses the operation: value, selection and history go back, nothing to redo", () => {
    const { map, draw, finish } = Setup();
    SelectFeature(map, 1);
    draw.moveSelection([1, 0]);
    expect(draw.getSelection()).toEqual([A_WHOLE]);
    Press(map, [1100, 0], [100, 0]); // the corner (now at [11, 0]): the press selects it, then it moves
    const r = draw.setValue(finish[1]!.before);
    expect(r).toEqual({ ok: true, value: { changed: true, issues: [] } });
    expect(draw.getValue()).toBe(finish[0]!.after);
    expect(draw.getSelection()).toEqual([{ kind: "vertex", featureId: "a", path: [0, 1] }]); // as it was before the drag moved
    expect(draw.getState()).toMatchObject({ canUndo: true, canRedo: false });
    expect(draw.undo()).toBe(true);
    expect(draw.getValue()).toEqual(VALUE);
    const s = draw.setValue(finish[2]!.before); // refusing the undo too
    expect(s.ok && s.value.changed).toBe(true);
    expect(draw.getValue()).toBe(finish[0]!.after);
    expect(draw.getState()).toMatchObject({ canUndo: true, canRedo: false });
    expect((Shapes(map).features[0]!.geometry as Polygon).coordinates[0]![0]).toEqual([1, 0]);
    expect(finish).toHaveLength(3); // refusing emits nothing (the controller did it)
  });

  it("refusing inside the finish listener works too, and so does refusing an undo", () => {
    const { map, draw } = Setup();
    SelectFeature(map, 1);
    let refuse = true;
    draw.on("finish", (e) => {
      if (refuse) draw.setValue(e.before);
    });
    DragCorner(map, [100, 0]);
    expect(draw.getValue()).toBe(VALUE);
    expect(draw.getState()).toMatchObject({ canUndo: false });

    refuse = false;
    DragCorner(map, [100, 0]);
    const moved = draw.getValue();
    refuse = true;
    draw.undo(); // refused: still moved, and still undoable
    expect(draw.getValue()).toBe(moved);
    expect(draw.getState()).toMatchObject({ canUndo: true, canRedo: false });
  });

  it("the same content as a new object keeps the history, and is handed out from then on", () => {
    const { map, draw, finish } = Setup();
    SelectFeature(map, 1);
    DragCorner(map, [100, 0]);
    const echo = JSON.parse(JSON.stringify(finish[0]!.after)) as FeatureCollection;
    expect(draw.setValue(echo)).toEqual({ ok: true, value: { changed: false, issues: [] } });
    expect(draw.getValue()).toBe(echo);
    expect(draw.getState()).toMatchObject({ canUndo: true });
    expect(draw.undo()).toBe(true);
    expect(finish.at(-1)!.before).toBe(echo);
    expect(draw.getValue()).toEqual(VALUE);
  });

  it("another value clears the history; keepHistory keeps it (undo goes back to before the last operation)", () => {
    const { map, draw } = Setup();
    SelectFeature(map, 1);
    DragCorner(map, [100, 0]);
    const adjusted = (v: FeatureCollection): FeatureCollection => ({ ...v, features: v.features.map((f) => ({ ...f, properties: { ...f.properties, saved: true } })) });
    draw.setValue(adjusted(Value(draw)), { keepHistory: true });
    expect(draw.getState()).toMatchObject({ canUndo: true });
    draw.undo();
    expect(draw.getValue()).toEqual(VALUE);
    draw.redo();
    expect(Value(draw).features[0]!.properties).toEqual({ name: "with a hole", saved: true });
    draw.setValue({ ...VALUE, features: [VALUE.features[1]!] });
    expect(draw.getState()).toMatchObject({ canUndo: false, canRedo: false });
  });

  it("beforeClearHistory is asked before another value clears the history; false keeps it", () => {
    const asked: unknown[] = [];
    let answer: boolean | undefined = false;
    const { draw } = Setup({
      beforeClearHistory: (e) => {
        asked.push({ ...e, value: e.value === OTHER, previous: e.previous === draw.getValue() });
        return answer;
      },
    });
    const OTHER: FeatureCollection = { ...VALUE, features: [VALUE.features[1]!] };
    draw.setValue(OTHER); // nothing to clear: not asked
    expect(asked).toEqual([]);
    draw.setValue(VALUE);
    draw.setSelection([A_WHOLE as never]);
    draw.moveSelection([1, 0]);
    draw.setValue(OTHER);
    expect(asked).toEqual([{ value: true, previous: true, undoCount: 1, redoCount: 0 }]);
    expect(draw.getValue()).toBe(OTHER);
    expect(draw.getState()).toMatchObject({ canUndo: true });
    answer = undefined; // anything but false clears
    draw.setValue(VALUE);
    expect(asked).toHaveLength(2);
    expect(draw.getState()).toMatchObject({ canUndo: false });
  });

  it("historyLimit drops the oldest operations", () => {
    const { map, draw } = Setup({ historyLimit: 2 });
    SelectFeature(map, 1);
    for (let i = 0; i < 3; i++) draw.moveSelection([1, 0]);
    expect(draw.undo()).toBe(true);
    expect(draw.undo()).toBe(true);
    expect(draw.undo()).toBe(false);
    expect(Outer(draw)![0]).toEqual([1, 0]);
    expect(() => Setup({ historyLimit: -1 })).toThrow(RangeError);
  });

  it("held arrow keys are one operation: `change` while held, one `finish` on release", () => {
    const { map, draw, finish } = Setup();
    const changes: string[] = [];
    draw.on("change", (e) => changes.push(e.action));
    SelectFeature(map, 1);
    KeyDown(map, "ArrowRight");
    KeyDown(map, "ArrowRight", { repeat: true });
    KeyDown(map, "ArrowRight", { repeat: true });
    expect(Outer(draw)![0]).toEqual([0.03, 0]);
    expect(finish).toEqual([]);
    expect(changes).toEqual(["moveFeature", "moveFeature", "moveFeature"]);
    expect(draw.getState()).toMatchObject({ dragging: true, canUndo: true });
    map.keys.fire("keyup", { key: "ArrowRight" });
    expect(finish.map((e) => e.action)).toEqual(["moveFeature"]);
    expect(finish[0]!.before).toBe(VALUE);
    expect(draw.getState()).toMatchObject({ dragging: false });
    draw.undo();
    expect(draw.getValue()).toEqual(VALUE);
  });

  it("held arrow keys end when the focus leaves the map, or with another operation", () => {
    const { map, draw, finish } = Setup();
    SelectFeature(map, 1);
    KeyDown(map, "ArrowRight");
    map.keys.fire("focusout", {});
    expect(finish.map((e) => e.action)).toEqual(["moveFeature"]);
    KeyDown(map, "ArrowRight");
    expect(KeyDown(map, "z", { metaKey: true })).toBe(true); // undo: records the held move first, then undoes it
    expect(finish.map((e) => e.action)).toEqual(["moveFeature", "moveFeature", "undo"]);
    expect(Outer(draw)![0]).toEqual([0.01, 0]);
  });

  it("Cmd / Ctrl + Z undoes, Shift + Cmd / Ctrl + Z and Ctrl + Y redo; not in static mode, nor with keyboard off", () => {
    const { map, draw } = Setup();
    SelectFeature(map, 1);
    draw.moveSelection([1, 0]);
    draw.moveSelection([1, 0]);
    expect(Key(map, "z", { ctrlKey: true })).toBe(true);
    expect(Outer(draw)![0]).toEqual([1, 0]);
    expect(Key(map, "Z", { metaKey: true, shiftKey: true })).toBe(true);
    expect(Outer(draw)![0]).toEqual([2, 0]);
    Key(map, "z", { metaKey: true });
    expect(Key(map, "y", { ctrlKey: true })).toBe(true);
    expect(Outer(draw)![0]).toEqual([2, 0]);
    expect(Key(map, "z", { metaKey: true, altKey: true })).toBe(false);
    draw.setMode("static");
    expect(Key(map, "z", { metaKey: true })).toBe(false);
    draw.setMode("select");
    draw.setKeyboard(false);
    expect(Key(map, "z", { metaKey: true })).toBe(false);
    expect(Outer(draw)![0]).toEqual([2, 0]);
  });
});

/** A click in a drawing mode, at a screen point (with the lng/lat MapLibre gives) */
function DrawClick(map: FakeMap, at: [number, number]) {
  map.fire("click", { point: { x: at[0], y: at[1] }, lngLat: map.unproject(at), originalEvent: {} });
}

/** A double click in a drawing mode, as browsers send it; whether the map's zoom was stopped */
function DrawDblClick(map: FakeMap, at: [number, number]) {
  const prevented = { value: false };
  DrawClick(map, at);
  DrawClick(map, at);
  map.fire("dblclick", { point: { x: at[0], y: at[1] }, lngLat: map.unproject(at), preventDefault: () => (prevented.value = true) });
  return prevented.value;
}

function Hover(map: FakeMap, at: [number, number]) {
  map.fire("mousemove", { point: { x: at[0], y: at[1] }, originalEvent: {} });
  RunFrames();
}

const Kinds = (map: FakeMap) => Handles(map).map((f) => f.properties!.kind);
const Sketch = (map: FakeMap) => Handles(map).find((f) => f.properties!.kind === "sketch")?.geometry;
const Feature = (draw: { getValue(): unknown }, id: string) => (draw.getValue() as FeatureCollection).features.find((f) => f.id === id);

describe("CreateDraw: drawing", () => {
  it("draws a line: clicks place points, it follows the pointer, Enter finishes it as a new selected feature", () => {
    const { map, draw, finish } = Setup({ createId: () => "new" });
    draw.setMode("line");
    expect(map.canvas.style.cursor).toBe("crosshair");
    DrawClick(map, [0, -2000]);
    DrawClick(map, [500, -2000]);
    expect(draw.getState().sketchPoints).toBe(2);
    Hover(map, [500, -2500]);
    expect(Sketch(map)).toEqual({
      type: "LineString",
      coordinates: [
        [0, 20],
        [5, 20],
        [5, 25],
      ],
    });
    expect(Kinds(map)).toContain("sketchVertex");
    expect(finish).toHaveLength(0);
    expect(Key(map, "Enter")).toBe(true);
    expect(finish).toMatchObject([{ action: "drawFeature" }]);
    expect(Feature(draw, "new")).toEqual({
      type: "Feature",
      id: "new",
      properties: {},
      geometry: {
        type: "LineString",
        coordinates: [
          [0, 20],
          [5, 20],
        ],
      },
    });
    expect(draw.getState()).toMatchObject({ mode: "line", sketchPoints: 0, selection: [{ kind: "feature", featureId: "new", path: [] }] });
    expect(Kinds(map)).not.toContain("sketch");
    expect(Shapes(map).features).toHaveLength(3);
    expect(draw.undo()).toBe(true);
    expect(Feature(draw, "new")).toBeUndefined();
  });

  it("a double click finishes a line, and does not zoom", () => {
    const { map, draw, finish } = Setup({ createId: () => "new" });
    draw.setMode("line");
    DrawClick(map, [0, -2000]);
    expect(DrawDblClick(map, [500, -2000])).toBe(true);
    expect(finish).toMatchObject([{ action: "drawFeature" }]);
    expect(Feature(draw, "new")!.geometry).toEqual({
      type: "LineString",
      coordinates: [
        [0, 20],
        [5, 20],
      ],
    });
  });

  it("clicking the first point closes a polygon, turned counterclockwise; the first point is marked under the pointer", () => {
    const { map, draw, finish } = Setup({ createId: () => "new" });
    draw.setMode("polygon");
    DrawClick(map, [2000, -2000]);
    DrawClick(map, [2000, -2500]); // clockwise on the map: (20,20) (20,25) (25,25)
    DrawClick(map, [2500, -2500]);
    Hover(map, [2003, -2002]);
    expect(Markers(map).find((m) => m.properties!.kind === "active")!.geometry).toEqual({ type: "Point", coordinates: [20, 20] });
    expect(map.canvas.style.cursor).toBe("pointer");
    DrawClick(map, [2003, -2002]);
    expect(finish).toMatchObject([{ action: "drawFeature" }]);
    expect(Feature(draw, "new")!.geometry).toEqual({
      type: "Polygon",
      coordinates: [
        [
          [20, 20],
          [25, 25],
          [20, 25],
          [20, 20],
        ],
      ],
    });
  });

  it("too few points: refused with the reason, and the shape stays; Esc drops it", () => {
    const { map, draw, finish, reject } = Setup({ createId: () => "new" });
    draw.setMode("polygon");
    DrawClick(map, [2000, -2000]);
    DrawClick(map, [2500, -2000]);
    Key(map, "Enter");
    expect(reject).toMatchObject([{ action: "draw", reason: "too-few-vertices" }]);
    expect(finish).toHaveLength(0);
    expect(draw.getState().sketchPoints).toBe(2);
    DrawClick(map, [2500, -2500]);
    expect(Key(map, "Escape")).toBe(false);
    expect(draw.getState().sketchPoints).toBe(0);
    expect(Kinds(map)).not.toContain("sketchVertex");
    expect(finish).toHaveLength(0);
    expect(draw.finishSketch()).toMatchObject({ ok: false, reason: "no-sketch" });
  });

  it("Backspace and Cmd + Z remove the last point while drawing; then undo and redo work on the operations again", () => {
    const { map, draw } = Setup({ createId: () => "new" });
    draw.setMode("line");
    DrawClick(map, [0, -2000]);
    DrawClick(map, [500, -2000]);
    DrawClick(map, [900, -2000]);
    expect(draw.getState()).toMatchObject({ canUndo: true, canRedo: false });
    expect(Key(map, "Backspace")).toBe(true);
    expect(Key(map, "z", { metaKey: true })).toBe(true);
    expect(draw.getState().sketchPoints).toBe(1);
    expect(draw.redo()).toBe(false);
    DrawClick(map, [300, -2000]);
    Key(map, "Enter");
    expect(Feature(draw, "new")!.geometry).toEqual({
      type: "LineString",
      coordinates: [
        [0, 20],
        [3, 20],
      ],
    });
    expect(Key(map, "z", { metaKey: true })).toBe(true); // undoes the drawn line
    expect(Feature(draw, "new")).toBeUndefined();
    expect(draw.redo()).toBe(true);
    expect(Feature(draw, "new")).toBeDefined();
  });

  it("point mode: a click places a point; a double click places one, and does not zoom", () => {
    let n = 0;
    const { map, draw, finish } = Setup({ createId: () => `p${++n}` });
    draw.setMode("point");
    DrawClick(map, [100, -3000]);
    expect(DrawDblClick(map, [400, -3000])).toBe(true);
    expect(finish.map((e) => e.action)).toEqual(["drawFeature", "drawFeature"]);
    expect(Feature(draw, "p1")!.geometry).toEqual({ type: "Point", coordinates: [1, 30] });
    expect(Feature(draw, "p2")!.geometry).toEqual({ type: "Point", coordinates: [4, 30] });
    expect(Feature(draw, "p3")).toBeUndefined();
  });

  it("rectangle: two clicks place opposite corners; the second click of a double click is not a corner", () => {
    const { map, draw, finish } = Setup({ createId: () => "new" });
    draw.setMode("rectangle");
    DrawDblClick(map, [2000, -2000]);
    expect(draw.getState().sketchPoints).toBe(1);
    Hover(map, [2400, -2200]);
    expect(Sketch(map)).toEqual({
      type: "Polygon",
      coordinates: [
        [
          [20, 20],
          [24, 20],
          [24, 22],
          [20, 22],
          [20, 20],
        ],
      ],
    });
    DrawClick(map, [2400, -2200]);
    expect(finish).toMatchObject([{ action: "drawFeature" }]);
    expect(Feature(draw, "new")!.geometry).toEqual({
      type: "Polygon",
      coordinates: [
        [
          [20, 20],
          [24, 20],
          [24, 22],
          [20, 22],
          [20, 20],
        ],
      ],
    });
  });

  it("a polygon drawn inside the selected polygon is a hole of it (selected); one outside is a new feature", () => {
    const { map, draw, finish } = Setup({ createId: () => "new" });
    SelectFeature(map, 1);
    draw.setMode("polygon");
    expect(draw.getState().selection).toEqual([A_WHOLE]); // the selection stays
    DrawClick(map, [600, -600]);
    DrawClick(map, [800, -600]);
    DrawClick(map, [800, -800]);
    Key(map, "Enter");
    expect(finish).toMatchObject([{ action: "drawHole" }]);
    expect((Feature(draw, "a")!.geometry as Polygon).coordinates[2]).toEqual([
      [6, 6],
      [8, 8],
      [8, 6],
      [6, 6],
    ]);
    expect(draw.getState().selection).toEqual([{ kind: "ring", featureId: "a", path: [2] }]);
    expect(
      draw.addShape({
        type: "Polygon",
        coordinates: [
          [
            [20, 20],
            [21, 20],
            [21, 21],
          ],
        ],
      }),
    ).toMatchObject({ ok: true });
    expect(finish.at(-1)!.action).toBe("drawFeature");
  });

  it("a line drawn with a MultiLineString selected is a new part of it", () => {
    const value: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "m",
          properties: {},
          geometry: {
            type: "MultiLineString",
            coordinates: [
              [
                [0, 0],
                [5, 0],
              ],
            ],
          },
        },
      ],
    };
    const { draw, finish } = Setup({ value });
    draw.setSelection([{ kind: "feature", featureId: "m", path: [] }]);
    draw.setMode("line");
    expect(
      draw.addShape({
        type: "LineString",
        coordinates: [
          [0, 1],
          [5, 1],
        ],
      }),
    ).toMatchObject({ ok: true });
    expect(finish).toMatchObject([{ action: "drawPart" }]);
    expect(Feature(draw, "m")!.geometry).toEqual({
      type: "MultiLineString",
      coordinates: [
        [
          [0, 0],
          [5, 0],
        ],
        [
          [0, 1],
          [5, 1],
        ],
      ],
    });
    expect(draw.getState().selection).toEqual([{ kind: "part", featureId: "m", path: [1] }]);
  });

  it("a single Feature value: a hole without selecting it; a new feature is refused and the shape stays", () => {
    const value: Feature = { type: "Feature", properties: {}, geometry: SQUARE };
    const { map, draw, finish, reject } = Setup({ value });
    draw.setMode("polygon");
    DrawClick(map, [600, -600]);
    DrawClick(map, [800, -600]);
    DrawClick(map, [800, -800]);
    Key(map, "Enter");
    expect(finish).toMatchObject([{ action: "drawHole" }]);
    expect((draw.getValue() as Feature<Polygon>).geometry.coordinates).toHaveLength(3);
    DrawClick(map, [2000, -2000]);
    DrawClick(map, [2500, -2000]);
    DrawClick(map, [2500, -2500]);
    Key(map, "Enter");
    expect(reject).toMatchObject([{ action: "draw", reason: "not-single-feature" }]);
    expect(draw.getState().sketchPoints).toBe(3);
  });

  it("leaving a drawing mode finishes the shape, or drops it with the reason when it has too few points", () => {
    const { map, draw, finish, reject } = Setup({ createId: () => "new" });
    draw.setMode("line");
    DrawClick(map, [0, -2000]);
    DrawClick(map, [500, -2000]);
    draw.setMode("select");
    expect(finish).toMatchObject([{ action: "drawFeature" }]);
    draw.setMode("line");
    DrawClick(map, [0, -3000]);
    draw.setMode("static");
    expect(reject).toMatchObject([{ action: "draw", reason: "too-few-vertices" }]);
    expect(draw.getState().sketchPoints).toBe(0);
    expect(Kinds(map)).not.toContain("sketchVertex");
  });

  it("Esc with nothing being drawn deselects; createId returning an id in use is refused", () => {
    const { map, draw, reject } = Setup({ createId: () => "b" });
    SelectFeature(map, 1);
    draw.setMode("point");
    Key(map, "Escape");
    expect(draw.getState().selection).toEqual([]);
    DrawClick(map, [100, -3000]);
    expect(reject).toMatchObject([{ action: "draw", reason: "duplicate-id" }]);
  });

  it("controlled: passing back finish.before refuses a drawn shape", () => {
    const { map, draw, finish } = Setup({ createId: () => "new" });
    draw.setMode("point");
    DrawClick(map, [100, -3000]);
    draw.setValue(finish[0]!.before);
    expect(Feature(draw, "new")).toBeUndefined();
    expect(Shapes(map).features).toHaveLength(2);
    expect(draw.getState().canUndo).toBe(false);
  });
});

describe("CreateDraw: deleting the selection", () => {
  it("Delete removes a feature selected as a whole", () => {
    const { map, draw, finish } = Setup();
    SelectFeature(map, 1);
    expect(Key(map, "Delete")).toBe(true);
    expect(finish).toMatchObject([{ action: "deleteFeatures" }]);
    expect((draw.getValue() as FeatureCollection).features.map((f) => f.id)).toEqual(["b"]);
    expect(Shapes(map).features.map((f) => f.id)).toEqual([2]);
    expect(draw.getState().selection).toEqual([]);
    draw.undo();
    expect(draw.getValue()).toEqual(VALUE);
  });

  it("a selected hole goes from its polygon; an outer ring takes the polygon", () => {
    const { draw, finish } = Setup();
    draw.setSelection([{ kind: "ring", featureId: "a", path: [1] }]);
    expect(draw.deleteSelection()).toMatchObject({ ok: true });
    expect((Feature(draw, "a")!.geometry as Polygon).coordinates).toEqual([SQUARE.coordinates[0]]);
    draw.setSelection([{ kind: "ring", featureId: "a", path: [0] }]);
    draw.deleteSelection();
    expect(finish.map((e) => e.action)).toEqual(["deleteParts", "deleteFeatures"]);
    expect(Feature(draw, "a")).toBeUndefined();
  });

  it("a single Feature value can not lose its feature; segments alone are not deleted", () => {
    const { draw, reject } = Setup({ value: { type: "Feature", properties: {}, geometry: SQUARE } });
    draw.setSelection([{ kind: "feature", featureId: "kzd:single", path: [] }]);
    expect(draw.deleteSelection()).toMatchObject({ ok: false, reason: "not-single-feature" });
    expect(draw.getState().canDelete).toBe(true);
    draw.setSelection([{ kind: "segment", featureId: "kzd:single", path: [0, 0] }]);
    expect(draw.getState().canDelete).toBe(false);
    expect(draw.deleteSelection()).toMatchObject({ ok: false, reason: "no-vertices-selected" });
    expect(reject.map((e) => [e.action, e.reason])).toEqual([
      ["delete", "not-single-feature"],
      ["deleteVertices", "no-vertices-selected"],
    ]);
  });
});

describe("PreserveDrawLayers", () => {
  it("carries our sources and layers over to the next style, on top, and nothing else", () => {
    const prev = {
      version: 8 as const,
      sources: {
        base: { type: "geojson" as const, data: "a.json" },
        "kzd-base": { type: "geojson" as const, data: "b" },
        "kzd-shapes": { type: "geojson" as const, data: "s" },
        "kzd-handles": { type: "geojson" as const, data: "h" },
      },
      layers: [
        { id: "bg", type: "background" as const },
        { id: "kzd-fill", type: "fill" as const, source: "kzd-shapes" },
        { id: "kzd-not-ours", type: "fill" as const, source: "base" },
        { id: "kzd-vertex", type: "circle" as const, source: "kzd-shapes" },
      ],
    };
    const next = { version: 8 as const, sources: { other: { type: "geojson" as const, data: "b.json" } }, layers: [{ id: "bg2", type: "background" as const }] };
    const out = PreserveDrawLayers("kzd")(prev, next);
    expect(Object.keys(out.sources)).toEqual(["other", "kzd-base", "kzd-shapes", "kzd-handles"]);
    expect(out.layers.map((l) => l.id)).toEqual(["bg2", "kzd-fill", "kzd-vertex"]);
    expect(PreserveDrawLayers("kzd")(undefined, next)).toBe(next);
  });
});

describe("render", () => {
  it("RenderDiff adds only the changed features and removes the gone ones", () => {
    const fc = (ToCollection(VALUE) as { ok: true; value: { value: import("../model/types.js").DrawCollection } }).value.value;
    const ids = new RenderIds();
    const changed = { ...fc, features: [{ ...fc.features[0]! }] };
    expect(RenderDiff(fc, changed, ids)).toEqual({ remove: [2], add: [{ type: "Feature", id: 1, properties: fc.features[0]!.properties, geometry: fc.features[0]!.geometry }] });
    expect(RenderDiff(fc, fc, ids)).toEqual({ remove: [], add: [] });
  });

  it("MergeStyles merges per property over the defaults", () => {
    const s = MergeStyles({ vertex: { "circle-radius": 7 } });
    expect(s.vertex).toMatchObject({ "circle-radius": 7, "circle-color": "#ffffff" });
  });
});

describe("CreateDraw: snapping to its own shapes", () => {
  // Most of these drags make the square cross itself or its hole (refusing that is tested under "self-intersections")
  const SnapSetup = (options: Parameters<typeof CreateDraw>[1] = {}) => Setup({ selfIntersection: "allow", ...options });
  /** Presses a vertex of `a` and moves the pointer (not released) */
  function StartDrag(map: FakeMap, at: [number, number], to: [number, number], mods: { altKey?: boolean } = {}) {
    map.fire("mousedown", { point: { x: at[0], y: at[1] }, lngLat: map.unproject(at), originalEvent: { button: 0, clientX: at[0], clientY: at[1], ...mods }, preventDefault() {} });
    map.doc.fire("mousemove", { clientX: to[0], clientY: to[1], ...mods });
    RunFrames();
  }
  const Outer = (draw: ReturnType<typeof CreateDraw>) => ((draw.getValue() as FeatureCollection).features[0]!.geometry as Polygon).coordinates[0]!;
  const SnapMarkers = (map: FakeMap) => Markers(map).filter((f) => String(f.properties!.kind).startsWith("snap"));

  it("a dragged vertex snaps to a vertex of another shape; the marker shows while dragging", () => {
    const { map, draw, finish } = SnapSetup();
    SelectFeature(map, 1);
    StartDrag(map, [0, 0], [1995, 3]);
    expect(SnapMarkers(map)).toEqual([{ type: "Feature", properties: { kind: "snapVertex" }, geometry: { type: "Point", coordinates: [20, 0] } }]);
    map.doc.fire("mouseup", {});
    expect(Outer(draw)[0]).toEqual([20, 0]);
    expect(Outer(draw).at(-1)).toEqual([20, 0]);
    expect(finish.map((e) => e.action)).toEqual(["moveVertices"]);
    expect(SnapMarkers(map)).toEqual([]);
  });

  it("snaps to the nearest point on an edge, shown with the edge", () => {
    const { map, draw } = SnapSetup();
    SelectFeature(map, 1);
    StartDrag(map, [0, 0], [2500, 4]);
    expect(SnapMarkers(map)).toEqual([
      {
        type: "Feature",
        properties: { kind: "snapLine" },
        geometry: {
          type: "LineString",
          coordinates: [
            [20, 0],
            [30, 0],
          ],
        },
      },
      { type: "Feature", properties: { kind: "snapEdge" }, geometry: { type: "Point", coordinates: [25, 0] } },
    ]);
    map.doc.fire("mouseup", {});
    expect(Outer(draw)[0]).toEqual([25, 0]);
  });

  it("a vertex comes before a nearer edge; beyond the tolerance nothing snaps", () => {
    const { map, draw } = SnapSetup();
    SelectFeature(map, 1);
    StartDrag(map, [0, 0], [2003, 1]); // the edge is 1px away, the vertex 3.2px
    map.doc.fire("mouseup", {});
    expect(Outer(draw)[0]).toEqual([20, 0]);
    StartDrag(map, [2000, 0], [2000, 900]);
    map.doc.fire("mouseup", {});
    expect(Outer(draw)[0]).toEqual([20, -9]);
  });

  it("what moves and the edges that touch it are left out; other vertices of the same shape are not", () => {
    const { map, draw } = SnapSetup();
    SelectFeature(map, 1);
    // [0,0] to just inside the hole's corner [2,2]: its own edges [0,0]→[10,0] and [0,10]→[0,0] are left out
    StartDrag(map, [0, 0], [203, -197]);
    map.doc.fire("mouseup", {});
    expect(Outer(draw)[0]).toEqual([2, 2]);
    // next to its own edge to [10,0] (it moves with it): no snap
    StartDrag(map, [200, -200], [300, -170]);
    map.doc.fire("mouseup", {});
    expect(Outer(draw)[0]).toEqual([3, 1.7]);
  });

  it("Alt turns it off while held, also pressed during the drag; setSnapping(false) turns it off", () => {
    const { map, draw } = SnapSetup();
    const states: boolean[] = [];
    draw.on("state", (s) => states.push(s.snapping));
    SelectFeature(map, 1);
    StartDrag(map, [0, 0], [1995, 3], { altKey: true });
    expect(SnapMarkers(map)).toEqual([]);
    expect(Outer(draw)[0]).toEqual([19.95, -0.03]);
    map.doc.fire("keyup", { key: "Alt" });
    RunFrames();
    expect(Outer(draw)[0]).toEqual([20, 0]);
    map.doc.fire("keydown", { key: "Alt" });
    RunFrames();
    expect(Outer(draw)[0]).toEqual([19.95, -0.03]);
    map.doc.fire("mouseup", {});
    expect(Outer(draw)[0]).toEqual([19.95, -0.03]);

    draw.setSnapping(false);
    expect(draw.getState().snapping).toBe(false);
    expect(states.at(-1)).toBe(false);
    StartDrag(map, [1995, 3], [2001, 1]);
    map.doc.fire("mouseup", {});
    expect(Outer(draw)[0]).toEqual([20.01, -0.01]);
  });

  it("a vertex inserted from a midpoint snaps while it is dragged", () => {
    const { map, draw, finish } = SnapSetup();
    SelectFeature(map, 1);
    Press(map, [500, 0], [1497, 2]); // the midpoint of [0,0]→[10,0], to near the line's start [20,0]
    expect(Outer(draw).slice(0, 3)).toEqual([
      [0, 0],
      [20, 0],
      [10, 0],
    ]);
    expect(finish.map((e) => e.action)).toEqual(["insertVertex"]);
  });

  it("dragging an edge or a whole shape does not snap", () => {
    const { map, draw } = SnapSetup();
    SelectFeature(map, 1);
    Press(map, [500, 0], [0, 0]); // select the vertex inserted there… then undo it
    draw.undo();
    draw.setSelection([{ kind: "segment", featureId: "a", path: [0, 0] }]);
    Press(map, [300, 0], [1697, 2]); // the edge's start would go to [19.97, -0.02]
    expect(Outer(draw)[0]).toEqual([16.97, -0.02]);
  });

  it("drawing: placed points and the pointer snap; the marker shows before the first click; Alt and mouseout", () => {
    const { map, draw } = SnapSetup({ createId: () => "new" });
    draw.setMode("line");
    Hover(map, [1003, 2]);
    expect(SnapMarkers(map)).toEqual([{ type: "Feature", properties: { kind: "snapVertex" }, geometry: { type: "Point", coordinates: [10, 0] } }]);
    DrawClick(map, [1003, 2]);
    Hover(map, [2500, 5]);
    expect(Sketch(map)).toEqual({
      type: "LineString",
      coordinates: [
        [10, 0],
        [25, 0],
      ],
    });
    map.fire("mousemove", { point: { x: 2500, y: 5 }, originalEvent: { altKey: true } });
    RunFrames();
    expect(Sketch(map)).toEqual({
      type: "LineString",
      coordinates: [
        [10, 0],
        [25, -0.05],
      ],
    });
    expect(SnapMarkers(map)).toEqual([]);
    Key(map, "Alt"); // released without moving: snaps again (the keydown before it changes nothing)
    RunFrames();
    expect(Sketch(map)).toEqual({
      type: "LineString",
      coordinates: [
        [10, 0],
        [25, 0],
      ],
    });
    DrawClick(map, [2500, 5]);
    Key(map, "Enter");
    expect(Feature(draw, "new")!.geometry).toEqual({
      type: "LineString",
      coordinates: [
        [10, 0],
        [25, 0],
      ],
    });
    Hover(map, [2500, 5]);
    expect(SnapMarkers(map)).not.toEqual([]);
    map.fire("mouseout");
    expect(SnapMarkers(map)).toEqual([]);
  });

  it("drawing: the point that finishes the shape comes before snapping; a point and a rectangle snap too", () => {
    const { map, draw } = SnapSetup({ createId: () => `p${Math.random()}` });
    draw.setMode("point");
    DrawClick(map, [998, -998]);
    const points = () => (draw.getValue() as FeatureCollection).features.filter((f) => f.geometry.type === "Point");
    expect(points().map((f) => f.geometry)).toEqual([{ type: "Point", coordinates: [10, 10] }]);
    draw.setMode("rectangle");
    draw.setSelection([]);
    DrawClick(map, [2003, 3]);
    DrawClick(map, [2400, -500]);
    expect((draw.getValue() as FeatureCollection<Polygon>).features.at(-1)!.geometry.coordinates[0]![0]).toEqual([20, 0]);
  });

  it("snap: [] or other providers; a provider's candidates are compared with PickSnap's rule", () => {
    const { map, draw } = SnapSetup({ snap: [] });
    SelectFeature(map, 1);
    StartDrag(map, [0, 0], [1995, 3]);
    map.doc.fire("mouseup", {});
    expect(Outer(draw)[0]).toEqual([19.95, -0.03]);
    const seen: unknown[] = [];
    draw.setSnap([
      (ctx) => {
        seen.push({ point: ctx.point, tolerance: ctx.tolerance, moving: ctx.moving });
        return { kind: "edge", coordinate: [50, 50], distance: 0, source: "mine" };
      },
      () => ({ kind: "vertex", coordinate: [40, 40], distance: 7, source: "other" }),
    ]);
    StartDrag(map, [1995, 3], [1000, 0]);
    map.doc.fire("mouseup", {});
    expect(Outer(draw)[0]).toEqual([40, 40]);
    expect(seen.at(-1)).toEqual({ point: { x: 1000, y: -0 }, tolerance: 8, moving: [{ kind: "vertex", featureId: "a", path: [0, 0] }] });
  });
});

describe("CreateDraw: self-intersections", () => {
  /** Presses a screen point and moves the pointer (not released) */
  function StartDrag(map: FakeMap, at: [number, number], to: [number, number]) {
    map.fire("mousedown", { point: { x: at[0], y: at[1] }, lngLat: map.unproject(at), originalEvent: { button: 0, clientX: at[0], clientY: at[1] }, preventDefault() {} });
    map.doc.fire("mousemove", { clientX: to[0], clientY: to[1] });
    RunFrames();
  }
  const Crossing = (map: FakeMap) => Markers(map).filter((f) => String(f.properties!.kind).startsWith("intersection"));
  const CrossingPoints = (map: FakeMap) =>
    (Crossing(map).find((f) => f.properties!.kind === "intersectionPoint")?.geometry as { coordinates: number[][] } | undefined)?.coordinates ?? [];

  it("dragging a vertex across its hole shows the crossings in red; on release it is refused and goes back", () => {
    const { map, draw, finish, reject } = Setup();
    const changes: unknown[] = [];
    draw.on("change", (e) => changes.push(e.value));
    SelectFeature(map, 1);
    StartDrag(map, [1000, -1000], [300, -300]); // [10,10] to [3,3], inside the hole
    expect(Crossing(map).map((f) => f.properties!.kind)).toEqual(["intersectionLine", "intersectionPoint"]);
    // [10,0]→[3,3] enters the hole through its right edge, [3,3]→[0,10] through its top edge
    expect(
      CrossingPoints(map)
        .map((p) => p.map((v) => v.toFixed(4)).join(","))
        .sort(),
    ).toEqual(["2.5714,4.0000", "4.0000,2.5714"]);
    expect((Crossing(map)[0]!.geometry as { coordinates: unknown[] }).coordinates).toEqual(
      expect.arrayContaining([
        [
          [10, 0],
          [3, 3],
        ],
        [
          [3, 3],
          [0, 10],
        ],
        [
          [2, 4],
          [4, 4],
        ],
        [
          [4, 4],
          [4, 2],
        ],
      ]),
    );
    expect((Crossing(map)[0]!.geometry as { coordinates: unknown[] }).coordinates).toHaveLength(4);
    map.doc.fire("mouseup", {});
    expect(draw.getValue()).toEqual(VALUE);
    expect(changes.at(-1)).toEqual(VALUE);
    expect(finish).toEqual([]);
    expect(reject).toMatchObject([{ action: "moveVertices", reason: "self-intersection", detail: { issues: [{ kind: "self-intersection", featureId: "a", path: [] }] } }]);
    expect(Crossing(map)).toEqual([]);
    expect(draw.getSelection()).toEqual([{ kind: "vertex", featureId: "a", path: [0, 2] }]);
    expect(draw.getState()).toMatchObject({ dragging: false, canUndo: false });
  });

  it("selfIntersection: allow lets it through (finish.issues tells), still showing the crossings while dragging", () => {
    const { map, draw, finish, reject } = Setup({ selfIntersection: "allow" });
    SelectFeature(map, 1);
    StartDrag(map, [1000, -1000], [300, -300]);
    expect(CrossingPoints(map)).toHaveLength(2);
    map.doc.fire("mouseup", {});
    expect(reject).toEqual([]);
    expect(finish.map((e) => [e.action, e.issues.map((i) => i.kind)])).toEqual([["moveVertices", ["self-intersection"]]]);
    draw.undo();
    draw.setSelfIntersection("refuse");
    StartDrag(map, [1000, -1000], [300, -300]);
    map.doc.fire("mouseup", {});
    expect(reject.map((e) => e.reason)).toEqual(["self-intersection"]);
    expect(() => draw.setSelfIntersection("maybe" as never)).toThrow(RangeError);
  });

  it("a drag that crosses nothing, or crosses on the way and not at the end, goes through", () => {
    const { map, draw, finish } = Setup();
    SelectFeature(map, 1);
    StartDrag(map, [1000, -1000], [300, -300]);
    map.doc.fire("mousemove", { clientX: 1200, clientY: -1200 }); // back out to [12,12]
    RunFrames();
    expect(Crossing(map)).toEqual([]);
    map.doc.fire("mouseup", {});
    expect(finish.map((e) => [e.action, e.issues])).toEqual([["moveVertices", []]]);
    expect(((draw.getValue() as FeatureCollection).features[0]!.geometry as Polygon).coordinates[0]![2]).toEqual([12, 12]);
  });

  it("a part that crossed itself already is not refused (it can be mended step by step)", () => {
    const bow: FeatureCollection = {
      type: "FeatureCollection",
      features: [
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
      ],
    };
    const { map, draw, finish, reject } = Setup({ value: bow });
    SelectFeature(map, 1);
    StartDrag(map, [0, 0], [-50, 0]); // [0,0] to [-0.5,0]: still crossing
    expect(CrossingPoints(map)).toHaveLength(1);
    map.doc.fire("mouseup", {});
    expect(reject).toEqual([]);
    expect(finish.map((e) => e.issues.map((i) => i.kind))).toEqual([["self-intersection"]]);
    expect(((draw.getValue() as FeatureCollection).features[0]!.geometry as Polygon).coordinates[0]![0]).toEqual([-0.5, 0]);
  });

  it("moveSelection, the arrow keys and deleting a vertex are refused the same way", () => {
    const { map, draw, finish, reject } = Setup();
    draw.setSelection([{ kind: "ring", featureId: "a", path: [1] }]);
    expect(draw.moveSelection([-3, 0])).toMatchObject({ ok: false, reason: "self-intersection", detail: { issues: [{ featureId: "a" }] } });
    expect(reject.map((e) => [e.action, e.reason])).toEqual([["moveFeature", "self-intersection"]]);
    // deleting [10,0] leaves the diagonal [0,0]→[10,10] through the hole's corners
    draw.setSelection([{ kind: "vertex", featureId: "a", path: [0, 1] }]);
    expect(Key(map, "Delete")).toBe(true);
    expect(reject.at(-1)).toMatchObject({ action: "deleteVertices", reason: "self-intersection" });
    expect(draw.getValue()).toEqual(VALUE);
    // the arrow keys: shown while held, refused when released
    draw.setSelection([{ kind: "vertex", featureId: "a", path: [0, 2] }]);
    for (let k = 0; k < 70; k++) KeyDown(map, "ArrowLeft", { shiftKey: true }); // [10,10] to [3,10] (10 css px = 0.1°)
    for (let k = 0; k < 70; k++) KeyDown(map, "ArrowDown", { shiftKey: true }); // to [3,3]
    expect(CrossingPoints(map)).toHaveLength(2);
    map.keys.fire("keyup", { key: "ArrowDown" });
    expect(Crossing(map)).toEqual([]);
    expect(reject.at(-1)).toMatchObject({ action: "moveVertices", reason: "self-intersection" });
    expect(draw.getValue()).toEqual(VALUE);
    expect(finish).toEqual([]);
    expect(draw.getState().canUndo).toBe(false);
  });

  it("drawing: a line crossing itself is shown up to the pointer, and refused when finished (it stays to go on with)", () => {
    const { map, draw, finish, reject } = Setup({ createId: () => "new" });
    draw.setMode("line");
    DrawClick(map, [2000, -2000]);
    DrawClick(map, [3000, -3000]);
    DrawClick(map, [3000, -2000]);
    expect(Crossing(map)).toEqual([]);
    Hover(map, [2000, -3000]); // up to [20,30], across [20,20]→[30,30]
    expect(CrossingPoints(map)).toEqual([[25, 25]]);
    DrawClick(map, [2000, -3000]);
    expect(Key(map, "Enter")).toBe(true);
    expect(reject.map((e) => [e.action, e.reason])).toEqual([["draw", "self-intersection"]]);
    expect(draw.getState().sketchPoints).toBe(4);
    expect(finish).toEqual([]);
    Key(map, "Backspace");
    Hover(map, [3500, -2500]);
    expect(Crossing(map)).toEqual([]);
    expect(Key(map, "Enter")).toBe(true);
    expect(finish.map((e) => e.action)).toEqual(["drawFeature"]);
  });
});

describe("CreateDraw: base shapes", () => {
  // A boundary with a road, not edited; no ids (not needed), with properties (drawn as given)
  const BASE: FeatureCollection = {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: { kind: "boundary" },
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [40, 0],
              [50, 0],
              [50, 10],
              [40, 10],
              [40, 0],
            ],
          ],
        },
      },
      {
        type: "Feature",
        properties: { kind: "road" },
        geometry: {
          type: "LineString",
          coordinates: [
            [40, 20],
            [60, 20],
          ],
        },
      },
    ],
  };
  const Base = (map: FakeMap) => map.sources.get("kzd-base")!.data;
  const Line = (draw: ReturnType<typeof CreateDraw>) => (Feature(draw, "b")!.geometry as LineString).coordinates;
  const SelectLine = (map: FakeMap) => SelectFeature(map, 2);
  const SnapMarkers = (map: FakeMap) => Markers(map).filter((f) => String(f.properties!.kind).startsWith("snap"));

  it("is drawn as given in its own source, under the editable shapes; not in the value", () => {
    const { map, draw } = Setup({ base: BASE });
    expect(Base(map)).toBe(BASE);
    const ids = map.layers.map((l) => l.id);
    expect(ids.slice(0, 3)).toEqual(["kzd-base-fill", "kzd-base-line", "kzd-base-point"]);
    expect(map.layers.slice(0, 3).map((l) => (l as { source?: string }).source)).toEqual(["kzd-base", "kzd-base", "kzd-base"]);
    expect(draw.getValue()).toBe(VALUE);
    expect(draw.getBase()).toBe(BASE);
    expect(Setup().map.sources.get("kzd-base")!.data).toEqual({ type: "FeatureCollection", features: [] });
  });

  it("a dragged vertex snaps to its vertices and edges (default snap), exactly", () => {
    const { map, draw, finish } = Setup({ base: BASE });
    SelectLine(map);
    DragVertex(map, [3000, 0], [997, 3]); // [30,0] to near the boundary's corner [40,0]
    expect(Line(draw)[1]).toEqual([40, 0]);
    DragVertex(map, [4000, 0], [1000, -1996]); // to near the road's edge at [50,20]
    expect(Line(draw)[1]).toEqual([50, 20]);
    expect(finish.map((e) => e.action)).toEqual(["moveVertices", "moveVertices"]);
    expect(draw.getBase()).toBe(BASE);
  });

  it("drawing snaps to it, with the marker; the candidate's source is base", () => {
    const { map, draw } = Setup({ base: BASE, createId: () => "new" });
    const sources: string[] = [];
    const base = BaseSnap();
    draw.setSnap([
      (ctx: SnapContext) => {
        const c = base(ctx);
        if (c) sources.push(c.source);
        return c;
      },
    ]);
    draw.setMode("point");
    Hover(map, [4003, -997]);
    expect(SnapMarkers(map)).toEqual([{ type: "Feature", properties: { kind: "snapVertex" }, geometry: { type: "Point", coordinates: [40, 10] } }]);
    DrawClick(map, [4003, -997]);
    expect(Feature(draw, "new")!.geometry).toEqual({ type: "Point", coordinates: [40, 10] });
    expect(new Set(sources)).toEqual(new Set(["base"]));
  });

  it("is not selectable and not hit: a click on it is a click on the empty map", () => {
    const { map, draw } = Setup({ base: BASE });
    SelectLine(map);
    expect(draw.getSelection()).not.toEqual([]);
    Click(map, [4500, -500]); // inside the boundary; nothing of the value rendered there
    expect(draw.getSelection()).toEqual([]);
    expect(draw.hitTest({ x: 4000, y: 0 })).toBeNull();
  });

  it("a snap provider gets it in the context; snap without BaseSnap does not snap to it", () => {
    const seen: unknown[] = [];
    const { map, draw } = Setup({ base: BASE, snap: [(ctx) => (seen.push(ctx.base), null)] });
    SelectLine(map);
    DragVertex(map, [3000, 0], [997, 3]);
    expect(Line(draw)[1]).toEqual([39.97, -0.03]);
    expect((seen.at(-1) as FeatureCollection).features.map((f) => f.geometry.type)).toEqual(["Polygon", "LineString"]);
  });

  it("setBase replaces it (drawn and snapped to), null removes it, the same object does nothing", () => {
    const { map, draw } = Setup();
    expect(draw.setBase(BASE)).toEqual({ ok: true, value: { changed: true } });
    expect(Base(map)).toBe(BASE);
    expect(draw.setBase(BASE)).toEqual({ ok: true, value: { changed: false } });
    SelectLine(map);
    DragVertex(map, [3000, 0], [997, 3]);
    expect(Line(draw)[1]).toEqual([40, 0]);
    expect(draw.setBase(null)).toEqual({ ok: true, value: { changed: true } });
    expect(draw.getBase()).toBeNull();
    expect(Base(map)).toEqual({ type: "FeatureCollection", features: [] });
    DragVertex(map, [4000, 0], [0, -1996]);
    expect(Line(draw)[1]).toEqual([40, 19.96]);
  });

  it("what is not GeoJSON: setBase returns the reason and rejects, keeping the base; the option throws", () => {
    const { map, draw, reject } = Setup({ base: BASE });
    const bad = { type: "LineString", coordinates: [[0, "a"]] } as unknown as LineString;
    const r = draw.setBase(bad);
    expect(r).toMatchObject({ ok: false, reason: "invalid-coordinates" });
    expect(reject).toEqual([{ action: "setBase", reason: "invalid-coordinates", detail: expect.anything() }]);
    expect(draw.getBase()).toBe(BASE);
    expect(Base(map)).toBe(BASE);
    expect(() => Setup({ base: bad })).toThrow(DrawInputError);
    try {
      Setup({ base: bad });
    } catch (e) {
      expect(e).toMatchObject({ option: "base", reason: "invalid-coordinates" });
      expect((e as Error).message).toContain("the base was not accepted");
    }
  });

  it("comes back after setStyle drops our layers", () => {
    const { map } = Setup({ base: BASE });
    map.dropOurLayers("kzd");
    expect(Base(map)).toBe(BASE);
    expect(map.layers.map((l) => l.id).slice(0, 3)).toEqual(["kzd-base-fill", "kzd-base-line", "kzd-base-point"]);
  });

  it("styles: baseFill, baseLine and basePoint, merged over the defaults", () => {
    const { map } = Setup({ base: BASE, styles: { baseLine: { "line-color": "#000" } } });
    expect(map.getLayer("kzd-base-line")!.paint).toMatchObject({ "line-color": "#000", "line-width": 1.5 });
  });
});

describe("CreateDraw: joining lines", () => {
  // 1 css px = 0.01 degrees ≈ 1,112 m at the equator. Defaults: merge 8 px, trim 24 px
  const Line = (id: string, coordinates: number[][]): Feature<LineString> => ({ type: "Feature", id, properties: { id }, geometry: { type: "LineString", coordinates } });
  const Lines = (...features: Feature[]): FeatureCollection => ({ type: "FeatureCollection", features: [VALUE.features[0]!, ...features] });
  const Pick = (...ids: string[]) => ids.map((featureId) => ({ kind: "feature" as const, featureId, path: [] }));
  const Coords = (draw: ReturnType<typeof Setup>["draw"], id: string) => (Feature(draw, id)!.geometry as LineString).coordinates;

  it("joins two selected lines as one operation; the first keeps its feature, the other goes; undo puts them back", async () => {
    const value = Lines(
      Line("c", [
        [0, -5],
        [10, -5],
      ]),
      Line("d", [
        [10.05, -5],
        [20, -5],
      ]),
    );
    const { map, draw, finish } = Setup({ value });
    expect(draw.getState().canJoin).toBe(false);
    draw.setSelection([{ kind: "segment", featureId: "c", path: [0] }]);
    expect(draw.getState().canJoin).toBe(false);
    draw.setSelection([
      { kind: "segment", featureId: "c", path: [0] },
      { kind: "segment", featureId: "d", path: [0] },
    ]);
    expect(draw.getState().canJoin).toBe(true);
    expect(await Settle(draw.joinLines())).toMatchObject({ ok: true });
    // 5 px apart: within merge, one point (the first line's end)
    expect(Coords(draw, "c")).toEqual([
      [0, -5],
      [10, -5],
      [20, -5],
    ]);
    expect(Feature(draw, "d")).toBeUndefined();
    expect(Shapes(map).features).toHaveLength(2);
    expect(finish).toMatchObject([{ action: "joinLines" }]);
    expect(draw.getState()).toMatchObject({ selection: Pick("c"), canJoin: false });
    draw.undo();
    expect(draw.getValue()).toEqual(value);
  });

  it("cuts an overshoot at the crossing, and joins ends farther than merge with a segment", async () => {
    const { draw } = Setup({
      value: Lines(
        Line("c", [
          [0, -5],
          [10.1, -5],
        ]),
        Line("d", [
          [10, -4.9],
          [10, -15],
        ]),
        Line("e", [
          [0, -20],
          [10, -20],
        ]),
        Line("f", [
          [11, -20],
          [20, -20],
        ]),
      ),
    });
    draw.setSelection(Pick("c", "d"));
    await Settle(draw.joinLines());
    expect(Coords(draw, "c")).toEqual([
      [0, -5],
      [10, -5],
      [10, -15],
    ]);
    draw.setSelection(Pick("e", "f"));
    await Settle(draw.joinLines());
    expect(Coords(draw, "e")).toEqual([
      [0, -20],
      [10, -20],
      [11, -20],
      [20, -20],
    ]);
  });

  it("trim and merge are css px", async () => {
    const { draw } = Setup({
      value: Lines(
        Line("c", [
          [0, -5],
          [10.1, -5],
        ]),
        Line("d", [
          [10, -4.9],
          [10, -15],
        ]),
      ),
    });
    draw.setSelection(Pick("c", "d"));
    // 10 px of overshoot is more than trim 5; the ends (≈14 px apart) are more than merge 0. Not cut, the joined line
    // crosses itself
    expect(await Settle(draw.joinLines({ trim: 5, merge: 0 }))).toMatchObject({ ok: false, reason: "self-intersection" });
    draw.setSelfIntersection("allow");
    await Settle(draw.joinLines({ trim: 5, merge: 0 }));
    expect(Coords(draw, "c")).toEqual([
      [0, -5],
      [10.1, -5],
      [10, -4.9],
      [10, -15],
    ]);
  });

  it("refuses shapes that are not lines, one line, and nothing selected", async () => {
    const { draw, reject } = Setup({
      value: Lines(
        Line("c", [
          [0, -5],
          [10, -5],
        ]),
        Line("d", [
          [10, -5],
          [20, -5],
        ]),
      ),
    });
    expect(await Settle(draw.joinLines())).toMatchObject({ ok: false, reason: "nothing-selected" });
    draw.setSelection(Pick("c"));
    expect(await Settle(draw.joinLines())).toMatchObject({ ok: false, reason: "too-few-lines" });
    draw.setSelection(Pick("c", "d", "a"));
    expect(draw.getState().canJoin).toBe(false);
    expect(await Settle(draw.joinLines())).toMatchObject({ ok: false, reason: "not-a-line" });
    expect(reject.map((e) => [e.action, e.reason])).toEqual([
      ["joinLines", "nothing-selected"],
      ["joinLines", "too-few-lines"],
      ["joinLines", "not-a-line"],
    ]);
    expect(Feature(draw, "d")).toBeDefined();
  });

  it("lines crossing in the middle would cross themselves: refused, or joined with selfIntersection allow", async () => {
    const value = Lines(
      Line("c", [
        [0, -5],
        [20, -5],
      ]),
      Line("d", [
        [10, 0],
        [10, -10.5],
      ]),
    );
    const { draw, reject } = Setup({ value });
    draw.setSelection(Pick("c", "d"));
    expect(await Settle(draw.joinLines())).toMatchObject({ ok: false, reason: "self-intersection" });
    expect(reject).toMatchObject([{ action: "joinLines", reason: "self-intersection" }]);
    draw.setSelfIntersection("allow");
    expect(await Settle(draw.joinLines())).toMatchObject({ ok: true });
    expect(Coords(draw, "c")).toEqual([
      [0, -5],
      [20, -5],
      [10, 0],
      [10, -10.5],
    ]);
  });

  it("joins the parts of a single MultiLineString value", async () => {
    const { draw, finish } = Setup({
      value: {
        type: "Feature",
        properties: {},
        geometry: {
          type: "MultiLineString",
          coordinates: [
            [
              [0, 0],
              [1, 0],
            ],
            [
              [1, 1],
              [1, 0],
            ],
          ],
        },
      },
    });
    draw.setSelection([{ kind: "feature", featureId: "kzd:single", path: [] }]);
    expect(draw.getState().canJoin).toBe(true);
    await Settle(draw.joinLines());
    expect(finish[0]!.after).toEqual({
      type: "Feature",
      properties: {},
      geometry: {
        type: "MultiLineString",
        coordinates: [
          [
            [0, 0],
            [1, 0],
            [1, 1],
          ],
        ],
      },
    });
  });
});

describe("CreateDraw: combining polygons", () => {
  const Square = (x: number, y: number, s: number) => [
    [x, y],
    [x + s, y],
    [x + s, y + s],
    [x, y + s],
    [x, y],
  ];
  const Poly = (id: string, ...rings: number[][][]): Feature<Polygon> => ({ type: "Feature", id, properties: { id }, geometry: { type: "Polygon", coordinates: rings } });
  const Polys = (...features: Feature[]): FeatureCollection => ({ type: "FeatureCollection", features: [VALUE.features[1]!, ...features] });
  const Pick = (...ids: string[]) => ids.map((featureId) => ({ kind: "feature" as const, featureId, path: [] }));

  it("combines two selected polygons as one operation; the first keeps its feature, the other goes; undo puts them back", async () => {
    const value = Polys(Poly("c", Square(-10, -10, 2)), Poly("d", Square(-9, -9, 2)));
    const { map, draw, finish } = Setup({ value });
    expect(draw.getState()).toMatchObject({ canUnion: false, canSubtract: false });
    draw.setSelection([{ kind: "segment", featureId: "c", path: [0, 0] }]);
    expect(draw.getState()).toMatchObject({ canUnion: false, canSubtract: false });
    draw.setSelection([
      { kind: "segment", featureId: "c", path: [0, 0] },
      { kind: "vertex", featureId: "d", path: [0, 2] },
    ]);
    expect(draw.getState()).toMatchObject({ canUnion: true, canSubtract: true, canJoin: false });
    expect(await Settle(draw.unionPolygons())).toMatchObject({ ok: true });
    expect(Feature(draw, "c")!.geometry).toEqual({
      type: "Polygon",
      coordinates: [
        [
          [-10, -10],
          [-8, -10],
          [-8, -9],
          [-7, -9],
          [-7, -7],
          [-9, -7],
          [-9, -8],
          [-10, -8],
          [-10, -10],
        ],
      ],
    });
    expect(Feature(draw, "c")!.properties).toEqual({ id: "c" });
    expect(Feature(draw, "d")).toBeUndefined();
    expect(Shapes(map).features).toHaveLength(2);
    expect(finish).toMatchObject([{ action: "unionPolygons", issues: [] }]);
    expect(draw.getState()).toMatchObject({ selection: Pick("c"), canUnion: false, canSubtract: false });
    draw.undo();
    expect(draw.getValue()).toEqual(value);
  });

  it("a polygon inside another becomes its hole; subtracting it makes the same hole and removes it", async () => {
    const value = Polys(Poly("c", Square(-10, -10, 6)), Poly("d", Square(-8, -8, 2)));
    const hole = [
      [-8, -8],
      [-8, -6],
      [-6, -6],
      [-6, -8],
      [-8, -8],
    ];
    const { draw, finish } = Setup({ value });
    draw.setSelection(Pick("c", "d"));
    await Settle(draw.unionPolygons());
    expect((Feature(draw, "c")!.geometry as Polygon).coordinates).toEqual([Square(-10, -10, 6), hole]);
    draw.undo();
    draw.setSelection(Pick("c", "d"));
    expect(await Settle(draw.subtractPolygons())).toMatchObject({ ok: true });
    expect((Feature(draw, "c")!.geometry as Polygon).coordinates).toEqual([Square(-10, -10, 6), hole]);
    expect(Feature(draw, "d")).toBeUndefined();
    expect(finish.map((e) => e.action)).toEqual(["unionPolygons", "undo", "subtractPolygons"]);
  });

  it("works it out after the next paint: busy and the progress cursor meanwhile, input dropped, other operations refused", async () => {
    const { map, draw, reject } = Setup({ value: Polys(Poly("c", Square(-10, -10, 2)), Poly("d", Square(-9, -9, 2))) });
    draw.setSelection(Pick("c", "d"));
    const busy: boolean[] = [];
    draw.on("state", (s) => busy.push(s.busy));
    // A click on nothing deselects; made at `timeStamp`
    const ClickNothing = (timeStamp: number) => {
      map.rendered = [];
      map.fire("click", { point: { x: 3000, y: 3000 }, originalEvent: { timeStamp } });
    };
    expect(draw.getState()).toMatchObject({ canUnion: true, canSubtract: true, canDelete: true });
    const p = draw.unionPolygons();
    // The can* flags tell what a call would do now: nothing meanwhile
    expect(draw.getState()).toMatchObject({ busy: true, canUnion: false, canSubtract: false, canDelete: false, canUndo: false });
    expect(map.canvas.style.cursor).toBe("progress");
    expect(draw.undo()).toBe(false);
    expect(await draw.subtractPolygons()).toMatchObject({ ok: false, reason: "busy" });
    expect(draw.deleteSelection()).toMatchObject({ ok: false, reason: "busy" });
    ClickNothing(performance.now());
    expect(draw.getState().selection).toEqual(Pick("c", "d"));
    const queued = performance.now();
    expect(await Settle(p)).toMatchObject({ ok: true });
    expect(draw.getState()).toMatchObject({ busy: false, selection: Pick("c") });
    expect(map.canvas.style.cursor).toBe("");
    expect([busy[0], busy.at(-1)]).toEqual([true, false]);
    expect(reject.map((e) => [e.action, e.reason])).toEqual([
      ["subtractPolygons", "busy"],
      ["delete", "busy"],
    ]);
    // A click made while it worked reaches the draw only after it is done: dropped. One made after is not
    ClickNothing(queued);
    expect(draw.getState().selection).toEqual(Pick("c"));
    ClickNothing(performance.now() + 1);
    expect(draw.getState().selection).toEqual([]);
  });

  it("nothing selected is refused at once (not busy); a draw destroyed while it waits resolves with destroyed", async () => {
    const { draw, reject } = Setup({ value: Polys(Poly("c", Square(-10, -10, 2)), Poly("d", Square(-9, -9, 2))) });
    const p = draw.unionPolygons();
    expect(draw.getState().busy).toBe(false);
    expect(await p).toMatchObject({ ok: false, reason: "nothing-selected" });
    draw.setSelection(Pick("c", "d"));
    const later = draw.unionPolygons();
    draw.destroy();
    expect(await Settle(later)).toEqual({ ok: false, reason: "destroyed" });
    expect(reject).toHaveLength(1);
  });

  it("subtracts from the first selected shape: the order decides", async () => {
    const { draw } = Setup({ value: Polys(Poly("c", Square(-10, -10, 2)), Poly("d", Square(-9, -9, 2))) });
    draw.setSelection(Pick("d", "c"));
    await Settle(draw.subtractPolygons());
    expect(Feature(draw, "c")).toBeUndefined();
    expect((Feature(draw, "d")!.geometry as Polygon).coordinates).toEqual([
      [
        [-9, -8],
        [-8, -8],
        [-8, -9],
        [-7, -9],
        [-7, -7],
        [-9, -7],
        [-9, -8],
      ],
    ]);
  });

  it("refuses shapes that are not polygons, one polygon, nothing left, and nothing selected", async () => {
    const { draw, reject } = Setup({ value: Polys(Poly("c", Square(-10, -10, 2)), Poly("d", Square(-11, -11, 4))) });
    expect(await Settle(draw.unionPolygons())).toMatchObject({ ok: false, reason: "nothing-selected" });
    expect(await Settle(draw.subtractPolygons())).toMatchObject({ ok: false, reason: "nothing-selected" });
    draw.setSelection(Pick("c"));
    expect(await Settle(draw.unionPolygons())).toMatchObject({ ok: false, reason: "too-few-polygons" });
    expect(await Settle(draw.subtractPolygons())).toMatchObject({ ok: false, reason: "too-few-polygons" });
    draw.setSelection(Pick("c", "d"));
    expect(await Settle(draw.subtractPolygons())).toMatchObject({ ok: false, reason: "empty-result" });
    draw.setSelection(Pick("c", "d", "b"));
    expect(draw.getState()).toMatchObject({ canUnion: false, canSubtract: false });
    expect(await Settle(draw.unionPolygons())).toMatchObject({ ok: false, reason: "not-a-polygon" });
    expect(reject.map((e) => [e.action, e.reason])).toEqual([
      ["unionPolygons", "nothing-selected"],
      ["subtractPolygons", "nothing-selected"],
      ["unionPolygons", "too-few-polygons"],
      ["subtractPolygons", "too-few-polygons"],
      ["subtractPolygons", "empty-result"],
      ["unionPolygons", "not-a-polygon"],
    ]);
    expect(Feature(draw, "c")).toBeDefined();
  });

  it("combines the parts of a single MultiPolygon value, and subtracts one of its parts from another", async () => {
    const { draw, finish } = Setup({
      value: { type: "MultiPolygon", coordinates: [[Square(0, 0, 2)], [Square(1, 1, 2)]] },
    });
    draw.setSelection([{ kind: "feature", featureId: "kzd:single", path: [] }]);
    expect(draw.getState()).toMatchObject({ canUnion: true, canSubtract: false });
    await Settle(draw.unionPolygons());
    expect((finish[0]!.after as Feature).geometry).toEqual({
      type: "MultiPolygon",
      coordinates: [
        [
          [
            [0, 0],
            [2, 0],
            [2, 1],
            [3, 1],
            [3, 3],
            [1, 3],
            [1, 2],
            [0, 2],
            [0, 0],
          ],
        ],
      ],
    });

    draw.undo();
    draw.setSelection([
      { kind: "part", featureId: "kzd:single", path: [0] },
      { kind: "part", featureId: "kzd:single", path: [1] },
    ]);
    expect(draw.getState()).toMatchObject({ canUnion: true, canSubtract: true });
    await Settle(draw.subtractPolygons());
    expect((finish[2]!.after as Feature).geometry).toEqual({
      type: "MultiPolygon",
      coordinates: [
        [
          [
            [0, 0],
            [2, 0],
            [2, 1],
            [1, 1],
            [1, 2],
            [0, 2],
            [0, 0],
          ],
        ],
      ],
    });
  });
});

describe("CreateDraw: joining on snap", () => {
  // Screen = lng/lat × 100 (y down); the snapping distance is 8 px = 0.08 degrees
  const Line = (id: string, coordinates: number[][]): Feature<LineString> => ({ type: "Feature", id, properties: { id }, geometry: { type: "LineString", coordinates } });
  const Square = (id: string, x: number, y: number): Feature<Polygon> => ({
    type: "Feature",
    id,
    properties: { id },
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [x, y],
          [x + 10, y],
          [x + 10, y + 10],
          [x, y + 10],
          [x, y],
        ],
      ],
    },
  });
  const FC = (...features: Feature[]): FeatureCollection => ({ type: "FeatureCollection", features });
  const Coords = (draw: ReturnType<typeof Setup>["draw"], id: string) => (Feature(draw, id)?.geometry as LineString | undefined)?.coordinates;
  const Ids = (draw: ReturnType<typeof Setup>["draw"]) => (draw.getValue() as FeatureCollection).features.map((f) => f.id);
  const SnapKinds = (map: FakeMap) => Kinds(map).filter((k) => String(k).startsWith("snap"));
  type Mods = { shiftKey?: boolean; altKey?: boolean };
  /** Presses at a screen point and moves the pointer to another (not released) */
  function StartDrag(map: FakeMap, at: [number, number], to: [number, number], mods: Mods = {}) {
    map.fire("mousedown", { point: { x: at[0], y: at[1] }, lngLat: map.unproject(at), originalEvent: { button: 0, clientX: at[0], clientY: at[1] }, preventDefault() {} });
    map.doc.fire("mousemove", { clientX: to[0], clientY: to[1], ...mods });
    RunFrames();
  }
  const Release = (map: FakeMap, mods: Mods = {}) => map.doc.fire("mouseup", { ...mods });
  // c: (0, -5) → (10, -5), screen (0, 500) → (1000, 500); d starts 2 degrees after c's end
  const C = Line("c", [
    [0, -5],
    [10, -5],
  ]);
  const D = Line("d", [
    [12, -5],
    [20, -5],
  ]);

  it("Shift pressed during the drag: a line's end released on another line's end joins them; the line snapped to keeps its feature; undo puts both back", () => {
    const { map, draw, finish } = Setup({ value: FC(C, D) });
    draw.setSelection([{ kind: "feature", featureId: "d", path: [] }]);
    StartDrag(map, [1200, 500], [1003, 502]);
    expect(SnapKinds(map)).toEqual(["snapVertex"]); // no Shift yet: a plain snap
    StartDragMove(map, [1003, 502], { shiftKey: true });
    expect(SnapKinds(map)).toEqual(["snapJoin"]);
    Release(map, { shiftKey: true });
    expect(Ids(draw)).toEqual(["c"]);
    expect(Coords(draw, "c")).toEqual([
      [0, -5],
      [10, -5],
      [20, -5],
    ]);
    expect(Feature(draw, "c")!.properties).toEqual({ id: "c" });
    expect(finish.map((e) => e.action)).toEqual(["joinLines"]);
    expect(draw.getSelection()).toEqual([{ kind: "feature", featureId: "c", path: [] }]);
    expect(draw.undo()).toBe(true);
    expect(Ids(draw)).toEqual(["c", "d"]);
    expect(Coords(draw, "d")).toEqual(D.geometry.coordinates);
  });

  it("without Shift (and the option off) it is a plain snap and move", () => {
    const { map, draw, finish } = Setup({ value: FC(C, D) });
    draw.setSelection([{ kind: "feature", featureId: "d", path: [] }]);
    StartDrag(map, [1200, 500], [1003, 502]);
    Release(map);
    expect(Ids(draw)).toEqual(["c", "d"]);
    expect(Coords(draw, "d")![0]).toEqual([10, -5]);
    expect(finish.map((e) => e.action)).toEqual(["moveVertices"]);
  });

  it("Shift is read on release: pressed after the last move, it still joins; released before it, it does not", () => {
    const one = Setup({ value: FC(C, D) });
    one.draw.setSelection([{ kind: "feature", featureId: "d", path: [] }]);
    StartDrag(one.map, [1200, 500], [1003, 502]);
    Release(one.map, { shiftKey: true });
    expect(one.finish.map((e) => e.action)).toEqual(["joinLines"]);
    const two = Setup({ value: FC(C, D) });
    two.draw.setSelection([{ kind: "feature", featureId: "d", path: [] }]);
    StartDrag(two.map, [1200, 500], [1003, 502], { shiftKey: true });
    two.map.doc.fire("keyup", { key: "Shift" });
    RunFrames();
    expect(SnapKinds(two.map)).toEqual(["snapVertex"]);
    Release(two.map);
    expect(two.finish.map((e) => e.action)).toEqual(["moveVertices"]);
  });

  it("joinOnSnap: joins without Shift; setJoinOnSnap and state.joinOnSnap", () => {
    const { map, draw, finish } = Setup({ value: FC(C, D), joinOnSnap: true });
    expect(draw.getState().joinOnSnap).toBe(true);
    draw.setSelection([{ kind: "feature", featureId: "d", path: [] }]);
    StartDrag(map, [1200, 500], [1003, 502]);
    expect(SnapKinds(map)).toEqual(["snapJoin"]);
    Release(map);
    expect(finish.map((e) => e.action)).toEqual(["joinLines"]);
    draw.setJoinOnSnap(false);
    expect(draw.getState().joinOnSnap).toBe(false);
  });

  it("a line's end onto another line's edge: a T junction, that line gets a vertex there and is not cut", () => {
    // e: a vertical line whose top end is pulled onto c's edge
    const e = Line("e", [
      [5, -8],
      [5, -6],
    ]);
    const { map, draw, finish } = Setup({ value: FC(C, e), joinOnSnap: true });
    draw.setSelection([{ kind: "feature", featureId: "e", path: [] }]);
    StartDrag(map, [500, 600], [502, 503]);
    expect(SnapKinds(map)).toEqual(["snapLine", "snapJoin"]);
    Release(map);
    expect(finish.map((x) => x.action)).toEqual(["addJunction"]);
    expect(Coords(draw, "c")).toEqual([
      [0, -5],
      [5.02, -5],
      [10, -5],
    ]);
    expect(Coords(draw, "e")).toEqual([
      [5, -8],
      [5.02, -5],
    ]);
    expect(draw.undo()).toBe(true);
    expect(Coords(draw, "c")).toEqual(C.geometry.coordinates);
  });

  it("Shift released where nothing would join: refused (`nothing-to-join`), and what moved goes back. With only the option: a plain move", () => {
    const { map, draw, finish, reject } = Setup({ value: FC(C, D) });
    draw.setSelection([{ kind: "feature", featureId: "d", path: [] }]);
    StartDrag(map, [2000, 500], [2500, 900], { shiftKey: true });
    expect(SnapKinds(map)).toEqual([]);
    Release(map, { shiftKey: true });
    expect(reject.map((e) => [e.action, e.reason])).toEqual([["moveVertices", "nothing-to-join"]]);
    expect(Coords(draw, "d")).toEqual(D.geometry.coordinates);
    expect(finish).toEqual([]);
    // With only the option, released where nothing would join: a plain move
    draw.setJoinOnSnap(true);
    StartDrag(map, [2000, 500], [2500, 900]);
    Release(map);
    expect(finish.map((e) => e.action)).toEqual(["moveVertices"]);
  });

  it("a polygon dragged by its inside (joining asked for) snaps by its vertex nearest to something, and combines with the polygon it shares an edge with", () => {
    // a: (0, 0)–(10, 10); b: (12, 0)–(22, 10), screen x 1200–2200, y 0 to -1000
    const { map, draw, finish } = Setup({ value: FC(Square("a", 0, 0), Square("b", 12, 0)), joinOnSnap: true });
    draw.setSelection([{ kind: "feature", featureId: "b", path: [] }]);
    map.rendered = [{ id: 2 }];
    StartDrag(map, [1700, -500], [1505, -497]);
    expect(SnapKinds(map)).toEqual(["snapJoin"]);
    Release(map);
    expect(finish.map((e) => e.action)).toEqual(["unionPolygons"]);
    expect(Ids(draw)).toEqual(["a"]);
    expect(Feature(draw, "a")!.geometry).toEqual({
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

  it("without joining asked for, a shape dragged by its inside does not snap", () => {
    const { map, draw, finish } = Setup({ value: FC(Square("a", 0, 0), Square("b", 12, 0)) });
    draw.setSelection([{ kind: "feature", featureId: "b", path: [] }]);
    map.rendered = [{ id: 2 }];
    StartDrag(map, [1700, -500], [1505, -497]);
    expect(SnapKinds(map)).toEqual([]);
    Release(map);
    expect(finish.map((e) => e.action)).toEqual(["moveFeature"]);
    expect(((Feature(draw, "b")!.geometry as Polygon).coordinates[0]![0] as number[])[0]).toBeCloseTo(10.05);
  });

  it("polygons that would only touch at a point are refused (`not-connected`), and the polygon goes back", () => {
    const { map, draw, finish, reject } = Setup({ value: FC(Square("a", 0, 0), Square("b", 12, 12)), joinOnSnap: true });
    draw.setSelection([{ kind: "feature", featureId: "b", path: [] }]);
    map.rendered = [{ id: 2 }];
    // b's corner (12, 12) onto a's corner (10, 10)
    StartDrag(map, [1700, -1700], [1503, -1502]);
    Release(map);
    expect(reject.map((e) => [e.action, e.reason])).toEqual([["unionPolygons", "not-connected"]]);
    expect(finish).toEqual([]);
    expect(Ids(draw)).toEqual(["a", "b"]);
    expect((Feature(draw, "b")!.geometry as Polygon).coordinates[0]![0]).toEqual([12, 12]);
  });

  it("Alt held: no snapping, so nothing to join (Shift → refused)", () => {
    const { map, draw, reject } = Setup({ value: FC(C, D) });
    draw.setSelection([{ kind: "feature", featureId: "d", path: [] }]);
    StartDrag(map, [1200, 500], [1003, 502], { shiftKey: true, altKey: true });
    Release(map, { shiftKey: true, altKey: true });
    expect(reject.map((e) => e.reason)).toEqual(["nothing-to-join"]);
  });

  it("a single Feature value: the parts of its MultiLineString join", () => {
    const value: Feature = {
      type: "Feature",
      properties: {},
      geometry: {
        type: "MultiLineString",
        coordinates: [
          [
            [0, -5],
            [10, -5],
          ],
          [
            [12, -5],
            [20, -5],
          ],
        ],
      },
    };
    const { map, draw, finish } = Setup({ value, joinOnSnap: true });
    Click(map, [1600, 500]); // an edge of the second part: its vertices can be grabbed
    StartDrag(map, [1200, 500], [1003, 502]);
    Release(map);
    expect(finish.map((e) => e.action)).toEqual(["joinLines"]);
    expect((draw.getValue() as Feature).geometry).toEqual({
      type: "MultiLineString",
      coordinates: [
        [
          [0, -5],
          [10, -5],
          [20, -5],
        ],
      ],
    });
  });

  describe("drawing a line on from its end", () => {
    /** Shift + click; whether the press was kept from MapLibre (its box zoom would swallow the click) */
    function ShiftDrawClick(map: FakeMap, at: [number, number]) {
      const prevented = { value: false };
      map.fire("mousedown", {
        point: { x: at[0], y: at[1] },
        lngLat: map.unproject(at),
        originalEvent: { button: 0, shiftKey: true },
        preventDefault: () => (prevented.value = true),
      });
      map.fire("click", { point: { x: at[0], y: at[1] }, lngLat: map.unproject(at), originalEvent: { shiftKey: true } });
      return prevented.value;
    }

    it("Shift + click on a line's end starts drawing that line on; finishing makes it longer (`extendLine`), keeping its feature", () => {
      const { map, draw, finish } = Setup({ value: FC(C, D), mode: "line" });
      expect(ShiftDrawClick(map, [1002, 501])).toBe(true);
      expect(draw.getState().sketchPoints).toBe(1);
      DrawClick(map, [1100, 400]);
      Key(map, "Enter");
      expect(finish.map((e) => e.action)).toEqual(["extendLine"]);
      expect(Ids(draw)).toEqual(["c", "d"]);
      expect(Coords(draw, "c")).toEqual([
        [0, -5],
        [10, -5],
        [11, -4],
      ]);
      expect(draw.getSelection()).toEqual([{ kind: "feature", featureId: "c", path: [] }]);
      expect(draw.undo()).toBe(true);
      expect(Coords(draw, "c")).toEqual(C.geometry.coordinates);
    });

    it("from the first end, the points go before it (the line keeps its direction)", () => {
      const { map, draw } = Setup({ value: FC(C), mode: "line", joinOnSnap: true });
      DrawClick(map, [2, 498]);
      DrawClick(map, [-300, 500]);
      Key(map, "Enter");
      expect(Coords(draw, "c")).toEqual([
        [-3, -5],
        [0, -5],
        [10, -5],
      ]);
    });

    it("the marker shows where a line would be drawn on (joinOnSnap, or Shift held); without, a new line just snaps there", () => {
      const { map, draw, finish } = Setup({ value: FC(C), mode: "line" });
      Hover(map, [1002, 501]);
      expect(SnapKinds(map)).toEqual(["snapVertex"]);
      KeyDown(map, "Shift");
      RunFrames();
      expect(SnapKinds(map)).toEqual(["snapJoin"]);
      map.keys.fire("keyup", { key: "Shift" });
      RunFrames();
      expect(SnapKinds(map)).toEqual(["snapVertex"]);
      draw.setJoinOnSnap(true);
      RunFrames();
      expect(SnapKinds(map)).toEqual(["snapJoin"]);
      draw.setJoinOnSnap(false);
      DrawClick(map, [1002, 501]);
      DrawClick(map, [1100, 400]);
      Key(map, "Enter");
      expect(finish.map((e) => e.action)).toEqual(["drawFeature"]);
      expect(Ids(draw)).toHaveLength(2);
    });

    it("after the line is drawn on, the marker is worked out again: its old end is no longer one", () => {
      const { map } = Setup({ value: FC(C), mode: "line", joinOnSnap: true });
      Hover(map, [1002, 501]);
      expect(SnapKinds(map)).toEqual(["snapJoin"]);
      DrawClick(map, [1002, 501]);
      DrawClick(map, [1100, 400]);
      Key(map, "Enter");
      RunFrames();
      expect(SnapKinds(map)).toEqual(["snapVertex"]);
    });

    it("Shift + click where no line ends: refused (`nothing-to-join`), nothing is placed", () => {
      const { map, draw, reject } = Setup({ value: FC(C), mode: "line" });
      ShiftDrawClick(map, [500, 900]);
      expect(reject.map((e) => [e.action, e.reason])).toEqual([["draw", "nothing-to-join"]]);
      expect(draw.getState().sketchPoints).toBe(0);
    });

    it("finished on a line's end (joinOnSnap): that line is drawn on backwards from it (`extendLine`), on a single Feature too", () => {
      const { map, draw, finish } = Setup({ value: C, mode: "line", joinOnSnap: true });
      DrawClick(map, [500, 300]);
      Hover(map, [1002, 501]);
      expect(SnapKinds(map)).toEqual(["snapJoin"]);
      DrawClick(map, [1002, 501]);
      Key(map, "Enter");
      expect(finish.map((e) => e.action)).toEqual(["extendLine"]);
      expect((draw.getValue() as Feature<LineString>).geometry.coordinates).toEqual([
        [0, -5],
        [10, -5],
        [5, -3],
      ]);
      expect(draw.undo()).toBe(true);
      expect(draw.getValue()).toBe(C);
    });

    it("the finishing click joins with Shift held on it (or on Enter), the last point placed or the closing click on it", () => {
      for (const finishWith of ["click", "enter", "close"] as const) {
        const { map, draw, finish } = Setup({ value: FC(C), mode: "line" });
        DrawClick(map, [500, 300]);
        if (finishWith === "click") {
          ShiftDrawClick(map, [1002, 501]);
          Key(map, "Enter");
        } else {
          DrawClick(map, [1002, 501]);
          if (finishWith === "enter") Key(map, "Enter", { shiftKey: true });
          else ShiftDrawClick(map, [1002, 501]);
        }
        expect(finish.map((e) => e.action)).toEqual(["extendLine"]);
        expect(Ids(draw)).toEqual(["c"]);
      }
      // Without Shift (and the option off): a new line that just snaps there
      const { map, draw, finish } = Setup({ value: FC(C), mode: "line" });
      DrawClick(map, [500, 300]);
      Hover(map, [1002, 501]);
      expect(SnapKinds(map)).toEqual(["snapVertex"]);
      DrawClick(map, [1002, 501]);
      Key(map, "Enter");
      expect(finish.map((e) => e.action)).toEqual(["drawFeature"]);
      expect(Ids(draw)).toHaveLength(2);
    });

    it("started on one line's end and finished on another's: one line (`joinLines`), the one started from keeps its feature; one undo", () => {
      const { map, draw, finish } = Setup({ value: FC(C, D), mode: "line", joinOnSnap: true });
      DrawClick(map, [1002, 501]);
      DrawClick(map, [1100, 400]);
      Hover(map, [1201, 499]);
      expect(SnapKinds(map)).toEqual(["snapJoin"]);
      DrawClick(map, [1201, 499]);
      Key(map, "Enter");
      expect(finish.map((e) => e.action)).toEqual(["joinLines"]);
      expect(Ids(draw)).toEqual(["c"]);
      expect(Coords(draw, "c")).toEqual([
        [0, -5],
        [10, -5],
        [11, -4],
        [12, -5],
        [20, -5],
      ]);
      expect(Feature(draw, "c")!.properties).toEqual({ id: "c" });
      expect(draw.undo()).toBe(true);
      expect(Ids(draw)).toEqual(["c", "d"]);
    });

    it("finished on the end it started from, or the other end of the same line: refused (`closes-ring`), the shape stays; no join marker there", () => {
      const { map, draw, reject } = Setup({ value: FC(C), mode: "line", joinOnSnap: true });
      DrawClick(map, [1002, 501]);
      DrawClick(map, [500, 300]);
      Hover(map, [2, 501]);
      expect(SnapKinds(map)).toEqual(["snapVertex"]);
      DrawClick(map, [2, 501]);
      Key(map, "Enter");
      expect(reject.map((e) => [e.action, e.reason])).toEqual([["joinLines", "closes-ring"]]);
      expect(draw.getState().sketchPoints).toBe(3);
      expect(Ids(draw)).toEqual(["c"]);
    });

    it("a point removed (Backspace) takes its join with it: the last point left decides", () => {
      const { map, finish } = Setup({ value: FC(C), mode: "line", joinOnSnap: true });
      DrawClick(map, [500, 300]);
      DrawClick(map, [1002, 501]);
      DrawClick(map, [1100, 300]);
      Key(map, "Backspace");
      Key(map, "Enter");
      expect(finish.map((e) => e.action)).toEqual(["extendLine"]);
      const other = Setup({ value: FC(C), mode: "line", joinOnSnap: true });
      DrawClick(other.map, [500, 300]);
      DrawClick(other.map, [700, 300]);
      DrawClick(other.map, [1002, 501]);
      Key(other.map, "Backspace");
      Key(other.map, "Enter");
      expect(other.finish.map((e) => e.action)).toEqual(["drawFeature"]);
    });

    it("finished with only the end: too few points, and the shape stays to go on with", () => {
      const { map, draw, reject } = Setup({ value: FC(C), mode: "line" });
      ShiftDrawClick(map, [1002, 501]);
      Key(map, "Enter");
      expect(reject.map((e) => [e.action, e.reason])).toEqual([["extendLine", "too-few-vertices"]]);
      expect(draw.getState().sketchPoints).toBe(1);
    });
  });

  /** Moves the pointer of the drag in progress */
  function StartDragMove(map: FakeMap, to: [number, number], mods: Mods = {}) {
    map.doc.fire("mousemove", { clientX: to[0], clientY: to[1], ...mods });
    RunFrames();
  }
});

describe("CreateDraw: splitting", () => {
  // A square c (lng/lat -10…-6, screen x -1000…-600, y 600…1000) and a line l across it, under VALUE's line b
  const C: Feature<Polygon> = {
    type: "Feature",
    id: "c",
    properties: { name: "c" },
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [-10, -10],
          [-6, -10],
          [-6, -6],
          [-10, -6],
          [-10, -10],
        ],
      ],
    },
  };
  const L: Feature<LineString> = {
    type: "Feature",
    id: "l",
    properties: {},
    geometry: {
      type: "LineString",
      coordinates: [
        [-9, -11],
        [-9, -5],
      ],
    },
  };
  const value: FeatureCollection = { type: "FeatureCollection", features: [VALUE.features[1]!, C, L] };
  const Pick = (...ids: string[]) => ids.map((featureId) => ({ kind: "feature" as const, featureId, path: [] }));
  const Coords = (draw: { getValue(): unknown }, id: string) => (Feature(draw, id)!.geometry as Polygon).coordinates;
  const Tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  /** Starts an operation that is worked out after the next paint, and lets it get there (wrapped: not awaited) */
  async function Start<T>(p: Promise<T>): Promise<{ done: Promise<T> }> {
    RunFrames();
    await Tick();
    return { done: p };
  }
  let n = 0;
  const createId = () => `new-${n++}`;
  beforeEach(() => (n = 0));
  const RightClick = (map: FakeMap) => {
    const prevented = { value: false };
    map.fire("contextmenu", { point: { x: 0, y: 0 }, originalEvent: { preventDefault: () => (prevented.value = true) } });
    return prevented.value;
  };

  it("cuts the first selected shape by the others (features): the largest piece keeps the feature, the line stays; undo", async () => {
    const { draw, finish } = Setup({ value, createId, splitAs: "features" });
    draw.setSelection(Pick("c"));
    expect(draw.getState()).toMatchObject({ canSplit: false, splitAs: "features" });
    draw.setSelection(Pick("c", "l"));
    expect(draw.getState().canSplit).toBe(true);
    expect(await Settle(draw.splitSelection())).toMatchObject({ ok: true });
    expect(Coords(draw, "c")).toEqual([
      [
        [-9, -10],
        [-6, -10],
        [-6, -6],
        [-9, -6],
        [-9, -10],
      ],
    ]);
    expect(Feature(draw, "new-0")).toMatchObject({ properties: { name: "c" }, geometry: { type: "Polygon" } });
    expect(Feature(draw, "l")).toEqual(L);
    expect((draw.getValue() as FeatureCollection).features.map((f) => f.id)).toEqual(["b", "c", "new-0", "l"]);
    // The pieces are selected; the line is not touched and stays selected
    expect(draw.getSelection()).toEqual(Pick("l", "c", "new-0"));
    expect(finish).toMatchObject([{ action: "split", issues: [] }]);
    draw.undo();
    expect(draw.getValue()).toEqual(value);
  });

  it("multi: the pieces become parts of the same feature; a single Feature value refuses features", async () => {
    const { draw } = Setup({ value, splitAs: "multi" });
    draw.setSelection(Pick("c", "l"));
    await Settle(draw.splitSelection());
    expect(Feature(draw, "c")!.geometry.type).toBe("MultiPolygon");
    const single = Setup({
      splitAs: "features",
      value: {
        ...C,
        geometry: {
          type: "MultiPolygon",
          coordinates: [
            C.geometry.coordinates,
            [
              [
                [-9, -11],
                [-8, -11],
                [-8, -9],
                [-9, -9],
                [-9, -11],
              ],
            ],
          ],
        },
      },
    });
    single.draw.setSelection([
      { kind: "part", featureId: "c", path: [0] },
      { kind: "part", featureId: "c", path: [1] },
    ]);
    expect(await Settle(single.draw.splitSelection())).toMatchObject({ ok: false, reason: "not-single-feature" });
    expect(single.reject).toMatchObject([{ action: "split", reason: "not-single-feature" }]);
    single.draw.setSplitAs("multi");
    expect(single.draw.getState().splitAs).toBe("multi");
    expect(await Settle(single.draw.splitSelection())).toMatchObject({ ok: true });
    expect((single.draw.getValue() as { geometry: { coordinates: unknown[] } }).geometry.coordinates).toHaveLength(3);
  });

  it("split mode: blades are drawn and wait; Enter cuts every shape they cross when nothing is selected, and they go", async () => {
    const { map, draw, finish } = Setup({ value, createId, splitAs: "features" });
    draw.setMode("split");
    // A blade across c and the line l (screen: y = -lat × 100)
    DrawClick(map, [-1100, 800]);
    DrawClick(map, [-500, 800]);
    expect(Key(map, "Enter")).toBe(true);
    expect(draw.getState()).toMatchObject({ blades: 1, sketchPoints: 0, canUndo: true });
    expect(Kinds(map)).toEqual(expect.arrayContaining(["blade", "bladeVertex"]));
    expect(finish).toEqual([]);
    const done = draw.splitWithBlades();
    expect(await Settle(done)).toMatchObject({ ok: true });
    // c's halves (as large: polyclip-ts' order decides which keeps the feature)
    expect([Coords(draw, "c")[0], (Feature(draw, "new-0")!.geometry as Polygon).coordinates[0]].map((r) => r![0]![1]).sort()).toEqual([-10, -8]);
    expect((Feature(draw, "l")!.geometry as LineString).coordinates).toEqual([
      [-9, -11],
      [-9, -8],
    ]);
    expect(Feature(draw, "new-1")!.geometry).toEqual({
      type: "LineString",
      coordinates: [
        [-9, -8],
        [-9, -5],
      ],
    });
    expect(Feature(draw, "b")).toEqual(VALUE.features[1]); // not crossed
    expect(draw.getState()).toMatchObject({ mode: "split", blades: 0 });
    expect(Kinds(map)).not.toContain("blade");
    expect(finish.map((e) => e.action)).toEqual(["split"]);
  });

  it("split mode: only the selected shapes are cut; a right click finishes the blade being drawn and cuts", async () => {
    const { map, draw } = Setup({ value, createId, splitAs: "features" });
    draw.setSelection(Pick("l"));
    draw.setMode("split");
    DrawClick(map, [-1100, 800]);
    DrawClick(map, [-500, 800]);
    expect(RightClick(map)).toBe(true);
    expect(await Settle(Promise.resolve())).toBeUndefined();
    await Tick();
    expect(Feature(draw, "c")).toEqual(C);
    expect(Feature(draw, "new-0")!.geometry.type).toBe("LineString");
  });

  it("split mode: Esc drops the blade being drawn, then the blades; Backspace and undo remove the last blade; leaving drops them", () => {
    const { map, draw } = Setup({ value });
    draw.setMode("split");
    for (const y of [700, 800, 900]) {
      DrawClick(map, [-1100, y]);
      DrawClick(map, [-500, y]);
      Key(map, "Enter");
    }
    expect(draw.getState().blades).toBe(3);
    expect(Key(map, "Backspace")).toBe(true);
    expect(draw.getState().blades).toBe(2);
    expect(draw.undo()).toBe(true);
    expect(draw.getState().blades).toBe(1);
    DrawClick(map, [-1100, 650]);
    Key(map, "Escape");
    expect(draw.getState()).toMatchObject({ sketchPoints: 0, blades: 1 });
    Key(map, "Escape");
    expect(draw.getState().blades).toBe(0);
    DrawClick(map, [-1100, 650]);
    DrawClick(map, [-500, 650]);
    Key(map, "Enter");
    draw.setMode("select");
    expect(draw.getState()).toMatchObject({ blades: 0, canUndo: false });
    expect(draw.getValue()).toBe(value);
  });

  it("a blade of one point is refused and stays; with no blade there is nothing to cut with", async () => {
    const { map, draw, reject } = Setup({ value });
    draw.setMode("split");
    DrawClick(map, [-1100, 800]);
    Key(map, "Enter");
    expect(reject).toMatchObject([{ action: "draw", reason: "too-few-vertices" }]);
    expect(draw.getState()).toMatchObject({ sketchPoints: 1, blades: 0 });
    draw.cancelSketch();
    expect(await draw.splitWithBlades()).toMatchObject({ ok: false, reason: "no-blade" });
    expect(reject.at(-1)).toMatchObject({ action: "split", reason: "no-blade" });
  });

  it("a blade that ends inside a polygon is refused, and the blades stay to be fixed", async () => {
    const { map, draw, reject } = Setup({ value });
    draw.setMode("split");
    DrawClick(map, [-1100, 800]);
    DrawClick(map, [-800, 800]);
    Key(map, "Enter");
    expect(await Settle(draw.splitWithBlades())).toMatchObject({ ok: false, reason: "blade-end-enclosed" });
    expect(reject.at(-1)).toMatchObject({ action: "split", reason: "blade-end-enclosed" });
    expect(draw.getState().blades).toBe(1);
    expect(draw.getValue()).toBe(value);
  });

  it("a blade's vertex drags (and snaps), its edge drags the whole blade; a press that does not move does nothing", async () => {
    const { map, draw } = Setup({ value });
    draw.setMode("split");
    DrawClick(map, [-1100, 800]);
    DrawClick(map, [-800, 800]);
    Key(map, "Enter");
    const Blade = () => (Handles(map).find((f) => f.properties!.kind === "blade")!.geometry as { coordinates: number[][][] }).coordinates[0];
    // The end inside c goes out to the right
    expect(DragVertex(map, [-800, 800], [300, 0])).toBe(true);
    expect(Blade()).toEqual([
      [-11, -8],
      [-5, -8],
    ]);
    // Onto c's corner it snaps
    DragVertex(map, [-500, 800], [-98, -198]);
    expect(Blade()![1]).toEqual([-6, -6]);
    // The edge moves the whole blade
    DragVertex(map, [-850, 700], [0, 100]);
    expect(Blade()).toEqual([
      [-11, -9],
      [-6, -7],
    ]);
    expect(draw.getState().blades).toBe(1);
    // A press on the blade that does not move: nothing, no blade is started there; double clicks neither (a vertex, an edge)
    const BladeDblClick = (at: [number, number]) => {
      for (let i = 0; i < 2; i++) {
        map.fire("mousedown", { point: { x: at[0], y: at[1] }, lngLat: map.unproject(at), originalEvent: { button: 0, clientX: at[0], clientY: at[1] }, preventDefault() {} });
        map.doc.fire("mouseup", {});
        DrawClick(map, at);
      }
      map.fire("dblclick", { point: { x: at[0], y: at[1] }, lngLat: map.unproject(at), preventDefault() {} });
    };
    BladeDblClick([-1100, 900]);
    expect(draw.getState()).toMatchObject({ sketchPoints: 0, blades: 1 });
    await Tick();
    BladeDblClick([-850, 800]);
    expect(draw.getState()).toMatchObject({ sketchPoints: 0, blades: 1 });
    expect(Blade()).toEqual([
      [-11, -9],
      [-6, -7],
    ]);
    // Off the blades, a click starts one
    await Tick();
    DrawClick(map, [-1100, 500]);
    expect(draw.getState().sketchPoints).toBe(1);
  });

  it("pick: the pieces are shown, the largest kept; a click keeps or drops one, Tab cycles, Enter keeps them as parts of the feature", async () => {
    const { map, draw, finish, reject } = Setup({ value, splitAs: "pick" });
    draw.setSelection(Pick("c", "l"));
    const { done } = await Start(draw.splitSelection());
    // c is cut at lng -9: the right piece (3 × 4) is the larger
    expect(draw.getState()).toMatchObject({ busy: false, splitChoice: null, picking: { pieces: 2, kept: 1, refused: null } });
    expect(Kinds(map)).toEqual(expect.arrayContaining(["pickKeep", "pickDrop"]));
    // Tab: the smaller one, then both, then the larger one again
    expect(Key(map, "Tab")).toBe(true);
    expect(draw.getState().picking).toMatchObject({ kept: 1 });
    expect(draw.cyclePick()).toBe(true);
    expect(draw.getState().picking).toMatchObject({ kept: 2 });
    expect(Kinds(map)).not.toContain("pickDrop");
    draw.cyclePick();
    // The shape being split is hidden meanwhile
    expect(JSON.stringify(map.getLayer(LayerIds("kzd").fill)!.filter)).toContain('"!"');
    // Other operations wait, and the can* flags say so
    expect(draw.getState()).toMatchObject({ canDelete: false, canSplit: false, canUndo: false });
    expect(draw.deleteSelection()).toMatchObject({ ok: false, reason: "busy" });
    // Click in the left piece (lng -9.5): kept too, and dropped again
    DrawClick(map, [-950, 800]);
    expect(draw.getState().picking).toEqual({ pieces: 2, kept: 2, refused: null });
    DrawClick(map, [-950, 800]);
    expect(draw.getState().picking).toEqual({ pieces: 2, kept: 1, refused: null });
    expect(Kinds(map)).toEqual(expect.arrayContaining(["pickKeep", "pickDrop"]));
    expect(Key(map, "Enter")).toBe(true);
    expect(await done).toMatchObject({ ok: true });
    expect(Feature(draw, "c")!.geometry).toEqual({
      type: "Polygon",
      coordinates: [
        [
          [-9, -10],
          [-6, -10],
          [-6, -6],
          [-9, -6],
          [-9, -10],
        ],
      ],
    });
    expect(draw.getState().picking).toBeNull();
    expect(JSON.stringify(map.getLayer(LayerIds("kzd").fill)!.filter)).not.toContain('"!"');
    expect(finish.map((e) => e.action)).toEqual(["split"]);
    expect(reject.map((e) => e.reason)).toEqual(["busy"]);
  });

  it("pick with blades: undo() and clearBlades() leave the blades alone while picking (as the keys and the toolbar do)", async () => {
    const { map, draw } = Setup({ value, splitAs: "pick", createId });
    draw.setMode("split");
    DrawClick(map, [-1100, 800]);
    DrawClick(map, [-500, 800]);
    Key(map, "Enter");
    const { done } = await Start(draw.splitWithBlades());
    expect(draw.getState()).toMatchObject({ blades: 1, canUndo: false });
    expect(draw.getState().picking).not.toBeNull();
    expect(draw.undo()).toBe(false);
    expect(draw.clearBlades()).toBe(false);
    expect(draw.getState().blades).toBe(1);
    expect(draw.confirmPick()).toBe(true);
    expect(await done).toMatchObject({ ok: true });
    expect(draw.getState()).toMatchObject({ blades: 0, canUndo: true });
  });

  it("pick: Esc (or leaving the mode) splits nothing (cancelled, no reject); keeping none can not be confirmed, and picking goes on", async () => {
    const { map, draw, reject } = Setup({ value, splitAs: "pick" });
    draw.setSelection(Pick("c", "l"));
    let { done } = await Start(draw.splitSelection());
    Key(map, "Escape");
    expect(await done).toEqual({ ok: false, reason: "cancelled" });
    ({ done } = await Start(draw.splitSelection()));
    draw.setMode("line");
    expect(await done).toEqual({ ok: false, reason: "cancelled" });
    expect(reject).toEqual([]);
    draw.setMode("select");
    ({ done } = await Start(draw.splitSelection()));
    DrawClick(map, [-700, 800]);
    expect(draw.getState().picking).toEqual({ pieces: 2, kept: 0, refused: { reason: "empty-result" } });
    expect(draw.confirmPick()).toBe(false);
    expect(reject).toMatchObject([{ action: "split", reason: "empty-result" }]);
    expect(draw.getState().picking).not.toBeNull();
    expect(draw.cancelPick()).toBe(true);
    expect(await done).toEqual({ ok: false, reason: "cancelled" });
    expect(draw.getValue()).toBe(value);
  });

  it("beforeSplit: false splits nothing; a value is made in its place (checked); a Promise waits, unless the value changed", async () => {
    const asked: unknown[] = [];
    let answer: unknown = false;
    const { draw, reject, finish } = Setup({
      value,
      createId,
      splitAs: "features",
      beforeSplit: (e) => {
        asked.push(e);
        return answer as never;
      },
    });
    draw.setSelection(Pick("c", "l"));
    expect(await Settle(draw.splitSelection())).toEqual({ ok: false, reason: "cancelled" });
    expect(asked[0]).toMatchObject({ splitAs: "features", before: value, cuts: [{ featureId: "c", part: 0 }] });
    expect((asked[0] as { after: FeatureCollection }).after.features.map((f) => f.id)).toEqual(["b", "c", "new-0", "l"]);
    expect(draw.getValue()).toBe(value);
    // Another value in its place: rounded as setValue rounds
    answer = { type: "FeatureCollection", features: [{ type: "Feature", id: "x", properties: {}, geometry: { type: "Point", coordinates: [1.123456789, 2] } }] };
    expect(await Settle(draw.splitSelection())).toMatchObject({ ok: true });
    expect(Feature(draw, "x")!.geometry).toEqual({ type: "Point", coordinates: [1.1234568, 2] });
    expect(finish.map((e) => e.action)).toEqual(["split"]);
    draw.undo();
    // Not GeoJSON: refused as setValue would
    answer = { type: "Nope" };
    draw.setSelection(Pick("c", "l"));
    expect(await Settle(draw.splitSelection())).toMatchObject({ ok: false });
    expect(reject.at(-1)).toMatchObject({ action: "split" });
    expect(draw.getValue()).toBe(value);
    // A Promise: the draw is not blocked meanwhile; the value changed → nothing split
    let resolve!: (v: boolean) => void;
    answer = new Promise<boolean>((r) => (resolve = r));
    const { done } = await Start(draw.splitSelection());
    expect(draw.getState().busy).toBe(false);
    draw.setSelection(Pick("b"));
    draw.deleteSelection();
    resolve(true);
    expect(await done).toMatchObject({ ok: false, reason: "value-changed" });
    expect(reject.at(-1)).toMatchObject({ action: "split", reason: "value-changed" });
    // A Promise that says yes
    draw.undo();
    draw.setSelection(Pick("c", "l"));
    answer = Promise.resolve(true);
    expect(await Settle(draw.splitSelection())).toMatchObject({ ok: true });
    expect((draw.getValue() as FeatureCollection).features).toHaveLength(4);
  });

  describe("asking how to keep the pieces (splitAs: ask, the default)", () => {
    /** Draws a vertical blade at a longitude across c (and l when at -9), finished with Enter */
    function Blade(map: FakeMap, lng: number) {
      DrawClick(map, [lng * 100, 1100]);
      DrawClick(map, [lng * 100, 500]);
      Key(map, "Enter");
    }

    it("waits for a choice among the ways that fit; other operations wait; Enter takes the first (multi)", async () => {
      const { map, draw, finish, reject } = Setup({ value });
      expect(draw.getState().splitAs).toBe("ask");
      draw.setSelection(Pick("c", "l"));
      const { done } = await Start(draw.splitSelection());
      expect(draw.getState()).toMatchObject({ busy: false, picking: null, splitChoice: { pieces: 2, options: ["multi", "features", "pick"] } });
      // The pieces are shown in place of the shape
      expect(Kinds(map)).toContain("pickKeep");
      expect(Kinds(map)).not.toContain("pickDrop");
      expect(draw.getState()).toMatchObject({ canDelete: false, canUndo: false, canSplit: false });
      expect(draw.deleteSelection()).toMatchObject({ ok: false, reason: "busy" });
      expect(draw.confirmPick()).toBe(false);
      expect(draw.chooseSplit("features")).toBe(true);
      expect(await done).toMatchObject({ ok: true });
      expect((draw.getValue() as FeatureCollection).features).toHaveLength(4);
      expect(draw.getState().splitChoice).toBeNull();
      draw.undo();
      draw.setSelection(Pick("c", "l"));
      const second = await Start(draw.splitSelection());
      expect(Key(map, "Enter")).toBe(true);
      expect(await second.done).toMatchObject({ ok: true });
      expect(Feature(draw, "c")!.geometry.type).toBe("MultiPolygon");
      expect(finish.map((e) => e.action)).toEqual(["split", "undo", "split"]);
      expect(reject.map((e) => e.reason)).toEqual(["busy"]);
    });

    it("pick chosen: the pieces are picked from the largest, and beforeSplit is asked with the way chosen", async () => {
      const ways: string[] = [];
      const { map, draw } = Setup({ value, beforeSplit: (e) => void ways.push(e.splitAs) });
      draw.setSelection(Pick("c", "l"));
      const { done } = await Start(draw.splitSelection());
      expect(draw.chooseSplit("pick")).toBe(true);
      expect(draw.getState()).toMatchObject({ splitChoice: null, picking: { pieces: 2, kept: 1 } });
      Key(map, "Enter");
      expect(await done).toMatchObject({ ok: true });
      expect((Feature(draw, "c")!.geometry as Polygon).coordinates[0]![0]).toEqual([-9, -10]);
      expect(ways).toEqual(["pick"]);
    });

    it("a press on the map, Esc or another key drops the question (cancelled, no reject); the blades stay and Enter asks again; Tab does not", async () => {
      const { map, draw, reject } = Setup({ value });
      draw.setMode("split");
      Blade(map, -9);
      let done = draw.splitWithBlades();
      await Start(done);
      expect(draw.getState().splitChoice).not.toBeNull();
      // A press (and its click) on the map: dropped, and the click starts no blade
      map.fire("mousedown", { point: { x: -700, y: 300 }, lngLat: map.unproject([-700, 300]), originalEvent: { button: 0 }, preventDefault() {} });
      DrawClick(map, [-700, 300]);
      expect(await done).toEqual({ ok: false, reason: "cancelled" });
      expect(draw.getState()).toMatchObject({ splitChoice: null, blades: 1, sketchPoints: 0 });
      // Enter asks again; Tab and Shift do not drop it, Esc does
      Key(map, "Enter");
      await Settle(Promise.resolve());
      expect(draw.getState().splitChoice).not.toBeNull();
      expect(Key(map, "Tab")).toBe(false);
      Key(map, "Shift");
      expect(draw.getState().splitChoice).not.toBeNull();
      Key(map, "Escape");
      expect(draw.getState()).toMatchObject({ splitChoice: null, blades: 1 });
      // Another key drops it too (and goes on to the map)
      done = draw.splitWithBlades();
      await Start(done);
      expect(Key(map, "ArrowLeft")).toBe(false);
      expect(await done).toEqual({ ok: false, reason: "cancelled" });
      expect(draw.cancelSplit()).toBe(false);
      // A right press: dropped, and its right click does not cut again
      done = draw.splitWithBlades();
      await Start(done);
      map.fire("mousedown", { point: { x: -700, y: 300 }, lngLat: map.unproject([-700, 300]), originalEvent: { button: 2 }, preventDefault() {} });
      expect(RightClick(map)).toBe(true);
      expect(await done).toEqual({ ok: false, reason: "cancelled" });
      await Settle(Promise.resolve());
      expect(draw.getState()).toMatchObject({ splitChoice: null, picking: null, busy: false });
      expect(reject).toEqual([]);
      expect(draw.getValue()).toBe(value);
    });

    it("one way only is taken without asking: a single Polygon with only Polygon allowed goes straight to picking", async () => {
      const { map, draw, finish } = Setup({ value: C, geometryTypes: ["Polygon"] });
      draw.setMode("split");
      Blade(map, -9);
      const { done } = await Start(draw.splitWithBlades());
      expect(draw.getState()).toMatchObject({ splitChoice: null, picking: { pieces: 2, kept: 1, refused: null } });
      // Both kept would be a MultiPolygon: all is skipped by Tab, and keeping both is refused with the reason
      draw.cyclePick();
      draw.cyclePick();
      expect(draw.getState().picking).toMatchObject({ kept: 1 });
      DrawClick(map, [-950, 800]);
      expect(draw.getState().picking).toMatchObject({ kept: 2, refused: { reason: "type-not-allowed", detail: { featureId: "c", type: "MultiPolygon" } } });
      DrawClick(map, [-950, 800]);
      Key(map, "Enter");
      expect(await done).toMatchObject({ ok: true });
      expect(draw.getValue()).toMatchObject({ type: "Feature", id: "c", geometry: { type: "Polygon" } });
      expect(finish.map((e) => e.action)).toEqual(["split"]);
    });

    it("three pieces: Tab keeps the largest, the next, the smallest, then all; one type only: features and pick are offered", async () => {
      const { map, draw } = Setup({ value: { type: "FeatureCollection", features: [C] }, geometryTypes: ["Polygon"], createId });
      draw.setMode("split");
      Blade(map, -9);
      Blade(map, -7.5);
      const { done } = await Start(draw.splitWithBlades());
      expect(draw.getState().splitChoice).toEqual({ pieces: 3, options: ["features", "pick"] });
      draw.chooseSplit("pick");
      const Kept = () => (Handles(map).find((f) => f.properties!.kind === "pickKeep")!.geometry as { coordinates: Position[][][] }).coordinates.map((p) => p[0]![0]![0]);
      // Widths: -10…-9 is 1, -9…-7.5 is 1.5, -7.5…-6 is 1.5 (as large: the first one cut comes first)
      const order = [Kept()];
      for (let i = 0; i < 3; i++) {
        Key(map, "Tab");
        order.push(Kept());
      }
      expect(order.map((k) => k.length)).toEqual([1, 1, 1, 1]);
      expect(
        order
          .slice(0, 3)
          .flat()
          .sort((a, b) => a! - b!),
      ).toEqual([-10, -9, -7.5]);
      expect(order[2]).toEqual([-10]);
      expect(order[3]).toEqual(order[0]); // all skipped: back to the largest
      Key(map, "Enter");
      expect(await done).toMatchObject({ ok: true });
    });

    it("only LineString allowed: a line cut by a polygon offers features and pick; with no line or polygon type, nothing is cut", async () => {
      const { draw } = Setup({ value: { type: "FeatureCollection", features: [C, L] }, geometryTypes: ["LineString"] });
      draw.setSelection(Pick("l", "c"));
      // l cut in three by c (in, out): a MultiLineString is not allowed, LineStrings of their own are
      const { done } = await Start(draw.splitSelection());
      expect(draw.getState().splitChoice).toEqual({ pieces: 3, options: ["features", "pick"] });
      draw.cancelSplit();
      expect(await done).toEqual({ ok: false, reason: "cancelled" });
      const points = Setup({ value: { type: "FeatureCollection", features: [C, L] }, geometryTypes: ["Point"] });
      points.draw.setSelection(Pick("l", "c"));
      expect(points.draw.getState()).toMatchObject({ canSplit: false, modes: ["static", "select", "point"] });
    });
  });

  it("a draw destroyed while picking resolves with destroyed", async () => {
    const { draw } = Setup({ value, splitAs: "pick" });
    draw.setSelection(Pick("c", "l"));
    const { done } = await Start(draw.splitSelection());
    draw.destroy();
    expect(await done).toEqual({ ok: false, reason: "destroyed" });
  });
});

describe("CreateDraw: allowed geometry types", () => {
  const Square = (id: string, x: number): Feature<Polygon> => ({
    type: "Feature",
    id,
    properties: {},
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [x, 0],
          [x + 1, 0],
          [x + 1, 1],
          [x, 1],
          [x, 0],
        ],
      ],
    },
  });
  const Two: FeatureCollection = { type: "FeatureCollection", features: [Square("p", 0), Square("q", 5)] };

  it("the drawing modes whose shape no allowed type takes are not offered: state.modes, and setMode refuses them", () => {
    const { draw, reject } = Setup({ geometryTypes: ["Polygon"] });
    expect(draw.getState()).toMatchObject({ geometryTypes: ["Polygon"], modes: ["static", "select", "polygon", "rectangle", "circle", "split"] });
    draw.setMode("line");
    expect(draw.getState().mode).toBe("select");
    expect(reject).toEqual([{ action: "setMode", reason: "type-not-allowed", detail: { mode: "line" } }]);
    draw.setMode("polygon");
    expect(draw.getState().mode).toBe("polygon");
    // No longer offered: back to select
    draw.setGeometryTypes(["MultiPoint"]);
    expect(draw.getState()).toMatchObject({ mode: "select", modes: ["static", "select", "point"] });
    draw.setGeometryTypes(null);
    expect(draw.getState()).toMatchObject({ geometryTypes: null, modes: ["static", "select", "point", "line", "polygon", "rectangle", "circle", "split"] });
    expect(() => draw.setGeometryTypes(["Circle" as never])).toThrow(RangeError);
    // A mode given that is not offered starts as select
    expect(Setup({ mode: "point", geometryTypes: ["LineString"] }).draw.getState().mode).toBe("select");
  });

  it("only MultiPolygon allowed: a polygon drawn as a new feature becomes a MultiPolygon of one part (ST_Multi)", () => {
    const { map, draw, finish } = Setup({ value: { type: "FeatureCollection", features: [] }, geometryTypes: ["MultiPolygon"], createId: () => "new", mode: "rectangle" });
    DrawClick(map, [0, 0]);
    DrawClick(map, [100, -100]);
    expect(finish.map((e) => e.action)).toEqual(["drawFeature"]);
    expect(Feature(draw, "new")!.geometry).toEqual({
      type: "MultiPolygon",
      coordinates: [
        [
          [
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 1],
            [0, 0],
          ],
        ],
      ],
    });
    expect(draw.getSelection()).toEqual([{ kind: "feature", featureId: "new", path: [] }]);
  });

  it("known only from the result: polygons apart combined (a MultiPolygon) with only Polygon allowed are refused, nothing changes", async () => {
    const { draw, reject, finish } = Setup({ value: Two, geometryTypes: ["Polygon"] });
    draw.setSelection([
      { kind: "feature", featureId: "p", path: [] },
      { kind: "feature", featureId: "q", path: [] },
    ]);
    expect(draw.getState().canUnion).toBe(true);
    expect(await Settle(draw.unionPolygons())).toMatchObject({ ok: false, reason: "type-not-allowed", detail: { featureId: "p", type: "MultiPolygon" } });
    expect(reject).toMatchObject([{ action: "unionPolygons", reason: "type-not-allowed" }]);
    expect(draw.getValue()).toBe(Two);
    expect(finish).toEqual([]);
    // No polygon type allowed: combining and subtracting are not offered
    draw.setGeometryTypes(["LineString"]);
    expect(draw.getState()).toMatchObject({ canUnion: false, canSubtract: false });
  });

  it("a value with other types is accepted as it is, and they are reported in issues (also after an edit of them)", () => {
    const { draw, finish } = Setup({ geometryTypes: ["Polygon"] });
    expect(draw.setValue(Two)).toEqual({ ok: true, value: { changed: true, issues: [] } });
    const r = draw.setValue(VALUE);
    expect(r).toMatchObject({ ok: true, value: { issues: [{ kind: "type-not-allowed", featureId: "b", path: [] }] } });
    expect(draw.getValue()).toBe(VALUE);
    // Moving the line keeps its type: it is not refused, and still reported
    draw.setSelection([{ kind: "feature", featureId: "b", path: [] }]);
    expect(draw.moveSelection([1, 0])).toMatchObject({ ok: true });
    expect(finish.at(-1)!.issues).toEqual([{ kind: "type-not-allowed", featureId: "b", path: [] }]);
  });
});

describe("CreateDraw: world copies and the antimeridian", () => {
  // The fake map does not wrap what it unprojects (as MapLibre): x = (lng + 360) × 100 is the copy to the east

  it("a vertex on a world copy is hit and dragged, and stays in the value's longitudes", () => {
    const { map, draw, finish } = Setup();
    SelectFeature(map, 1);
    // vertex [10, 10] of "a" on the copy 360° east is at screen (37000, -1000); move it by +50 px = +0.5°
    expect(DragVertex(map, [37001, -1001], [50, 0])).toBe(true);
    expect(finish).toMatchObject([{ action: "moveVertices" }]);
    const ring = (Feature(draw, "a")!.geometry as Polygon).coordinates[0]!;
    expect(ring[2]).toEqual([10.5, 10]);
  });

  it("an edge is hit on a world copy, at the place in the value", () => {
    const { draw } = Setup();
    expect(draw.hitTest({ x: 36500, y: 0 })).toMatchObject({ kind: "segment", featureId: "a", position: [5, 0] });
  });

  it("a point drawn on a world copy goes into the value within ±180", () => {
    const { map, draw } = Setup({ createId: () => "p" });
    draw.setMode("point");
    DrawClick(map, [37000, -500]);
    expect(Feature(draw, "p")!.geometry).toEqual({ type: "Point", coordinates: [10, 5] });
  });

  it("a line drawn across the antimeridian stays continuous, also when the view was wrapped after a pan", () => {
    const { map, draw } = Setup({ createId: () => "l" });
    draw.setMode("line");
    DrawClick(map, [17950, -500]); // 179.5
    // The view's center wrapped back after a pan: the point at 180.5 now comes as -179.5
    DrawClick(map, [-17950, -500]);
    expect(Key(map, "Enter")).toBe(true);
    expect(Feature(draw, "l")!.geometry).toEqual({
      type: "LineString",
      coordinates: [
        [179.5, 5],
        [180.5, 5],
      ],
    });
  });

  it("snaps to a base vertex on the other side of the antimeridian, at the line's side", () => {
    const base: FeatureCollection = { type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [-179.9, 5] } }] };
    const { map, draw } = Setup({ base, createId: () => "l" });
    draw.setMode("line");
    DrawClick(map, [17980, -500]); // 179.8
    DrawClick(map, [18011, -500]); // 3 px from 180.1, the base vertex's place on this side
    expect(Key(map, "Enter")).toBe(true);
    expect(Feature(draw, "l")!.geometry).toEqual({
      type: "LineString",
      coordinates: [
        [179.8, 5],
        [180.1, 5],
      ],
    });
  });
});

describe("CreateDraw: selecting with a rectangle without Shift, and circles", () => {
  it("boxSelect: a drag from where nothing is dragged selects the vertices inside, added; off again, it pans", () => {
    const { map, draw } = Setup({ boxSelect: true });
    expect(draw.getState().boxSelect).toBe(true);
    expect(Press(map, [150, -450], [300, 300])).toBe(true);
    expect(draw.getSelection()).toEqual([0, 1, 2, 3].map((i) => ({ kind: "vertex", featureId: "a", path: [1, i] })));
    // again over the line's first vertex: added to what is there (the click after the drag is not a click)
    Press(map, [1990, 10], [20, -20]);
    expect(draw.getSelection()).toHaveLength(5);
    draw.setBoxSelect(false);
    expect(draw.getState().boxSelect).toBe(false);
    expect(Press(map, [5000, 5000], [300, 300])).toBe(false);
  });

  it("boxSelect: a press that does not move is a click (on nothing, it deselects), and a vertex is dragged as usual", async () => {
    const { map, draw, finish } = Setup({ boxSelect: true });
    Press(map, [150, -450], [300, 300]);
    expect(draw.getSelection()).toHaveLength(4);
    await new Promise((resolve) => setTimeout(resolve, 0)); // the click after the drag is over
    Press(map, [5000, 5000], [0, 0]);
    expect(draw.getSelection()).toEqual([]);
    draw.setSelection([{ kind: "vertex", featureId: "b", path: [0] }]);
    DragVertex(map, [2000, 0], [100, 0]);
    expect(finish).toMatchObject([{ action: "moveVertices" }]);
  });

  it("circle: a click places the centre, a second one a point on the circle; `circleSteps` vertices at the same distance", () => {
    const { map, draw, finish } = Setup({ createId: () => "new", circleSteps: 8 });
    expect(draw.getState().modes).toContain("circle");
    draw.setMode("circle");
    DrawDblClick(map, [2000, -2000]);
    expect(draw.getState().sketchPoints).toBe(1);
    Hover(map, [2100, -2000]);
    expect((Sketch(map) as { coordinates: number[][][] }).coordinates[0]).toHaveLength(9);
    DrawClick(map, [2100, -2000]);
    expect(finish).toMatchObject([{ action: "drawFeature" }]);
    const ring = (Feature(draw, "new")!.geometry as { coordinates: number[][][] }).coordinates[0]!;
    expect(ring).toHaveLength(9);
    expect(ring[0]).toEqual(ring[8]);
    const radius = distance([20, 20], [21, 20]);
    for (const p of ring) expect(distance([20, 20], p)).toBeCloseTo(radius, 3);
    expect(draw.getState().sketchPoints).toBe(0);
  });

  it("circle: a radius of nothing is refused and the centre stays; Esc cancels; circleSteps is checked", () => {
    const { map, draw, finish, reject } = Setup({ mode: "circle" });
    DrawClick(map, [2000, -2000]);
    draw.finishSketch();
    expect(reject).toMatchObject([{ reason: "too-few-vertices" }]);
    expect(draw.getState().sketchPoints).toBe(1);
    Key(map, "Escape");
    expect(draw.getState().sketchPoints).toBe(0);
    expect(finish).toEqual([]);
    expect(() => draw.setCircleSteps(2)).toThrow(RangeError);
    expect(() => draw.setCircleSteps(6.5)).toThrow(RangeError);
    draw.setCircleSteps(6);
    DrawClick(map, [3000, -2000]);
    DrawClick(map, [3100, -2000]);
    expect((draw.getValue() as FeatureCollection).features.at(-1)!.geometry).toMatchObject({ type: "Polygon" });
    expect(((draw.getValue() as FeatureCollection).features.at(-1)!.geometry as { coordinates: number[][][] }).coordinates[0]).toHaveLength(7);
  });
});

describe("CreateDraw: shapes that are selected and deleted but not edited by hand (editShapes)", () => {
  const NO_VERTICES = ["in", ["id"], ["literal", []]];

  it("off: anything in a shape selects the whole shape; nothing is dragged, nudged or inserted, and no vertex is shown", () => {
    const { map, draw, finish } = Setup({ editShapes: false });
    expect(draw.getState().editShapes).toBe(false);
    Click(map, [1000, 0], [{ id: 1 }]); // on a vertex of "a"
    expect(draw.getSelection()).toEqual([{ kind: "feature", featureId: "a", path: [] }]);
    expect(draw.hitTest({ x: 1000, y: 0 })).toEqual({ kind: "feature", featureId: "a" });
    expect(map.getLayer("kzd-vertex")!.filter).toEqual(NO_VERTICES);
    expect(Kinds(map)).not.toContain("midpoint");
    expect(DragVertex(map, [1000, 0], [100, 0])).toBe(false); // the map pans
    expect(Press(map, [500, 0], [0, 0], { metaKey: true })).toBe(false);
    expect(Key(map, "ArrowRight")).toBe(false); // the map's own keys
    expect(finish).toEqual([]);
    expect(draw.getValue()).toBe(VALUE);

    draw.setSelection([{ kind: "vertex", featureId: "b", path: [0] }]);
    expect(draw.getSelection()).toEqual([{ kind: "feature", featureId: "b", path: [] }]);
    ShiftDrag(map, [-50, 50], [150, -50]); // around a vertex of "a": "a" is added
    expect(draw.getSelection()).toEqual([
      { kind: "feature", featureId: "b", path: [] },
      { kind: "feature", featureId: "a", path: [] },
    ]);
    expect(Key(map, "Delete")).toBe(true);
    expect(finish).toMatchObject([{ action: "deleteFeatures" }]);
    expect((draw.getValue() as FeatureCollection).features).toEqual([]);
  });

  it("turned off, the selection becomes whole shapes; drawn shapes are new features and lines are not drawn on; on again, as before", () => {
    let n = 0;
    const { map, draw, finish } = Setup({ createId: () => (n++ === 0 ? "new" : "line"), joinOnSnap: true });
    draw.setSelection([{ kind: "vertex", featureId: "a", path: [0, 0] }]);
    draw.setEditShapes(false);
    expect(draw.getState().editShapes).toBe(false);
    expect(draw.getSelection()).toEqual([{ kind: "feature", featureId: "a", path: [] }]);

    // Inside "a" (selected): a new feature, not a hole of it
    expect(
      draw.addShape({
        type: "Polygon",
        coordinates: [
          [
            [6, 6],
            [8, 6],
            [8, 8],
            [6, 6],
          ],
        ],
      }).ok,
    ).toBe(true);
    expect(finish).toMatchObject([{ action: "drawFeature" }]);
    expect(draw.getSelection()).toEqual([{ kind: "feature", featureId: "new", path: [] }]);

    // From the end of "b", with joining on: a line of its own
    draw.setMode("line");
    DrawClick(map, [3000, 0]);
    DrawClick(map, [3000, -500]);
    expect(Key(map, "Enter")).toBe(true);
    expect(finish.map((e) => e.action)).toEqual(["drawFeature", "drawFeature"]);
    expect(Feature(draw, "b")!.geometry).toEqual(VALUE.features[1]!.geometry);
    expect(Feature(draw, "line")!.geometry).toMatchObject({ type: "LineString" });

    draw.setMode("select");
    draw.setEditShapes(true);
    draw.setSelection([{ kind: "feature", featureId: "a", path: [] }]);
    expect(draw.hitTest({ x: 1000, y: 0 })).toMatchObject({ kind: "vertex", featureId: "a" });
  });
});

describe("CreateDraw: vertices on the same position move together (linked)", () => {
  // Two squares sharing the edge x = 10, and a Point on their shared top corner
  const Square = (x0: number, x1: number): Polygon => ({
    type: "Polygon",
    coordinates: [
      [
        [x0, 0],
        [x1, 0],
        [x1, 10],
        [x0, 10],
        [x0, 0],
      ],
    ],
  });
  const NEIGHBOURS: FeatureCollection = {
    type: "FeatureCollection",
    features: [
      { type: "Feature", id: "a", properties: {}, geometry: Square(0, 10) },
      { type: "Feature", id: "b", properties: {}, geometry: Square(10, 20) },
      { type: "Feature", id: "p", properties: {}, geometry: { type: "Point", coordinates: [10, 10] } },
    ],
  };
  const LinkedSetup = (options: Parameters<typeof CreateDraw>[1] = {}) => Setup({ value: NEIGHBOURS, ...options });
  const Ring = (draw: ReturnType<typeof CreateDraw>, id: string) => ((Feature(draw, id)!.geometry as Polygon).coordinates[0] as number[][]).map((p) => p.join(","));
  const PointAt = (draw: ReturnType<typeof CreateDraw>) => (Feature(draw, "p")!.geometry as { coordinates: number[] }).coordinates.join(",");
  const Linked = (map: FakeMap) => (Handles(map).find((f) => f.properties!.kind === "linkedVertex")?.geometry as { coordinates: number[][] } | undefined)?.coordinates ?? null;
  const A1 = { kind: "vertex", featureId: "a", path: [0, 1] } as const;

  it("is on by default; dragging a shared vertex moves the neighbour's (its closing position too) as one operation, and the selection stays", () => {
    const { map, draw, finish } = LinkedSetup();
    expect(draw.getState().linked).toBe(true);
    draw.setSelection([A1]);
    DragVertex(map, [1000, 0], [0, 100]); // [10,0] to [10,-1]
    expect(Ring(draw, "a")).toEqual(["0,0", "10,-1", "10,10", "0,10", "0,0"]);
    expect(Ring(draw, "b")).toEqual(["10,-1", "20,0", "20,10", "10,10", "10,-1"]);
    expect(PointAt(draw)).toBe("10,10");
    expect(finish.map((e) => e.action)).toEqual(["moveVertices"]);
    expect(draw.getSelection()).toEqual([A1]);
    draw.undo();
    expect(draw.getValue()).toEqual(NEIGHBOURS);
  });

  it("dragging a shared segment moves both ends in the neighbour and the Point on the corner", () => {
    const { map, draw, finish } = LinkedSetup();
    draw.setSelection([{ kind: "segment", featureId: "a", path: [0, 1] }]);
    DragVertex(map, [1000, -300], [100, 0]); // the edge x = 10 to x = 11
    expect(Ring(draw, "a")).toEqual(["0,0", "11,0", "11,10", "0,10", "0,0"]);
    expect(Ring(draw, "b")).toEqual(["11,0", "20,0", "20,10", "11,10", "11,0"]);
    expect(PointAt(draw)).toBe("11,10");
    expect(finish.map((e) => e.action)).toEqual(["moveSegment"]);
    expect(draw.getSelection()).toEqual([{ kind: "segment", featureId: "a", path: [0, 1] }]);
  });

  it("the arrow keys and moveSelection move the linked vertices too; a whole shape moves alone", () => {
    const { map, draw, finish } = LinkedSetup();
    draw.setSelection([{ kind: "vertex", featureId: "a", path: [0, 2] }]);
    Key(map, "ArrowRight"); // 1 px = 0.01°
    expect(Ring(draw, "b")[3]).toBe("10.01,10");
    expect(PointAt(draw)).toBe("10.01,10");
    expect(draw.moveSelection([0, 1]).ok).toBe(true);
    expect(Ring(draw, "a")[2]).toBe("10.01,11");
    expect(Ring(draw, "b")[3]).toBe("10.01,11");
    expect(PointAt(draw)).toBe("10.01,11");
    expect(draw.getSelection()).toEqual([{ kind: "vertex", featureId: "a", path: [0, 2] }]);
    expect(finish.map((e) => e.action)).toEqual(["moveVertices", "moveVertices"]);

    draw.setSelection([{ kind: "feature", featureId: "a", path: [] }]);
    const b = Feature(draw, "b");
    expect(draw.moveSelection([-1, 0]).ok).toBe(true);
    expect(Ring(draw, "a")[0]).toBe("-1,0");
    expect(Feature(draw, "b")).toBe(b);
  });

  it("off (the option or setLinked), the vertex moves alone and nothing is marked", () => {
    const { map, draw } = LinkedSetup({ linked: false });
    expect(draw.getState().linked).toBe(false);
    draw.setSelection([A1]);
    expect(Linked(map)).toBeNull();
    draw.setLinked(true);
    expect(draw.getState().linked).toBe(true);
    expect(Linked(map)).toEqual([[10, 0]]);
    draw.setLinked(false);
    expect(Linked(map)).toBeNull();
    DragVertex(map, [1000, 0], [0, 100]);
    expect(Ring(draw, "a")[1]).toBe("10,-1");
    expect(Ring(draw, "b")[0]).toBe("10,0");
  });

  it("a neighbour the move makes cross itself is shown and refused like the shape moved", () => {
    const { map, draw, finish, reject } = LinkedSetup();
    draw.setSelection([A1]);
    map.fire("mousedown", { point: { x: 1000, y: 0 }, lngLat: map.unproject([1000, 0]), originalEvent: { button: 0, clientX: 1000, clientY: 0 }, preventDefault() {} });
    map.doc.fire("mousemove", { clientX: 2500, clientY: -500 }); // [10,0] to [25,5]: b's edge from [10,10] crosses its own
    RunFrames();
    expect(Kinds(map)).toContain("intersectionPoint");
    map.doc.fire("mouseup", {});
    expect(draw.getValue()).toEqual(NEIGHBOURS);
    expect(finish).toEqual([]);
    expect(reject).toMatchObject([{ action: "moveVertices", reason: "self-intersection", detail: { issues: [{ kind: "self-intersection", featureId: "b" }] } }]);
  });

  it("marks the vertices that would move along: linked to the selection, to the vertex under the pointer, and while dragging", () => {
    const { map, draw } = LinkedSetup();
    draw.setSelection([{ kind: "vertex", featureId: "a", path: [0, 0] }]);
    expect(Linked(map)).toBeNull(); // [0,0] is a's alone
    Hover(map, [1000, -1000]); // a's [10,10], shared with b and the Point
    expect(Linked(map)).toEqual([[10, 10]]);
    Hover(map, [500, -500]);
    expect(Linked(map)).toBeNull();
    draw.setSelection([A1, { kind: "vertex", featureId: "a", path: [0, 2] }]);
    expect(Linked(map)).toEqual([
      [10, 0],
      [10, 10],
    ]);
    map.fire("mousedown", { point: { x: 1000, y: 0 }, lngLat: map.unproject([1000, 0]), originalEvent: { button: 0, clientX: 1000, clientY: 0 }, preventDefault() {} });
    map.doc.fire("mousemove", { clientX: 900, clientY: 0 });
    RunFrames();
    expect(Linked(map)).toEqual([
      [9, 0],
      [9, 10],
    ]);
    map.doc.fire("mouseup", {});
    expect(Ring(draw, "b")).toEqual(["9,0", "20,0", "20,10", "9,10", "9,0"]);
  });
});
