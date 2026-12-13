import type { CircleLayerSpecification, ExpressionSpecification, FillLayerSpecification, FilterSpecification, LayerSpecification, LineLayerSpecification } from "maplibre-gl";

// The draw layers and their paint. Three sources:
// - `{prefix}-base`: the `base` shapes (not edited, not selectable), drawn under everything else, as they were given
// - `{prefix}-shapes`: the shapes themselves. Vertices are drawn by a circle layer on this same source
//   (no feature per vertex), filtered to the active features (anything selected in them)
// - `{prefix}-handles`: markers that are not part of the shapes, told apart by their `kind` property:
//   `vertex` (selected vertices), `segment` (selected segments, rings and line parts), `hover` (the edge under the
//   pointer), `midpoint` (the middles of the edges of the active features, to insert a vertex), `active` (the vertex
//   or midpoint under the pointer, or the vertex being dragged), `box` (the selection rectangle), `sketch` /
//   `sketchVertex` (the shape being drawn, and its points), `linkedVertex` (where vertices on the same position move
//   with one that moves, see `linked`), and `snapVertex` / `snapEdge` / `snapLine` (where the
//   pointer snaps to: a vertex, or a point on an edge with the edge; `snapJoin` in place of the point where releasing
//   there would join, see `joinOnSnap`), and `intersectionLine` / `intersectionPoint`
//   (drawn by `intersectionCasing` + `intersectionLine` and `intersectionPoint`)
//   (where what moves, or the shape being drawn, crosses its own shape: the segments and the points), `blade` /
//   `bladeVertex` (the blades drawn in `split` mode), and `pickKeep` / `pickKeepLine` / `pickDrop` / `pickDropLine`
//   (the pieces of a split to pick from, polygons and lines, kept or not)
// While pieces are picked, the shapes being split are hidden from the shape layers (`hidden` render ids)

export type FillPaint = NonNullable<FillLayerSpecification["paint"]>;
export type LinePaint = NonNullable<LineLayerSpecification["paint"]>;
export type CirclePaint = NonNullable<CircleLayerSpecification["paint"]>;

/**
 * Paint for each draw layer. Each entry is merged over the default per property, so a partial override works.
 * Values are passed to MapLibre as they are, so data-driven expressions (e.g. `["get", "color"]` on the
 * feature's own properties) work too. Selected layers are drawn on top of the plain ones for the selected features
 */
export type DrawStyles = {
  /** The `base` shapes (not edited), under the editable ones */
  baseFill: FillPaint;
  baseLine: LinePaint;
  basePoint: CirclePaint;
  fill: FillPaint;
  line: LinePaint;
  point: CirclePaint;
  /** Features selected as a whole */
  selectedFill: FillPaint;
  selectedLine: LinePaint;
  selectedPoint: CirclePaint;
  /** Selected segments, rings and line parts */
  selectedSegment: LinePaint;
  /** The edge under the pointer (what a click would select) */
  hoverSegment: LinePaint;
  /** The middles of the edges of the active features: pressing one inserts a vertex there */
  midpoint: CirclePaint;
  /** Vertices of the active features (anything selected in them) */
  vertex: CirclePaint;
  /** Selected vertices */
  selectedVertex: CirclePaint;
  /** The vertex or midpoint under the pointer, or the vertex being dragged */
  activeVertex: CirclePaint;
  /**
   * Around a vertex that moves others on the same position with it (`linked`): of the selection, under the pointer,
   * or being moved. Drawn under the vertices, so it shows as a ring around them
   */
  linkedVertex: CirclePaint;
  /** The selection rectangle (Shift + drag) */
  boxFill: FillPaint;
  boxLine: LinePaint;
  /** The shape being drawn (line, polygon, rectangle), up to the pointer */
  sketchFill: FillPaint;
  sketchLine: LinePaint;
  /** The points placed in the shape being drawn */
  sketchVertex: CirclePaint;
  /** The edge the pointer snaps to */
  snapLine: LinePaint;
  /** Where the pointer snaps to on an edge */
  snapEdge: CirclePaint;
  /** The vertex the pointer snaps to */
  snapVertex: CirclePaint;
  /** Where the pointer snaps to when releasing there would join (`joinOnSnap`, or Shift held), in place of `snapVertex` / `snapEdge` */
  snapJoin: CirclePaint;
  /** Segments that cross their own shape while something moves or is drawn (see `selfIntersection`) */
  intersectionLine: LinePaint;
  /** Under `intersectionLine`: shows in its gaps and around it (default white) */
  intersectionCasing: LinePaint;
  /** Where they cross */
  intersectionPoint: CirclePaint;
  /** The blades drawn in `split` mode, before they cut */
  blade: LinePaint;
  bladeVertex: CirclePaint;
  /** The pieces of a split that are kept (`splitAs: "pick"`): polygons filled, polygons' outlines and lines */
  pickKeepFill: FillPaint;
  pickKeepLine: LinePaint;
  /** The pieces that are not kept: outlines and lines */
  pickDropLine: LinePaint;
};

