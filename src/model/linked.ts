import type { Position } from "geojson";
import type { Result } from "../result.js";
import { MovingVertices, RingKey } from "./edit.js";
import { ToParts, VertexCount } from "./geometry.js";
import { ExternalPath } from "./path.js";
import type { DrawCollection, EditReason, Selection, SelectionItem } from "./types.js";

// Linked vertices: vertices that sit exactly on the same position as a vertex that moves.
// Worked out from the coordinates each time; no connection is remembered, and the value stays plain GeoJSON

/** A vertex of the value, in the inside form */
type Spot = { fi: number; part: number; ring: number; index: number };

/** From a position (both coordinates) to the vertices on it, built once per value */
const Indexes = new WeakMap<DrawCollection, Map<string, Spot[]>>();

const PositionKey = (p: Position): string => `${p[0]} ${p[1]}`;

function IndexOf(value: DrawCollection): Map<string, Spot[]> {
  let index = Indexes.get(value);
  if (index) return index;
  index = new Map();
  value.features.forEach((f, fi) =>
    ToParts(f.geometry).forEach((rings, part) =>
      rings.forEach((coords, ring) => {
        // A ring's closing position goes with its vertex 0
        const count = VertexCount(f.geometry.type, coords);
        for (let i = 0; i < count; i++) {
          const key = PositionKey(coords[i]!);
          const spots = index!.get(key);
          const spot = { fi, part, ring, index: i };
          if (spots) spots.push(spot);
          else index!.set(key, [spot]);
        }
      }),
    ),
  );
  Indexes.set(value, index);
  return index;
}

/**
 * The vertices that move with the selection when shared positions move together (`linked`): every vertex of the
 * value whose position equals (both coordinates, exactly) that of a selected vertex or of an end of a selected
 * segment, in any feature, part or ring, Points included, and that the selection does not move already. Features,
 * parts and rings selected as a whole link nothing (moving a whole shape takes it away from its neighbours).
 * Returned as vertex items, in the order of the value; add them to the selection for a move
 */
export function LinkedVertices(value: DrawCollection, selection: Selection): Result<SelectionItem[], EditReason> {
  const moving = MovingVertices(value, selection);
  if (!moving.ok) return moving;
  const points = selection.filter((s) => s.kind === "vertex" || s.kind === "segment");
  if (points.length === 0) return { ok: true, value: [] };
  const sources = MovingVertices(value, points);
  if (!sources.ok) return sources;
  const index = IndexOf(value);
  const Moves = (s: Spot): boolean => {
    const t = moving.value.get(RingKey(s.fi, s.part, s.ring));
    return !!t && (t.indices === "all" || t.indices.has(s.index));
  };
  const found = new Map<string, Spot>();
  for (const { fi, part, ring, indices } of sources.value.values()) {
    if (indices === "all") continue; // not made from vertices and segments
    const coords = ToParts(value.features[fi]!.geometry)[part]![ring]!;
    for (const i of indices) {
      for (const s of index.get(PositionKey(coords[i]!)) ?? []) {
        if (!Moves(s)) found.set(`${RingKey(s.fi, s.part, s.ring)}/${s.index}`, s);
      }
    }
  }
  return {
    ok: true,
    value: [...found.values()]
      .sort((a, b) => a.fi - b.fi || a.part - b.part || a.ring - b.ring || a.index - b.index)
      .map((s): SelectionItem => {
        const f = value.features[s.fi]!;
        return { kind: "vertex", featureId: f.id, path: ExternalPath(f.geometry.type, [s.part, s.ring, s.index]) };
      }),
  };
}
