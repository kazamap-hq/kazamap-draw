import Flatbush from "flatbush";
import type { Position } from "geojson";
import type { Map as MapLibreMap, PointLike } from "maplibre-gl";
import { IsAreal, ToParts, VertexCount } from "../model/geometry.js";
import { ExternalPath } from "../model/path.js";
import type { DrawCollection, DrawFeature, EditableType, FeatureId, Path } from "../model/types.js";

// Hit testing in screen space: flatbush indexes in lng/lat, searched with the bounding box of the query
// rectangle's four corners unprojected (works with pitch and on globe), then only the candidates are projected to
// measure in css px. Projecting every vertex instead costs ~5ms at 50,000 vertices on every hover.
// No object per vertex or segment: the address of each item is packed into typed arrays.
// World copies (world.ts): the box is in the longitudes of the screen, which can be 360° × n away from the indexed
// ones (on a copy, past the antimeridian, after a pan wrapped the center). The index is searched at every copy the box
// reaches, an item is measured where that copy is on screen, and positions are given back in the indexed longitudes.

type ScreenPoint = { x: number; y: number };
export type ScreenRect = { minX: number; minY: number; maxX: number; maxY: number };
/** Leaves out a vertex, by its address [feature, part, ring, index] */
export type SkipVertex = (feature: number, part: number, ring: number, index: number) => boolean;
/** Leaves out a segment, by the addresses of its ends (`i` and `j` in the same ring) */
export type SkipSegment = (feature: number, part: number, ring: number, i: number, j: number) => boolean;

export type VertexHit = { kind: "vertex"; featureId: FeatureId; path: Path; position: Position; distance: number };
/** `position` is the point on the edge nearest to the pointer (where a vertex inserted there goes) */
export type SegmentHit = { kind: "segment"; featureId: FeatureId; path: Path; position: Position; distance: number };
/** The middle of an edge of an active shape: pressing it inserts a vertex there. `path` is the edge's first vertex */
export type MidpointHit = { kind: "midpoint"; featureId: FeatureId; path: Path; position: Position; distance: number };

/** The lng/lat bounding box of a screen rectangle */
function LngLatBox(map: MapLibreMap, r: ScreenRect): [number, number, number, number] {
  const corners: PointLike[] = [
    [r.minX, r.minY],
    [r.maxX, r.minY],
    [r.maxX, r.maxY],
    [r.minX, r.maxY],
  ];
  const ll = corners.map((c) => map.unproject(c));
  const lngs = ll.map((l) => l.lng);
  const lats = ll.map((l) => l.lat);
  return [Math.min(...lngs), Math.min(...lats), Math.max(...lngs), Math.max(...lats)];
}

function Pack(features: readonly DrawFeature[], n: number): Addresses {
  const a = new Addresses(n);
  for (const f of features) {
    a.featureIds.push(f.id);
    a.types.push(f.geometry.type);
  }
  return a;
}

/** Copies of the world searched at most (a box wider than that is the whole world several times over) */
const MAX_COPIES = 4;

/**
 * The items of the index in a lng/lat box, at every world copy the box reaches: `shift` (a multiple of 360) brings an
 * indexed longitude to the box's
 */
function* SearchCopies(index: Flatbush, box: [number, number, number, number]): Generator<{ k: number; shift: number }> {
  const [w, s, e, n] = box;
  const from = Math.ceil((w - index.maxX) / 360);
  const to = Math.min(Math.floor((e - index.minX) / 360), from + MAX_COPIES - 1);
  for (let m = from; m <= to; m++) {
    const shift = 360 * m;
    for (const k of index.search(w - shift, s, e - shift, n)) yield { k, shift };
  }
}

const Around = (p: ScreenPoint, t: number): ScreenRect => ({ minX: p.x - t, minY: p.y - t, maxX: p.x + t, maxY: p.y + t });

/** The point of the segment ab nearest to p, and its distance, in the same units */
function NearestOnSegment(p: ScreenPoint, a: ScreenPoint, b: ScreenPoint): { x: number; y: number; distance: number } {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  const x = a.x + t * dx;
  const y = a.y + t * dy;
  return { x, y, distance: Math.hypot(p.x - x, p.y - y) };
}

