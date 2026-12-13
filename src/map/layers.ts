import type { FeatureCollection } from "geojson";
import type { GeoJSONSourceSpecification, Map as MapLibreMap, StyleSpecification, TransformStyleFunction } from "maplibre-gl";
import { BaseSourceId, DrawLayers, HandlesSourceId, LayerIds, ShapesSourceId, type DrawStyles, type SelectedRenderIds } from "./styles.js";

// Keeping our own layers (the draw guards its own layers). Two independent guards, both used:
// - EnsureLayers: called on every `styledata`; re-adds whatever went missing (e.g. after `setStyle(…, { diff: true })`)
// - PreserveDrawLayers: a `transformStyle` for the user's `setStyle`, so the layers are not removed in the first place

export const EMPTY_COLLECTION: FeatureCollection = { type: "FeatureCollection", features: [] };

const SourceIds = (prefix: string) => [BaseSourceId(prefix), ShapesSourceId(prefix), HandlesSourceId(prefix)];

function SourceSpec(): GeoJSONSourceSpecification {
  return { type: "geojson", data: EMPTY_COLLECTION };
}

/**
 * Adds the sources and layers that are missing. Returns which sources were (re)created, so the caller can put the
 * current shapes back into them. Existing layers are left as they are (their filters and paint are already current)
 */
export function EnsureLayers(map: MapLibreMap, prefix: string, styles: DrawStyles, selected: SelectedRenderIds): { base: boolean; shapes: boolean; handles: boolean } {
  const added = { base: false, shapes: false, handles: false };
  if (!map.getSource(BaseSourceId(prefix))) {
    map.addSource(BaseSourceId(prefix), SourceSpec());
    added.base = true;
  }
  if (!map.getSource(ShapesSourceId(prefix))) {
    map.addSource(ShapesSourceId(prefix), SourceSpec());
    added.shapes = true;
  }
  if (!map.getSource(HandlesSourceId(prefix))) {
    map.addSource(HandlesSourceId(prefix), SourceSpec());
    added.handles = true;
  }
  const layers = DrawLayers(prefix, styles, selected);
  // Missing layers go right under the next draw layer that still exists, so the drawing order stays the same
  for (let i = layers.length - 1; i >= 0; i--) {
    const layer = layers[i]!;
    if (map.getLayer(layer.id)) continue;
    const before = layers.slice(i + 1).find((l) => map.getLayer(l.id))?.id;
    map.addLayer(layer, before);
  }
  return added;
}

/** True when every source and layer of ours is in the style */
export function HasAllLayers(map: MapLibreMap, prefix: string): boolean {
  return SourceIds(prefix).every((id) => !!map.getSource(id)) && Object.values(LayerIds(prefix)).every((id) => !!map.getLayer(id));
}

export function RemoveLayers(map: MapLibreMap, prefix: string): void {
  for (const id of Object.values(LayerIds(prefix))) {
    if (map.getLayer(id)) map.removeLayer(id);
  }
  for (const id of SourceIds(prefix)) {
    if (map.getSource(id)) map.removeSource(id);
  }
}

/**
 * A `transformStyle` for `map.setStyle(style, { diff: true, transformStyle: PreserveDrawLayers("kzd") })`:
 * carries our sources and layers over from the previous style, so `setStyle` does not remove them.
 * They are put on top of the next style, in their previous order. Pass the same prefix as `idPrefix`.
 * `styledata` puts them back anyway (EnsureLayers); this avoids the moment they are gone.
 *
 * To combine with your own transform: `(prev, next) => PreserveDrawLayers("kzd")(prev, yourTransform(prev, next))`
 */
export function PreserveDrawLayers(prefix: string): TransformStyleFunction {
  const sourceIds = SourceIds(prefix);
  const layerIds = new Set<string>(Object.values(LayerIds(prefix)));
  return (previous: StyleSpecification | undefined, next: StyleSpecification): StyleSpecification => {
    if (!previous) return next;
    const sources = { ...next.sources };
    for (const id of sourceIds) {
      const spec = previous.sources[id];
      if (spec && !sources[id]) sources[id] = spec;
    }
    const present = new Set(next.layers.map((l) => l.id));
    const carried = previous.layers.filter((l) => layerIds.has(l.id) && !present.has(l.id));
    return { ...next, sources, layers: [...next.layers, ...carried] };
  };
}