export type DrawStylesInput = { [K in keyof DrawStyles]?: Partial<DrawStyles[K]> };

const BLUE = "#2563eb";
const ORANGE = "#ea580c";
const PINK = "#db2777";
const RED = "#dc2626";
const GRAY = "#64748b";
const GREEN = "#16a34a";
const PURPLE = "#7c3aed";

export const DEFAULT_STYLES: DrawStyles = {
  // Quiet, so the editable shapes stand out over them
  baseFill: { "fill-color": GRAY, "fill-opacity": 0.08 },
  baseLine: { "line-color": GRAY, "line-width": 1.5, "line-opacity": 0.8 },
  basePoint: { "circle-color": GRAY, "circle-radius": 3.5, "circle-opacity": 0.8 },
  fill: { "fill-color": BLUE, "fill-opacity": 0.15 },
  line: { "line-color": BLUE, "line-width": 2 },
  point: { "circle-color": BLUE, "circle-radius": 5, "circle-stroke-color": "#ffffff", "circle-stroke-width": 1.5 },
  selectedFill: { "fill-color": ORANGE, "fill-opacity": 0.15 },
  selectedLine: { "line-color": ORANGE, "line-width": 2.5 },
  selectedPoint: { "circle-color": ORANGE, "circle-radius": 6, "circle-stroke-color": "#ffffff", "circle-stroke-width": 2 },
  selectedSegment: { "line-color": ORANGE, "line-width": 4 },
  hoverSegment: { "line-color": ORANGE, "line-width": 2, "line-opacity": 0.6 },
  midpoint: { "circle-color": ORANGE, "circle-radius": 3, "circle-opacity": 0.5, "circle-stroke-color": "#ffffff", "circle-stroke-width": 1 },
  vertex: { "circle-color": "#ffffff", "circle-radius": 4, "circle-stroke-color": ORANGE, "circle-stroke-width": 1.5 },
  selectedVertex: { "circle-color": ORANGE, "circle-radius": 4.5, "circle-stroke-color": "#ffffff", "circle-stroke-width": 1.5 },
  activeVertex: { "circle-color": ORANGE, "circle-radius": 6, "circle-stroke-color": "#ffffff", "circle-stroke-width": 2 },
  // A hollow ring around the vertex, larger than the active one: "more than one vertex is here"
  linkedVertex: { "circle-color": ORANGE, "circle-opacity": 0, "circle-radius": 9, "circle-stroke-color": ORANGE, "circle-stroke-width": 2, "circle-stroke-opacity": 0.8 },
  boxFill: { "fill-color": ORANGE, "fill-opacity": 0.08 },
  boxLine: { "line-color": ORANGE, "line-width": 1, "line-dasharray": [3, 2] },
  sketchFill: { "fill-color": ORANGE, "fill-opacity": 0.1 },
  sketchLine: { "line-color": ORANGE, "line-width": 2, "line-dasharray": [2, 1] },
  sketchVertex: { "circle-color": "#ffffff", "circle-radius": 4, "circle-stroke-color": ORANGE, "circle-stroke-width": 1.5 },
  // A ring around a vertex, a small dot on an edge: told apart at a glance
  snapLine: { "line-color": PINK, "line-width": 3, "line-opacity": 0.6 },
  snapEdge: { "circle-color": PINK, "circle-radius": 3.5, "circle-stroke-color": "#ffffff", "circle-stroke-width": 1.5 },
  snapVertex: { "circle-color": PINK, "circle-opacity": 0, "circle-radius": 8, "circle-stroke-color": PINK, "circle-stroke-width": 2.5 },
  // Green for "joins here": a filled ring, bigger than the snap marker, so it reads as a change of what happens
  snapJoin: { "circle-color": GREEN, "circle-opacity": 0.3, "circle-radius": 9, "circle-stroke-color": GREEN, "circle-stroke-width": 3 },
  // Red for "not allowed", told apart from the orange selection by its shape too: a dashed line on a white casing, and
  // a hollow ring at each crossing
  intersectionCasing: { "line-color": "#ffffff", "line-width": 6 },
  intersectionLine: { "line-color": RED, "line-width": 3, "line-dasharray": [2, 1.5] },
  intersectionPoint: { "circle-color": "#ffffff", "circle-radius": 6, "circle-stroke-color": RED, "circle-stroke-width": 3 },
  // Purple for the blades: not a shape (blue), not the selection (orange); dashed, as a line drawn but not yet in the value
  blade: { "line-color": PURPLE, "line-width": 2.5, "line-dasharray": [3, 1.5] },
  bladeVertex: { "circle-color": "#ffffff", "circle-radius": 4, "circle-stroke-color": PURPLE, "circle-stroke-width": 2 },
  // What stays stands out like the selection; what goes is a thin dashed outline
  pickKeepFill: { "fill-color": ORANGE, "fill-opacity": 0.3 },
  pickKeepLine: { "line-color": ORANGE, "line-width": 3 },
  pickDropLine: { "line-color": GRAY, "line-width": 1.5, "line-dasharray": [2, 2] },
};