/** Segments of a ring (line): a ring has as many as vertices (the last goes back to 0 through the closing point), a line one fewer */
function SegmentCount(type: EditableType, coords: Position[]): number {
  return type === "Point" || type === "MultiPoint" ? 0 : IsAreal(type) ? VertexCount(type, coords) : Math.max(coords.length - 1, 0);
}

/** Calls fn for every segment of the features: its ring and the index of its first vertex */
function EachSegment(features: readonly DrawFeature[], fn: (fi: number, part: number, ring: number, i: number, coords: Position[]) => void): void {
  EachRing(features, (fi, type, p, r, coords) => {
    const count = SegmentCount(type, coords);
    for (let i = 0; i < count; i++) fn(fi, p, r, i, coords);
  });
}

function CountSegments(features: readonly DrawFeature[]): number {
  let n = 0;
  EachRing(features, (_fi, type, _p, _r, coords) => (n += SegmentCount(type, coords)));
  return n;
}

/**
 * The Web Mercator y (0 at the top, 1 at the bottom) of a latitude: what MapLibre's MercatorCoordinate.fromLngLat
 * computes, written here so the core loads without the maplibre-gl runtime (it only uses its types)
 */
function MercatorY(lat: number): number {
  const sin = Math.sin((Math.max(-85.051129, Math.min(85.051129, lat)) * Math.PI) / 180);
  return 0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI);
}

/** The length of a segment in Web Mercator world units (the world is 1 wide): × the world size in px = its length on screen */
function MercatorLength(a: Position, b: Position): number {
  return Math.hypot((b[0]! - a[0]!) / 360, MercatorY(b[1]!) - MercatorY(a[1]!));
}

/** The world size in css px at a zoom (MapLibre's tiles are 512 px) */
export function WorldSize(zoom: number): number {
  return 512 * 2 ** zoom;
}

/** Packed addresses [feature, part, ring, index] of the indexed items */
class Addresses {
  readonly featureIds: FeatureId[] = [];
  readonly types: EditableType[] = [];
  readonly feature: Uint32Array;
  readonly part: Uint32Array;
  readonly ring: Uint32Array;
  readonly index: Uint32Array;
  constructor(n: number) {
    this.feature = new Uint32Array(n);
    this.part = new Uint32Array(n);
    this.ring = new Uint32Array(n);
    this.index = new Uint32Array(n);
  }
  set(k: number, fi: number, part: number, ring: number, index: number): void {
    this.feature[k] = fi;
    this.part[k] = part;
    this.ring[k] = ring;
    this.index[k] = index;
  }
  featureId(k: number): FeatureId {
    return this.featureIds[this.feature[k]!]!;
  }
  path(k: number): Path {
    return ExternalPath(this.types[this.feature[k]!]!, [this.part[k]!, this.ring[k]!, this.index[k]!]);
  }
}

/** Calls fn for every ring (line, point) of the features */
function EachRing(features: readonly DrawFeature[], fn: (fi: number, type: EditableType, part: number, ring: number, coords: Position[]) => void): void {
  features.forEach((f, fi) => ToParts(f.geometry).forEach((rings, p) => rings.forEach((coords, r) => fn(fi, f.geometry.type, p, r, coords))));
}

export class VertexIndex {
  private index: Flatbush | null = null;
  private addresses = new Addresses(0);
  private positions: Position[] = [];

  /** Indexes the vertices of the given features (all of them when `featureIds` is omitted) */
  constructor(fc: DrawCollection, featureIds?: ReadonlySet<FeatureId>) {
    const features = featureIds ? fc.features.filter((f) => featureIds.has(f.id)) : fc.features;
    let n = 0;
    EachRing(features, (_fi, type, _p, _r, coords) => (n += VertexCount(type, coords)));
    if (n === 0) return;
    const a = Pack(features, n);
    const index = new Flatbush(n);
    let k = 0;
    EachRing(features, (fi, type, p, r, coords) => {
      const count = VertexCount(type, coords);
      for (let i = 0; i < count; i++) {
        const pos = coords[i]!;
        index.add(pos[0]!, pos[1]!);
        a.set(k++, fi, p, r, i);
        this.positions.push(pos);
      }
    });
    index.finish();
    this.index = index;
    this.addresses = a;
  }

