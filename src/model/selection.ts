import type { Position } from "geojson";
import { booleanPointInPolygon } from "@turf/boolean-point-in-polygon";
import { IsAreal, ToParts, VertexCount } from "./geometry.js";
import { IndexFeatures, NormalizePath, ResolveItem } from "./path.js";
import type { DrawCollection, DrawFeature, FeatureId, Selection, SelectionItem } from "./types.js";

// Working with selections (pure; no map): comparing, toggling, counting, going one level up (double click),
// and the shapes of the markers that show what is selected

export function SameItem(a: SelectionItem, b: SelectionItem): boolean {
  return a.kind === b.kind && a.featureId === b.featureId && a.path.length === b.path.length && a.path.every((v, i) => v === b.path[i]);
}

export function HasItem(selection: Selection, item: SelectionItem): boolean {
  return selection.some((s) => SameItem(s, item));
}

/** Adds the item, or removes it when it is already selected (Shift + click) */
export function ToggleItem(selection: Selection, item: SelectionItem): Selection {
  return HasItem(selection, item) ? selection.filter((s) => !SameItem(s, item)) : [...selection, item];
}

/** A string that is the same exactly for the same item (number and string ids stay apart) */
function ItemKey(item: SelectionItem): string {
  return `${item.kind}|${typeof item.featureId}:${String(item.featureId)}|${item.path.join(",")}`;
}

/** Adds the items that are not selected yet (keeps the order; returns the same array when nothing is added). O(n) */
export function AddItems(selection: Selection, items: readonly SelectionItem[]): Selection {
  const seen = new Set(selection.map(ItemKey));
  const added: SelectionItem[] = [];
  for (const item of items) {
    const key = ItemKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    added.push(item);
  }
  return added.length === 0 ? selection : [...selection, ...added];
}

/**
 * Whether the selection takes in a vertex or segment of the feature: a vertex only by itself; a segment by itself or a
 * selected ring / part / whole feature that contains it. A vertex is not taken in by a segment, ring, part or feature
 * that contains it, so that a vertex of what is selected can be dragged on its own (e.g. the end of a line whose edge
 * was selected by clicking it). Pressing on something taken in drags the whole selection; otherwise only what was pressed
 */
export function Covers(f: DrawFeature, selection: Selection, item: SelectionItem): boolean {
  if (item.kind !== "vertex" && item.kind !== "segment") return HasItem(selection, item);
  const type = f.geometry.type;
  const n = NormalizePath(type, item.path);
  if (!n) return false;
  const [part, ring, index] = n;
  for (const s of selection) {
    if (s.featureId !== f.id) continue;
    if (item.kind === "segment") {
      if (s.kind === "feature") return true;
      if (s.kind === "part" && s.path[0] === part) return true;
      if (s.kind === "ring" && (type === "Polygon" ? s.path[0] === ring : s.path[0] === part && s.path[1] === ring)) return true;
    }
    if (s.kind !== item.kind) continue;
    const m = NormalizePath(type, s.path);
    if (m && m[0] === part && m[1] === ring && m[2] === index) return true;
  }
  return false;
}

/** Features with anything selected in them: their vertices are shown and can be grabbed */
export function ActiveFeatureIds(selection: Selection): Set<FeatureId> {
  return new Set(selection.map((s) => s.featureId));
}

/** Features selected as a whole (`kind: "feature"`) */
export function WholeFeatureIds(selection: Selection): Set<FeatureId> {
  return new Set(selection.filter((s) => s.kind === "feature").map((s) => s.featureId));
}

export type SelectionSummary = {
  /** Features with anything selected in them */
  features: number;
  /** Items per kind */
  feature: number;
  part: number;
  ring: number;
  vertex: number;
  segment: number;
};

/** Counts for showing what is selected ("2 shapes · 3 vertices") */
export function SummarizeSelection(selection: Selection): SelectionSummary {
  const out: SelectionSummary = { features: ActiveFeatureIds(selection).size, feature: 0, part: 0, ring: 0, vertex: 0, segment: 0 };
  for (const s of selection) out[s.kind]++;
  return out;
}

/**
 * One level up from a vertex or segment, for selecting by double click (Illustrator's "select the path"):
 * a ring of a Polygon / MultiPolygon, a part of a MultiLineString / MultiPoint, otherwise the whole feature.
 * `item` must be valid for the feature (a vertex or segment)
 */
export function ContainerOf(f: DrawFeature, item: SelectionItem): SelectionItem {
  const whole: SelectionItem = { kind: "feature", featureId: f.id, path: [] };
  if (item.kind !== "vertex" && item.kind !== "segment") return whole;
  const n = NormalizePath(f.geometry.type, item.path);
  if (!n) return whole;
  const [part, ring] = n;
  switch (f.geometry.type) {
    case "Polygon":
      return { kind: "ring", featureId: f.id, path: [ring] };
    case "MultiPolygon":
      return { kind: "ring", featureId: f.id, path: [part, ring] };
    case "MultiLineString":
    case "MultiPoint":
      return { kind: "part", featureId: f.id, path: [part] };
    default:
      return whole;
  }
}

/** The part of a MultiPolygon that contains the position (inside its outer ring and outside its holes), or null */
export function PartAt(f: DrawFeature, position: Position): SelectionItem | null {
  if (f.geometry.type !== "MultiPolygon") return null;
  const part = f.geometry.coordinates.findIndex((rings) => booleanPointInPolygon(position, { type: "Polygon", coordinates: rings }));
  return part < 0 ? null : { kind: "part", featureId: f.id, path: [part] };
}

export type SelectionMarkers = {
  /** Selected vertices (and the points of selected MultiPoint parts) */
  vertices: Position[];
  /** Selected segments, rings and line parts, as lines (rings closed) */
  lines: Position[][];
};

/**
 * The shapes that show the selected vertices, segments, rings and parts. Whole features are shown by the
 * selected layers instead, so they add nothing here. Items that do not exist in the value are skipped
 */
export function SelectionMarkers(value: DrawCollection, selection: Selection): SelectionMarkers {
  const out: SelectionMarkers = { vertices: [], lines: [] };
  if (selection.length === 0) return out;
  const index = IndexFeatures(value);
  for (const item of selection) {
    if (item.kind === "feature") continue;
    const r = ResolveItem(value, index, item);
    if (!r.ok) continue;
    const g = value.features[r.value.featureIndex]!.geometry;
    const parts = ToParts(g);
    const ring = parts[r.value.part]![r.value.ring]!;
    if (item.kind === "vertex") out.vertices.push(ring[r.value.index]!);
    else if (item.kind === "segment") {
      const i = r.value.index;
      const count = VertexCount(g.type, ring);
      out.lines.push([ring[i]!, ring[IsAreal(g.type) ? (i + 1) % count : i + 1]!]);
    } else if (item.kind === "ring") out.lines.push(ring);
    else if (g.type === "MultiPoint") out.vertices.push(parts[r.value.part]![0]![0]!);
    else out.lines.push(...parts[r.value.part]!);
  }
  return out;
}