export function MergeStyles(input: DrawStylesInput = {}): DrawStyles {
  const out = { ...DEFAULT_STYLES };
  for (const key of Object.keys(DEFAULT_STYLES) as (keyof DrawStyles)[]) {
    out[key] = { ...DEFAULT_STYLES[key], ...input[key] } as never;
  }
  return out;
}

export const BaseSourceId = (prefix: string) => `${prefix}-base`;
export const ShapesSourceId = (prefix: string) => `${prefix}-shapes`;
export const HandlesSourceId = (prefix: string) => `${prefix}-handles`;

/** Layer ids by role, in drawing order (bottom first) */
export function LayerIds(prefix: string) {
  return {
    baseFill: `${prefix}-base-fill`,
    baseLine: `${prefix}-base-line`,
    basePoint: `${prefix}-base-point`,
    fill: `${prefix}-fill`,
    selectedFill: `${prefix}-fill-selected`,
    line: `${prefix}-line`,
    selectedLine: `${prefix}-line-selected`,
    point: `${prefix}-point`,
    selectedPoint: `${prefix}-point-selected`,
    selectedSegment: `${prefix}-segment-selected`,
    hoverSegment: `${prefix}-segment-hover`,
    midpoint: `${prefix}-midpoint`,
    linkedVertex: `${prefix}-vertex-linked`,
    vertex: `${prefix}-vertex`,
    selectedVertex: `${prefix}-vertex-selected`,
    sketchFill: `${prefix}-sketch-fill`,
    sketchLine: `${prefix}-sketch-line`,
    sketchVertex: `${prefix}-sketch-vertex`,
    activeVertex: `${prefix}-vertex-active`,
    snapLine: `${prefix}-snap-line`,
    snapEdge: `${prefix}-snap-edge`,
    snapVertex: `${prefix}-snap-vertex`,
    snapJoin: `${prefix}-snap-join`,
    intersectionCasing: `${prefix}-intersection-casing`,
    intersectionLine: `${prefix}-intersection-line`,
    intersectionPoint: `${prefix}-intersection-point`,
    pickKeepFill: `${prefix}-pick-keep-fill`,
    pickKeepLine: `${prefix}-pick-keep-line`,
    pickDropLine: `${prefix}-pick-drop-line`,
    blade: `${prefix}-blade`,
    bladeVertex: `${prefix}-blade-vertex`,
    boxFill: `${prefix}-box-fill`,
    boxLine: `${prefix}-box-line`,
  } satisfies Record<keyof DrawStyles, string>;
}

