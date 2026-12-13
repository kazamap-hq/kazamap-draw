import type { Feature, FeatureCollection, Geometry, Position } from "geojson";
import type { FilterSpecification, MapGeoJSONFeature, Map as MapLibreMap } from "maplibre-gl";
import { MovingVertices, RingKey, type MoveTarget } from "../model/edit.js";
import { ToParts, type Parts } from "../model/geometry.js";
import { ToCollection, type GeoJsonInput, type InputReason } from "../model/input.js";
import { MAX_PRECISION } from "../model/precision.js";
import type { Result } from "../result.js";
import type { DrawCollection, DrawFeature, Selection, VertexRef } from "../model/types.js";
import { SegmentIndex, VertexIndex, type SkipSegment, type SkipVertex } from "./hit.js";

// Snapping: where the pointer goes when it is near something. A provider looks around the pointer and
// returns the best candidate it has; the draw takes the best of all providers (PickSnap). Distances are on screen
// (css px), as for hit testing, so the tolerance means the same at every zoom, with pitch and on globe

export type SnapKind = "vertex" | "edge";

export type SnapCandidate = {
  /** A vertex, or the nearest point on an edge */
  kind: SnapKind;
  /** Where the pointer snaps to (lng/lat) */
  coordinate: Position;
  /** From the pointer, in css px */
  distance: number;
  /** Who found it: "self" for SelfSnap, "base" for BaseSnap; a provider of your own names itself */
  source: string;
  /** The edge snapped to, shown with the marker (for `edge`) */
  segment?: readonly [Position, Position];
  /**
   * For `self` (the draw's own shapes): the vertex snapped to, or the edge's first vertex, in the draw's value. What
   * "join on snap" joins with (see the draw's `joinOnSnap`)
   */
  ref?: VertexRef;
};

export type SnapContext = {
  map: MapLibreMap;
  /** The pointer (where what moves would go), css px from the map's top left */
  point: { x: number; y: number };
  lngLat: Position;
  /** How near a candidate has to be, in css px (the draw's `hitTolerance`) */
  tolerance: number;
  /** The draw's value (in its FeatureCollection form) */
  value: DrawCollection;
  /**
   * The draw's `base` (the shapes not edited), one feature per geometry, numbered (ids and properties are not kept).
   * Empty when there is none. The same object until `setBase`
   */
  base: DrawCollection;
  /**
   * What moves with the pointer (in `value`): not to be snapped to, nor the edges that touch it. Empty while drawing
   * (the shape being drawn is not in the value)
   */
  moving: Selection;
};

/** Looks around the pointer: the best candidate within `ctx.tolerance` (a vertex before an edge), or null */
export type SnapProvider = (ctx: SnapContext) => SnapCandidate | null;

/**
 * The best of the candidates: the nearest vertex, or else the nearest edge point. A vertex comes first even when an
 * edge is nearer: the edges that meet at a vertex are always at least as near as it, so "the nearest" alone would
 * hardly ever give a vertex
 */
export function PickSnap(candidates: readonly (SnapCandidate | null)[]): SnapCandidate | null {
  let best: SnapCandidate | null = null;
  for (const c of candidates) {
    if (!c) continue;
    if (!best || (c.kind === "vertex" && best.kind === "edge") || (c.kind === best.kind && c.distance < best.distance)) best = c;
  }
  return best;
}

/**
 * What is left out while some vertices move: they and the edges that touch them. Their neighbours are not (snapping
 * onto one is allowed, and makes two vertices at the same place)
 */
function Exclusion(targets: Map<string, MoveTarget>): { vertex: SkipVertex; segment: SkipSegment } {
  return {
    vertex: (fi, part, ring, i) => {
      const t = targets.get(RingKey(fi, part, ring));
      return !!t && (t.indices === "all" || t.indices.has(i));
    },
    segment: (fi, part, ring, i, j) => {
      const t = targets.get(RingKey(fi, part, ring));
      return !!t && (t.indices === "all" || t.indices.has(i) || t.indices.has(j));
    },
  };
}

/** The indexes a provider searches (built once per collection) */
type SnapIndexes = { vertices: VertexIndex; segments: SegmentIndex };

const Indexes = (fc: DrawCollection): SnapIndexes => ({ vertices: new VertexIndex(fc), segments: new SegmentIndex(fc) });

/**
 * The nearest vertex within the tolerance, or else the nearest edge point, leaving out what `skip` names. With
 * `withRef`, the candidate tells which vertex (edge) of the indexed collection it is
 */
function Nearest(index: SnapIndexes, ctx: SnapContext, source: string, skip?: { vertex?: SkipVertex; segment?: SkipSegment }, withRef = false): SnapCandidate | null {
  const { map, point, tolerance } = ctx;
  const vertex = index.vertices.nearest(map, point, tolerance, skip?.vertex);
  if (vertex) {
    const c: SnapCandidate = { kind: "vertex", coordinate: vertex.position, distance: vertex.distance, source };
    return withRef ? { ...c, ref: { featureId: vertex.featureId, path: vertex.path } } : c;
  }
  const edge = index.segments.nearestWithEnds(map, point, tolerance, skip?.segment);
  if (!edge) return null;
  const c: SnapCandidate = { kind: "edge", coordinate: edge.position, distance: edge.distance, source, segment: edge.ends };
  return withRef ? { ...c, ref: { featureId: edge.featureId, path: edge.path } } : c;
}