  /**
   * The nearest vertex within `tolerance` css px of `point`, or null. `skip` leaves out vertices by their address
   * (the feature's place among the indexed features: in the value, when all of them are indexed)
   */
  nearest(map: MapLibreMap, point: ScreenPoint, tolerance: number, skip?: SkipVertex): VertexHit | null {
    if (!this.index) return null;
    const a = this.addresses;
    let best = -1;
    let bestDistance = Infinity;
    for (const { k, shift } of SearchCopies(this.index, LngLatBox(map, Around(point, tolerance)))) {
      if (skip?.(a.feature[k]!, a.part[k]!, a.ring[k]!, a.index[k]!)) continue;
      const pos = this.positions[k]!;
      const p = map.project([pos[0]! + shift, pos[1]!]);
      const d = Math.hypot(p.x - point.x, p.y - point.y);
      if (d <= tolerance && d < bestDistance) [best, bestDistance] = [k, d];
    }
    if (best < 0) return null;
    return { kind: "vertex", featureId: this.addresses.featureId(best), path: this.addresses.path(best), position: this.positions[best]!, distance: bestDistance };
  }

  /** The vertices whose screen positions are inside the rectangle */
  within(map: MapLibreMap, rect: ScreenRect): { featureId: FeatureId; path: Path }[] {
    if (!this.index) return [];
    const out: { featureId: FeatureId; path: Path }[] = [];
    // A vertex on two copies inside the rectangle (zoomed far out) is taken once
    const taken = new Set<number>();
    for (const { k, shift } of SearchCopies(this.index, LngLatBox(map, rect))) {
      if (taken.has(k)) continue;
      const pos = this.positions[k]!;
      const p = map.project([pos[0]! + shift, pos[1]!]);
      if (p.x >= rect.minX && p.x <= rect.maxX && p.y >= rect.minY && p.y <= rect.maxY) {
        taken.add(k);
        out.push({ featureId: this.addresses.featureId(k), path: this.addresses.path(k) });
      }
    }
    return out;
  }
}

export class SegmentIndex {
  private index: Flatbush | null = null;
  private addresses = new Addresses(0);
  /** Per segment: its ring's coordinates (the segment is coords[i] → coords[i + 1]) */
  private rings: Position[][] = [];

  /** Indexes the segments of the given features (all of them when `featureIds` is omitted; points have none) */
  constructor(fc: DrawCollection, featureIds?: ReadonlySet<FeatureId>) {
    const features = featureIds ? fc.features.filter((f) => featureIds.has(f.id)) : fc.features;
    const n = CountSegments(features);
    if (n === 0) return;
    const a = Pack(features, n);
    const index = new Flatbush(n);
    let k = 0;
    EachSegment(features, (fi, p, r, i, coords) => {
      const s = coords[i]!;
      const e = coords[i + 1]!;
      index.add(Math.min(s[0]!, e[0]!), Math.min(s[1]!, e[1]!), Math.max(s[0]!, e[0]!), Math.max(s[1]!, e[1]!));
      a.set(k++, fi, p, r, i);
      this.rings.push(coords);
    });
    index.finish();
    this.index = index;
    this.addresses = a;
  }

  /** The nearest segment within `tolerance` css px of `point`, or null. `path` is the segment's first vertex */
  nearest(map: MapLibreMap, point: ScreenPoint, tolerance: number): SegmentHit | null {
    const near = this.nearestWithEnds(map, point, tolerance);
    if (!near) return null;
    const { ends: _ends, ...hit } = near;
    return hit;
  }