const AREAL: ExpressionSpecification = ["in", ["geometry-type"], ["literal", ["Polygon", "MultiPolygon"]]];
const PUNTAL: ExpressionSpecification = ["in", ["geometry-type"], ["literal", ["Point", "MultiPoint"]]];
// Lines and polygon outlines. Points are excluded explicitly: a line layer without this filter joins the points of a
// MultiPoint
const LINEAL: ExpressionSpecification = ["!", PUNTAL];

/** Matches the rendered features with these render ids (numbers; see render.ts) */
export function SelectedFilter(renderIds: readonly number[]): ExpressionSpecification {
  return ["in", ["id"], ["literal", [...renderIds]]];
}

/**
 * The render ids of the features selected as a whole, of those with anything selected in them, and of those hidden
 * (being split, while its pieces are picked)
 */
export type SelectedRenderIds = { whole: readonly number[]; active: readonly number[]; hidden: readonly number[] };
export const NO_SELECTION: SelectedRenderIds = { whole: [], active: [], hidden: [] };

/** The filters of the shape layers, which follow the selection and leave out the hidden features */
export function SelectionFilters(prefix: string, ids: SelectedRenderIds): [string, FilterSpecification][] {
  const layers = LayerIds(prefix);
  const whole = SelectedFilter(ids.whole);
  // Nothing hidden: the plain filters, without a `!` term
  const And = (...parts: ExpressionSpecification[]): ExpressionSpecification => (parts.length === 1 ? parts[0]! : ["all", ...parts]);
  const shown: ExpressionSpecification[] = ids.hidden.length > 0 ? [["!", SelectedFilter(ids.hidden)]] : [];
  return [
    [layers.fill, And(AREAL, ...shown)],
    [layers.selectedFill, And(AREAL, whole, ...shown)],
    [layers.line, And(LINEAL, ...shown)],
    [layers.selectedLine, And(LINEAL, whole, ...shown)],
    [layers.point, And(PUNTAL, ...shown)],
    [layers.selectedPoint, And(PUNTAL, whole, ...shown)],
    [layers.vertex, And(SelectedFilter(ids.active), ...shown)],
  ];
}

const Kind = (kind: string): ExpressionSpecification => ["==", ["get", "kind"], kind];
const Kinds = (...kinds: string[]): ExpressionSpecification => ["in", ["get", "kind"], ["literal", kinds]];

