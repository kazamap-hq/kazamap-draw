import type { Feature, FeatureCollection } from "geojson";
import type { GeoJSONSourceDiff } from "maplibre-gl";
import type { DrawCollection, DrawFeature, FeatureId } from "../model/index.js";

// What goes into the shapes source. MapLibre drops string feature ids that are not numeric when it tiles GeoJSON
// (vt-pbf parses them with parseInt), so `["id"]` in filters and `updateData` could not find them. Each feature is
// therefore drawn under a numeric render id that is stable for its feature id. The user's `properties` are passed
// through, so data-driven styles work on them; nothing of ours is added to them.

export class RenderIds {
  private byFeature = new Map<FeatureId, number>();
  private byRender = new Map<number, FeatureId>();
  private next = 1;

  get(id: FeatureId): number {
    let r = this.byFeature.get(id);
    if (r === undefined) {
      r = this.next++;
      this.byFeature.set(id, r);
      this.byRender.set(r, id);
    }
    return r;
  }

  feature(renderId: number): FeatureId | undefined {
    return this.byRender.get(renderId);
  }

  /** Forgets the ids of features that are gone (so the maps do not grow without end) */
  retain(fc: DrawCollection): void {
    const keep = new Set(fc.features.map((f) => f.id));
    for (const [id, r] of this.byFeature) {
      if (!keep.has(id)) {
        this.byFeature.delete(id);
        this.byRender.delete(r);
      }
    }
  }
}

export function RenderFeature(f: DrawFeature, ids: RenderIds): Feature {
  return { type: "Feature", id: ids.get(f.id), properties: f.properties, geometry: f.geometry };
}

export function RenderCollection(fc: DrawCollection, ids: RenderIds): FeatureCollection {
  return { type: "FeatureCollection", features: fc.features.map((f) => RenderFeature(f, ids)) };
}

/**
 * The `updateData` diff from one value to the next. The edit operations copy only the features they change, so a
 * feature object that is the same in both is unchanged and is left out (`add` replaces a feature with the same id)
 */
export function RenderDiff(prev: DrawCollection, next: DrawCollection, ids: RenderIds): GeoJSONSourceDiff {
  const before = new Map(prev.features.map((f) => [f.id, f]));
  const add: Feature[] = [];
  for (const f of next.features) {
    if (before.get(f.id) !== f) add.push(RenderFeature(f, ids));
    before.delete(f.id);
  }
  const remove = [...before.keys()].map((id) => ids.get(id));
  return { remove, add };
}