/**
 * Snaps to the vertices and edges of the draw's own shapes (all of them, selected or not), leaving out what moves.
 * The point on an edge is the nearest one on screen, so it lies on the edge as MapLibre draws it
 */
export function SelfSnap(): SnapProvider {
  // Per value: built on the first snap, then reused while the value stays (a drag snaps against the value it started from)
  const indexes = new WeakMap<DrawCollection, SnapIndexes>();
  const exclusions = new WeakMap<DrawCollection, { moving: Selection; exclusion: ReturnType<typeof Exclusion> | null }>();
  return (ctx) => {
    const { value, moving } = ctx;
    let index = indexes.get(value);
    if (!index) indexes.set(value, (index = Indexes(value)));
    let ex = exclusions.get(value);
    if (ex?.moving !== moving) {
      const targets = moving.length > 0 ? MovingVertices(value, moving) : null;
      exclusions.set(value, (ex = { moving, exclusion: targets?.ok ? Exclusion(targets.value) : null }));
    }
    return Nearest(index, ctx, "self", ex.exclusion ?? undefined, true);
  };
}

/** GeoJSON given to GeoJsonSnap was not accepted (`reason` as for a draw's value; `detail.where` says which geometry) */
export class SnapDataError extends Error {
  constructor(
    readonly reason: InputReason,
    readonly detail?: unknown,
  ) {
    super(`kazamap-draw: the GeoJSON to snap to was not accepted (${reason})`);
    this.name = "SnapDataError";
  }
}

/**
 * GeoJSON to snap to, in the form the indexes take: every geometry (also those in a GeometryCollection) as a
 * feature of its own, numbered. Ids are not needed (nothing is edited). A feature without a geometry (null) has
 * nothing to snap to. Coordinates are kept as they are (not rounded to the draw's precision: that happens when
 * the snapped point is placed; only to 12 digits here). What is not GeoJSON is returned with the reason
 * (`detail.where` says which geometry)
 */
export function SnapCollection(input: GeoJsonInput): Result<DrawCollection, InputReason> {
  const features: DrawFeature[] = [];
  const add = (g: Geometry | null, where: Record<string, number>): Result<null, InputReason> => {
    if (g === null) return { ok: true, value: null };
    if (g?.type === "GeometryCollection") {
      if (!Array.isArray(g.geometries)) return { ok: false, reason: "not-geojson", detail: { where, why: "geometries is not an array" } };
      for (const [i, x] of g.geometries.entries()) {
        const r = add(x, { ...where, geometry: i });
        if (!r.ok) return r;
      }
      return { ok: true, value: null };
    }
    const r = ToCollection(g, { precision: MAX_PRECISION });
    if (!r.ok) return { ok: false, reason: r.reason, detail: { ...(r.detail as object), where } };
    features.push({ ...r.value.value.features[0]!, id: features.length });
    return { ok: true, value: null };
  };
  const type = (input as { type?: unknown } | null)?.type;
  let r: Result<null, InputReason> = { ok: true, value: null };
  if (type === "FeatureCollection") {
    const list = (input as FeatureCollection).features;
    if (!Array.isArray(list)) return { ok: false, reason: "not-geojson", detail: { why: "features is not an array" } };
    for (const [i, f] of list.entries()) {
      if ((f as { type?: unknown } | null)?.type !== "Feature") return { ok: false, reason: "not-geojson", detail: { where: { feature: i }, why: "not a Feature" } };
      r = add(f.geometry, { feature: i });
      if (!r.ok) return r;
    }
  } else if (type === "Feature") r = add((input as Feature).geometry, {});
  else r = add(input as Geometry, {});
  return r.ok ? { ok: true, value: { type: "FeatureCollection", features } } : r;
}

/** SnapCollection, throwing SnapDataError for what is not GeoJSON */
function SnapTargets(input: GeoJsonInput): DrawCollection {
  const r = SnapCollection(input);
  if (!r.ok) throw new SnapDataError(r.reason, r.detail);
  return r.value;
}

/** What GeoJsonSnap snaps to: GeoJSON, or a function that gives it (null: nothing for now) */
export type GeoJsonSnapData = GeoJsonInput | ((ctx: SnapContext) => GeoJsonInput | null | undefined);

/**
 * Snaps to the vertices and edges of GeoJSON of your own (boundaries, roads…), exactly (the coordinates as given).
 * Any geometry is taken, with or without ids. The data is indexed once, so many vertices are fine.
 *
 * Pass a function to change the data later (e.g. what an API returned for the area in view): it is called on every
 * snap, and the data is indexed again only when it returns another object. Return the same object while the data
 * stays the same (keep it in a variable or a ref and replace it when new data comes). The function gets the snap
 * context (`ctx.map` for the area in view)
 *
 * Throws SnapDataError for what is not GeoJSON: at once for data given as is, on the snap for data a function returns
 */
