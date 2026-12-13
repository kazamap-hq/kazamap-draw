import type { Result } from "../result.js";
import { IsAreal, IsClosedRing, IsMulti, ToParts, VertexCount } from "./geometry.js";
import type { DrawCollection, EditableGeometry, EditableType, EditReason, FeatureId, NormalPath, Path, SelectionItem } from "./types.js";

// Paths: outside, the natural length for each type; inside, always [part, ring, index]

/** Length of a vertex path (per type) */
const VERTEX_PATH_LENGTH: Record<EditableType, number> = {
  Point: 0,
  MultiPoint: 1,
  LineString: 1,
  MultiLineString: 2,
  Polygon: 2,
  MultiPolygon: 3,
};

function IsIndex(n: unknown): n is number {
  return Number.isInteger(n) && (n as number) >= 0;
}

/** Turns a vertex path into [part, ring, index]. null for a length that does not fit the type or a negative number */
export function NormalizePath(type: EditableType, path: Path): NormalPath | null {
  if (path.length !== VERTEX_PATH_LENGTH[type] || !path.every(IsIndex)) return null;
  const [a = 0, b = 0, c = 0] = path;
  switch (type) {
    case "Point":
      return [0, 0, 0];
    case "MultiPoint":
      return [a, 0, 0];
    case "LineString":
      return [0, 0, a];
    case "MultiLineString":
    case "Polygon":
      return type === "Polygon" ? [0, a, b] : [a, 0, b];
    case "MultiPolygon":
      return [a, b, c];
  }
}

/** Turns [part, ring, index] back into the outside path for the type */
export function ExternalPath(type: EditableType, [part, ring, index]: NormalPath): number[] {
  switch (type) {
    case "Point":
      return [];
    case "MultiPoint":
      return [part];
    case "LineString":
      return [index];
    case "MultiLineString":
      return [part, index];
    case "Polygon":
      return [ring, index];
    case "MultiPolygon":
      return [part, ring, index];
  }
}

/**
 * One selection item in the inside form. feature, part and ring mean everything under them (index is not used).
 * part and ring set the levels they do not address to 0 (a Polygon's ring is a ring of part 0)
 */
export type ResolvedItem = {
  kind: SelectionItem["kind"];
  featureIndex: number;
  part: number;
  ring: number;
  index: number;
};

export type FeatureIndex = Map<FeatureId, number>;

export function IndexFeatures(fc: DrawCollection): FeatureIndex {
  return new Map(fc.features.map((f, i) => [f.id, i]));
}

type Fail = { ok: false; reason: EditReason; detail?: unknown };

function Invalid(item: SelectionItem, why: string): Fail {
  return { ok: false, reason: "invalid-path", detail: { featureId: item.featureId, kind: item.kind, path: item.path, why } };
}

/** Checks one selection item against the current shape and turns it into the inside form */
export function ResolveItem(fc: DrawCollection, index: FeatureIndex, item: SelectionItem): Result<ResolvedItem, EditReason> {
  const featureIndex = index.get(item.featureId);
  if (featureIndex === undefined) return { ok: false, reason: "unknown-feature", detail: { featureId: item.featureId } };
  const g: EditableGeometry = fc.features[featureIndex]!.geometry;
  const parts = ToParts(g);
  const r = { kind: item.kind, featureIndex, part: 0, ring: 0, index: 0 };
  const path = item.path;
  if (!path.every(IsIndex)) return Invalid(item, "not a non-negative integer");

  switch (item.kind) {
    case "feature":
      return path.length === 0 ? { ok: true, value: r } : Invalid(item, "feature path must be []");
    case "part":
      if (!IsMulti(g.type)) return Invalid(item, `${g.type} has no parts`);
      if (path.length !== 1) return Invalid(item, "part path must be [part]");
      r.part = path[0]!;
      return r.part < parts.length ? { ok: true, value: r } : Invalid(item, "part out of range");
    case "ring": {
      if (!IsAreal(g.type)) return Invalid(item, `${g.type} has no rings`);
      const want = g.type === "Polygon" ? 1 : 2;
      if (path.length !== want) return Invalid(item, g.type === "Polygon" ? "ring path must be [ring]" : "ring path must be [part, ring]");
      if (g.type === "MultiPolygon") r.part = path[0]!;
      r.ring = path[want - 1]!;
      if (r.part >= parts.length) return Invalid(item, "part out of range");
      return r.ring < parts[r.part]!.length ? { ok: true, value: r } : Invalid(item, "ring out of range");
    }
    case "vertex":
    case "segment": {
      if (item.kind === "segment" && (g.type === "Point" || g.type === "MultiPoint")) return Invalid(item, `${g.type} has no segments`);
      const n = NormalizePath(g.type, path);
      if (!n) return Invalid(item, `path length must be ${VERTEX_PATH_LENGTH[g.type]} for ${g.type}`);
      [r.part, r.ring, r.index] = n;
      const ring = parts[r.part]?.[r.ring];
      if (!ring) return Invalid(item, "part or ring out of range");
      const count = VertexCount(g.type, ring);
      // A segment needs its start and the next point. A ring has as many segments as vertices, since the last vertex has one back to 0
      const max = item.kind === "segment" && !IsAreal(g.type) ? count - 1 : count;
      if (r.index >= max) return Invalid(item, "index out of range");
      return { ok: true, value: r };
    }
  }
}

/** Checks that a ring is closed (polygon types only; a ring that is not closed is not edited) */
export function CheckClosed(fc: DrawCollection, featureIndex: number, part: number, ring: number): Result<true, EditReason> {
  const f = fc.features[featureIndex]!;
  if (!IsAreal(f.geometry.type)) return { ok: true, value: true };
  const r = ToParts(f.geometry)[part]![ring]!;
  if (IsClosedRing(r)) return { ok: true, value: true };
  return { ok: false, reason: "ring-not-closed", detail: { featureId: f.id, part, ring } };
}