  /**
   * `nearest`, with the segment's two positions, leaving out the segments `skip` names (by the address of both ends;
   * see VertexIndex.nearest)
   */
  nearestWithEnds(map: MapLibreMap, point: ScreenPoint, tolerance: number, skip?: SkipSegment): (SegmentHit & { ends: [Position, Position] }) | null {
    if (!this.index) return null;
    const a = this.addresses;
    let best = -1;
    let bestShift = 0;
    let bestAt = { x: 0, y: 0, distance: Infinity };
    for (const { k, shift } of SearchCopies(this.index, LngLatBox(map, Around(point, tolerance)))) {
      const coords = this.rings[k]!;
      const i = a.index[k]!;
      if (skip) {
        const type = a.types[a.feature[k]!]!;
        const j = IsAreal(type) && i + 1 === VertexCount(type, coords) ? 0 : i + 1;
        if (skip(a.feature[k]!, a.part[k]!, a.ring[k]!, i, j)) continue;
      }
      const s = coords[i]!;
      const e = coords[i + 1]!;
      const at = NearestOnSegment(point, map.project([s[0]! + shift, s[1]!]), map.project([e[0]! + shift, e[1]!]));
      if (at.distance <= tolerance && at.distance < bestAt.distance) [best, bestAt, bestShift] = [k, at, shift];
    }
    if (best < 0) return null;
    // Back from the copy on screen to the indexed longitudes
    const on = map.unproject([bestAt.x, bestAt.y]);
    const ll = { lng: on.lng - bestShift, lat: on.lat };
    const coords = this.rings[best]!;
    const i = a.index[best]!;
    return { kind: "segment", featureId: a.featureId(best), path: a.path(best), position: [ll.lng, ll.lat], distance: bestAt.distance, ends: [coords[i]!, coords[i + 1]!] };
  }
}

/**
 * The midpoints of the segments of the given features (the middle in lng/lat). A midpoint is shown only while its
 * segment is long enough on screen (see `visible`), so crowded vertices do not get midpoints in between that cannot
 * be told apart from them. The length on screen is estimated from the Web Mercator
 * length and the zoom (no projecting per segment), so it is approximate under pitch and on globe
 */
export class MidpointIndex {
  private index: Flatbush | null = null;
  private addresses = new Addresses(0);
  private positions: Position[] = [];
  /** Per midpoint: its segment's Web Mercator length */
  private lengths: Float64Array = new Float64Array(0);
  /** Midpoint numbers by segment length, longest first: the visible ones are always a prefix */
  private order: Uint32Array = new Uint32Array(0);
  private shown: { count: number; positions: Position[] } = { count: 0, positions: [] };

  constructor(fc: DrawCollection, featureIds: ReadonlySet<FeatureId>) {
    const features = fc.features.filter((f) => featureIds.has(f.id));
    const n = CountSegments(features);
    if (n === 0) return;
    const a = Pack(features, n);
    const index = new Flatbush(n);
    const lengths = new Float64Array(n);
    let k = 0;
    EachSegment(features, (fi, p, r, i, coords) => {
      const s = coords[i]!;
      const e = coords[i + 1]!;
      const m = [(s[0]! + e[0]!) / 2, (s[1]! + e[1]!) / 2];
      index.add(m[0]!, m[1]!);
      lengths[k] = MercatorLength(s, e);
      a.set(k++, fi, p, r, i);
      this.positions.push(m);
    });
    index.finish();
    this.index = index;
    this.addresses = a;
    this.lengths = lengths;
    this.order = Uint32Array.from({ length: n }, (_, j) => j).sort((x, y) => lengths[y]! - lengths[x]!);
  }

  /** The nearest midpoint within `tolerance` css px of `point` whose segment is at least `minLength` (Mercator) long */
  nearest(map: MapLibreMap, point: ScreenPoint, tolerance: number, minLength: number): MidpointHit | null {
    if (!this.index) return null;
    let best = -1;
    let bestDistance = Infinity;
    for (const { k, shift } of SearchCopies(this.index, LngLatBox(map, Around(point, tolerance)))) {
      if (this.lengths[k]! < minLength) continue;
      const pos = this.positions[k]!;
      const p = map.project([pos[0]! + shift, pos[1]!]);
      const d = Math.hypot(p.x - point.x, p.y - point.y);
      if (d <= tolerance && d < bestDistance) [best, bestDistance] = [k, d];
    }
    if (best < 0) return null;
    return { kind: "midpoint", featureId: this.addresses.featureId(best), path: this.addresses.path(best), position: this.positions[best]!, distance: bestDistance };
  }

  /** The midpoints of the segments at least `minLength` long. The same array while that set does not change */
  visible(minLength: number): Position[] {
    // binary search for the first one shorter than minLength
    let lo = 0;
    let hi = this.order.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.lengths[this.order[mid]!]! >= minLength) lo = mid + 1;
      else hi = mid;
    }
    if (lo !== this.shown.count) this.shown = { count: lo, positions: Array.from(this.order.subarray(0, lo), (k) => this.positions[k]!) };
    return this.shown.positions;
  }
}
