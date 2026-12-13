// @kazamap/draw: the core (headless) for editing GeoJSON shapes on MapLibre.
// It does not depend on React or a DOM UI. The model is pure operations that do not use the map
// The MapLibre layer (CreateDraw, PreserveDrawLayers) is in map/

export type { Result } from "./result.js";
export * from "./model/index.js";
export * from "./map/index.js";