/** All draw layers, in drawing order */
export function DrawLayers(prefix: string, styles: DrawStyles, selected: SelectedRenderIds): LayerSpecification[] {
  const ids = LayerIds(prefix);
  const shapes = ShapesSourceId(prefix);
  const handles = HandlesSourceId(prefix);
  const base = BaseSourceId(prefix);
  const filters = Object.fromEntries(SelectionFilters(prefix, selected));
  return [
    { id: ids.baseFill, type: "fill", source: base, filter: AREAL, paint: styles.baseFill },
    { id: ids.baseLine, type: "line", source: base, filter: LINEAL, paint: styles.baseLine },
    { id: ids.basePoint, type: "circle", source: base, filter: PUNTAL, paint: styles.basePoint },
    { id: ids.fill, type: "fill", source: shapes, filter: filters[ids.fill], paint: styles.fill },
    { id: ids.selectedFill, type: "fill", source: shapes, filter: filters[ids.selectedFill], paint: styles.selectedFill },
    { id: ids.line, type: "line", source: shapes, filter: filters[ids.line], paint: styles.line },
    { id: ids.selectedLine, type: "line", source: shapes, filter: filters[ids.selectedLine], paint: styles.selectedLine },
    { id: ids.point, type: "circle", source: shapes, filter: filters[ids.point], paint: styles.point },
    { id: ids.selectedPoint, type: "circle", source: shapes, filter: filters[ids.selectedPoint], paint: styles.selectedPoint },
    { id: ids.selectedSegment, type: "line", source: handles, filter: Kind("segment"), paint: styles.selectedSegment },
    { id: ids.hoverSegment, type: "line", source: handles, filter: Kind("hover"), paint: styles.hoverSegment },
    { id: ids.midpoint, type: "circle", source: handles, filter: Kind("midpoint"), paint: styles.midpoint },
    { id: ids.linkedVertex, type: "circle", source: handles, filter: Kind("linkedVertex"), paint: styles.linkedVertex },
    { id: ids.vertex, type: "circle", source: shapes, filter: filters[ids.vertex], paint: styles.vertex },
    { id: ids.selectedVertex, type: "circle", source: handles, filter: Kind("vertex"), paint: styles.selectedVertex },
    { id: ids.sketchFill, type: "fill", source: handles, filter: ["all", Kind("sketch"), AREAL], paint: styles.sketchFill },
    { id: ids.sketchLine, type: "line", source: handles, filter: Kind("sketch"), paint: styles.sketchLine },
    { id: ids.sketchVertex, type: "circle", source: handles, filter: Kind("sketchVertex"), paint: styles.sketchVertex },
    { id: ids.activeVertex, type: "circle", source: handles, filter: Kind("active"), paint: styles.activeVertex },
    { id: ids.snapLine, type: "line", source: handles, filter: Kind("snapLine"), paint: styles.snapLine },
    { id: ids.snapEdge, type: "circle", source: handles, filter: Kind("snapEdge"), paint: styles.snapEdge },
    { id: ids.snapVertex, type: "circle", source: handles, filter: Kind("snapVertex"), paint: styles.snapVertex },
    { id: ids.snapJoin, type: "circle", source: handles, filter: Kind("snapJoin"), paint: styles.snapJoin },
    { id: ids.intersectionCasing, type: "line", source: handles, filter: Kind("intersectionLine"), paint: styles.intersectionCasing },
    { id: ids.intersectionLine, type: "line", source: handles, filter: Kind("intersectionLine"), paint: styles.intersectionLine },
    { id: ids.intersectionPoint, type: "circle", source: handles, filter: Kind("intersectionPoint"), paint: styles.intersectionPoint },
    { id: ids.pickKeepFill, type: "fill", source: handles, filter: Kind("pickKeep"), paint: styles.pickKeepFill },
    { id: ids.pickKeepLine, type: "line", source: handles, filter: Kinds("pickKeep", "pickKeepLine"), paint: styles.pickKeepLine },
    { id: ids.pickDropLine, type: "line", source: handles, filter: Kinds("pickDrop", "pickDropLine"), paint: styles.pickDropLine },
    { id: ids.blade, type: "line", source: handles, filter: Kind("blade"), paint: styles.blade },
    { id: ids.bladeVertex, type: "circle", source: handles, filter: Kind("bladeVertex"), paint: styles.bladeVertex },
    { id: ids.boxFill, type: "fill", source: handles, filter: Kind("box"), paint: styles.boxFill },
    { id: ids.boxLine, type: "line", source: handles, filter: Kind("box"), paint: styles.boxLine },
  ];
}

/** The layers a click can pick a shape from (top first, as queryRenderedFeatures returns them) */
export function PickableLayerIds(prefix: string): string[] {
  const ids = LayerIds(prefix);
  return [ids.point, ids.line, ids.fill];
}