export function GeoJsonSnap(data: GeoJsonSnapData): SnapProvider {
  if (typeof data !== "function") {
    const index = Indexes(SnapTargets(data));
    return (ctx) => Nearest(index, ctx, "geojson");
  }
  const indexes = new WeakMap<object, SnapIndexes>();
  return (ctx) => {
    const current = data(ctx);
    if (current == null) return null;
    let index = indexes.get(current);
    if (!index) indexes.set(current, (index = Indexes(SnapTargets(current))));
    return Nearest(index, ctx, "geojson");
  };
}

/**
 * Snaps to the vertices and edges of the draw's `base` (the shapes shown under the editable ones and not edited),
 * exactly. In the default `snap`; add it to your own `snap` to keep it. The base is indexed once per `setBase`
 */
export function BaseSnap(): SnapProvider {
  const indexes = new WeakMap<DrawCollection, SnapIndexes>();
  return (ctx) => {
    const { base } = ctx;
    if (base.features.length === 0) return null;
    let index = indexes.get(base);
    if (!index) indexes.set(base, (index = Indexes(base)));
    return Nearest(index, ctx, "base");
  };
}

export type RenderedLayerSnapOptions = {
  /** The ids of the layers to snap to (your layers: lines, fills, circles…). Required */
  layers: readonly string[];
  /** Narrows the features further (as `queryRenderedFeatures`' filter) */
  filter?: FilterSpecification;
};

/** A rendered feature: MapLibre's GeoJSONFeature knows the tile it was cut from (not in the GeoJSON types) */
type TiledFeature = MapGeoJSONFeature & { _x?: number; _y?: number; _z?: number };

/** The lng/lat bounds of a tile [west, south, east, north] */
function TileBounds(z: number, x: number, y: number): [number, number, number, number] {
  const n = 2 ** z;
  const lat = (ty: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * ty) / n))) * 180) / Math.PI;
  return [(x / n) * 360 - 180, lat(y + 1), ((x + 1) / n) * 360 - 180, lat(y)];
}

/** Slack for the tile bounds (degrees): tile coordinates turned into lng/lat do not land exactly on them */
const TILE_EPSILON = 1e-9;

/**
 * Snaps to the vertices and edges of features rendered in layers of the map (also from vector tiles), found with
 * `queryRenderedFeatures` around the pointer. What it snaps to is the geometry in the tiles, so it is approximate:
 * tiles round coordinates to their grid (about 1e-6 degrees at z14) and simplify them at low zooms. Use GeoJsonSnap
 * when it has to be exact.
 *
 * A feature crossing tiles comes once per tile, cut at a little beyond the tile's edge. Those cuts are not in the
 * data: vertices outside a feature's tile and edges that do not reach into it are left out (the next tile has them)
 */
export function RenderedLayerSnap(options: RenderedLayerSnapOptions): SnapProvider {
  const layers = [...options.layers];
  const filter = options.filter;
  return (ctx) => {
    const { map, point, tolerance } = ctx;
    const rendered = map.queryRenderedFeatures(
      [
        [point.x - tolerance, point.y - tolerance],
        [point.x + tolerance, point.y + tolerance],
      ],
      { layers, ...(filter ? { filter } : {}) },
    ) as TiledFeature[];
    if (rendered.length === 0) return null;
    const features: DrawFeature[] = [];
    const tiles: ([number, number, number, number] | null)[] = [];
    const parts: Parts[] = [];
    for (const f of rendered) {
      const g = f.geometry;
      if (!g || g.type === "GeometryCollection") continue;
      features.push({ type: "Feature", id: features.length, properties: {}, geometry: g });
      tiles.push(f._z !== undefined && f._x !== undefined && f._y !== undefined ? TileBounds(f._z, f._x, f._y) : null);
      parts.push(ToParts(g));
    }
    const inside = (fi: number, p: Position) => {
      const b = tiles[fi]!;
      return p[0]! >= b[0] - TILE_EPSILON && p[0]! <= b[2] + TILE_EPSILON && p[1]! >= b[1] - TILE_EPSILON && p[1]! <= b[3] + TILE_EPSILON;
    };
    const reaches = (fi: number, a: Position, b: Position) => {
      const t = tiles[fi]!;
      return (
        Math.max(a[0]!, b[0]!) >= t[0] - TILE_EPSILON &&
        Math.min(a[0]!, b[0]!) <= t[2] + TILE_EPSILON &&
        Math.max(a[1]!, b[1]!) >= t[1] - TILE_EPSILON &&
        Math.min(a[1]!, b[1]!) <= t[3] + TILE_EPSILON
      );
    };
    const ring = (fi: number, part: number, r: number) => parts[fi]![part]![r]!;
    return Nearest(Indexes({ type: "FeatureCollection", features }), ctx, "rendered", {
      vertex: (fi, part, r, i) => !!tiles[fi] && !inside(fi, ring(fi, part, r)[i]!),
      segment: (fi, part, r, i, j) => !!tiles[fi] && !reaches(fi, ring(fi, part, r)[i]!, ring(fi, part, r)[j]!),
    });
  };
}
