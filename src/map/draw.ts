import type { Feature, LineString, Polygon, Position } from "geojson";
import type { GeoJSONSource, Map as MapLibreMap, MapMouseEvent } from "maplibre-gl";
import { booleanPointInPolygon } from "@turf/boolean-point-in-polygon";
import { area } from "@turf/area";
import { circle } from "@turf/circle";
import { distance } from "@turf/distance";
import { length } from "@turf/length";
import type { Result } from "../result.js";
import { AddShape, type AddPlacement, type AddReason, type DrawnGeometry } from "../model/add.js";
import { CrossingWatch, NO_CROSSINGS, PartCrossings, type Crossings } from "../model/crossings.js";
import { DeleteItems, DeleteVertices, InsertVertex, Move, MovingVertices, type DeleteItemsReason } from "../model/edit.js";
import { SameJson } from "../model/equal.js";
import { SamePosition, ToParts, VertexCount } from "../model/geometry.js";
import { CanJoinLines, JoinLines, type JoinReason } from "../model/join.js";
import { LinkedVertices } from "../model/linked.js";
import { ConnectAt, ConnectDrawnLine, ConnectionOf, IsLineEnd, OnSameLine, type Connection, type ConnectReason } from "../model/connect.js";
import { CanSubtractPolygons, CanUnionPolygons, SubtractPolygons, UnionPolygons, type PolygonsReason } from "../model/polygons.js";
import {
  CanSplitByShapes,
  PlaceSplit,
  SplitByShapes,
  SplitShapes,
  type PlaceSplitReason,
  type SplitAs,
  type SplitCut,
  type SplitReason,
  type SplitResult,
} from "../model/split.js";
import { FromCollection, ToCollection, type GeoJsonInput, type InputReason, type InputShape } from "../model/input.js";
import { ExternalPath, IndexFeatures, NormalizePath, ResolveItem } from "../model/path.js";
import { CheckPrecision, DEFAULT_PRECISION } from "../model/precision.js";
import { ActiveFeatureIds, AddItems, ContainerOf, Covers, HasItem, PartAt, SelectionMarkers, ToggleItem, WholeFeatureIds } from "../model/selection.js";
import type { DrawCollection, DrawFeature, EditableGeometry, EditableType, EditReason, FeatureId, Selection, SelectionItem, VertexRef } from "../model/types.js";
import { CanHold, FitTypes } from "../model/types-allowed.js";
import { NewSelfIntersections, ValidateFeature, type Issue } from "../model/validate.js";
import { Emitter } from "./emitter.js";
import { MidpointIndex, SegmentIndex, VertexIndex, WorldSize, type MidpointHit, type ScreenRect, type SegmentHit, type VertexHit } from "./hit.js";
import { EMPTY_COLLECTION, EnsureLayers, HasAllLayers, RemoveLayers } from "./layers.js";
import { RenderCollection, RenderDiff, RenderIds } from "./render.js";
import { BaseSnap, PickSnap, SelfSnap, SnapCollection, type SnapCandidate, type SnapProvider } from "./snap.js";
import { FirstLng, ProjectNear, UnwrapLng, UnwrapPosition, WrapLng } from "./world.js";
import {
  BaseSourceId,
  HandlesSourceId,
  LayerIds,
  MergeStyles,
  PickableLayerIds,
  SelectionFilters,
  ShapesSourceId,
  type DrawStyles,
  type DrawStylesInput,
  type SelectedRenderIds,
} from "./styles.js";

/**
 * - `static`: the draw does not react to the pointer (the map behaves as without it). Nothing is selected
 * - `select`: direct selection (see `Draw` for the pointer and key rules)
 * - `point`, `line`, `polygon`, `rectangle`, `circle`: drawing (see `Draw`). The selection stays: it is where a drawn shape
 *   goes as a part or a hole
 * - `split`: drawing blades that cut the selected shapes, or every shape they cross when nothing is selected (see `Draw`)
 */
export type DrawMode = "static" | "select" | DrawingMode;
export type DrawingMode = "point" | "line" | "polygon" | "rectangle" | "circle" | "split";

const DRAWING_MODES: ReadonlySet<DrawMode> = new Set<DrawMode>(["point", "line", "polygon", "rectangle", "circle", "split"]);
/** Whether the mode draws shapes */
export function IsDrawingMode(mode: DrawMode): mode is DrawingMode {
  return DRAWING_MODES.has(mode);
}

export type DrawOptions = {
  /** The initial value (Geometry / Feature / FeatureCollection). Throws a DrawInputError when it is not accepted */
  value?: GeoJsonInput;
  /** Decimal places of coordinates (0–12, default 7). Coordinates are rounded on the way in and after each edit */
  precision?: number;
  /** How close the pointer has to be to grab something, in css px (default 8). The same for vertices, edges and shapes */
  hitTolerance?: number;
  /** Prefix of our source and layer ids (default "kzd"). Use a different one for each draw on the same map */
  idPrefix?: string;
  styles?: DrawStylesInput;
  /** Default "select" */
  mode?: DrawMode;
  /** Handle keys on the map: Esc, Delete / Backspace, the arrow keys, Enter, and undo / redo (default true) */
  keyboard?: boolean;
  /** How many operations can be undone (default 100). The oldest are dropped beyond it */
  historyLimit?: number;
  /**
   * Asked before `setValue` clears the undo history (a value the draw did not hand out, without `keepHistory`, while
   * there is something to undo or redo). Return false to keep the history. Synchronous (setValue returns at once).
   * Not asked for `clearHistory()`, which is the caller's own decision
   */
  beforeClearHistory?: (e: BeforeClearHistoryEvent) => boolean | void;
  /**
   * The id of a feature made by drawing, given its geometry (default `crypto.randomUUID()`, which needs a secure
   * context: https or localhost). An id already in use is refused with `duplicate-id`
   */
  createId?: (geometry: EditableGeometry) => FeatureId;
  /**
   * Where the pointer can snap to (default `[SelfSnap(), BaseSnap()]`: the vertices and edges of the draw's own
   * shapes and of the `base`). The best candidate of all of them is taken: the nearest vertex, or else the nearest
   * point on an edge. `[]` for none
   */
  snap?: readonly SnapProvider[];
  /** Snap while dragging a vertex, inserting one and drawing (default true). Holding Alt (Option) turns it off for the moment */
  snapping?: boolean;
  /**
   * What to do when an operation makes a shape cross itself (the validator's `self-intersection`: a line with itself,
   * a polygon's rings with each other; not the parts of a Multi* with each other):
   * - `refuse` (default): the operation is refused with `reject` (reason `self-intersection`, `detail.issues`) and
   *   undone: a drag goes back on release, a drawn shape stays to go on with
   * - `allow`: it goes through, and `finish.issues` tells
   * Either way, while something is dragged (or moved with the arrow keys) or drawn, the segments that cross and where
   * they cross are shown in red. A part that already crossed itself before the operation is not refused (so a shape
   * that came in broken can be mended step by step)
   */
  selfIntersection?: SelfIntersectionMode;
  /**
   * Shapes shown under the editable ones and not edited (boundaries, a plan to trace…): not in the value, the history
   * or `finish`, not selectable, not hit (a click on them is a click on the empty map). The pointer snaps to them
   * (`BaseSnap`, in the default `snap`). Any GeoJSON (Geometry / Feature / FeatureCollection, GeometryCollections too),
   * ids not needed; drawn as given (styles `baseFill`, `baseLine`, `basePoint`, which can use its properties), not
   * rounded. Replace it with `setBase`. Throws a DrawInputError when it is not GeoJSON
   */
  base?: GeoJsonInput | null;
  /**
   * Join on snap (default false; `setJoinOnSnap`). A vertex dragged onto one of the draw's own shapes joins with it
   * when released there, as it does with Shift held on release:
   * - a line's end onto another line's end: the lines become one (`joinLines`)
   * - a line's end onto another line's edge: that line gets a vertex there (`addJunction`); it is not cut. Onto a
   *   vertex in the middle of another line: a plain move (the junction is there already)
   * - a polygon's vertex onto another polygon: they are combined (`unionPolygons`) when they then share an edge or
   *   overlap; otherwise refused (`not-connected`)
   * - in `line` mode, a line started on the end of a line draws that line on (`extendLine`); one finished on the end
   *   of a line (its last point placed there, joining asked for by the option or by Shift on that click, the closing
   *   click or Enter) draws that line on backwards (`extendLine`); one started on a line's end and finished on
   *   another's joins the two (`joinLines`; the line started from keeps its feature), and on the same line it is
   *   refused (`closes-ring`). Lines drawn onto an edge only snap there
   * The shape snapped to keeps its feature (id, properties); the one moved is removed. Another line or polygon is
   * another feature or another part of the same Multi*. While it is on (or Shift is held during a drag), a shape
   * dragged by an edge or its inside snaps too (by its vertex nearest to something; not with more than 1,000 vertices
   * moving), and the marker shows where releasing would join (style `snapJoin`). Released with Shift where nothing
   * would join → refused (`nothing-to-join`); with only this on, it is a plain move
   */
  joinOnSnap?: boolean;
  /**
   * Select with a rectangle without Shift (default false; `setBoxSelect`). In `select` mode, a drag that would pan the
   * map (one that starts where nothing is dragged) selects the vertices inside the rectangle instead, added to the
   * selection, as Shift + drag does. A press that does not move stays a click, and vertices, edges and selected shapes
   * are dragged as usual. The map does not pan by dragging while this is on (in `select` mode)
   */
  boxSelect?: boolean;
  /**
   * Move vertices on the same position together (default true; `setLinked`). Dragging a vertex or a segment, the arrow
   * keys and `moveSelection` with vertices or segments selected also move every vertex of the value that sits exactly
   * on the same position as one that moves (the shared corners and edges of neighbouring shapes, snapped together):
   * other features, other parts and rings of the same one, Points. Worked out from the coordinates at the start of each
   * move; nothing is remembered and the value stays plain GeoJSON. Features, parts and rings moved as a whole take
   * nothing with them. The linked vertices move only for that move (the selection does not change), are left out of
   * snapping, and a neighbour they make cross itself is refused like the shape moved (see `selfIntersection`). While it
   * is on, the vertices linked to the selection and to the vertex under the pointer are marked (style `linkedVertex`).
   * Turn it off to move one shape's vertex alone. See `LinkedVertices`
   */
  linked?: boolean;
  /**
   * Whether the user can change the shapes by hand (default true; `setEditShapes`). Off, shapes are only selected (as
   * a whole), deleted and put through the operations (union, subtract, split, undo, …): selecting anything in a shape
   * selects the whole shape (a rectangle selects the shapes with a vertex in it), vertices and midpoints are not shown
   * or hit, presses do not drag (the map pans), arrow keys do not move, Cmd / Ctrl + press does not insert, a drawn
   * shape is always a new feature (not a part or a hole of the selected one) and a line is not drawn on from another
   * line's end. The methods (`moveSelection`, `insertVertex`, …) still do what they say: this is about the user's input
   */
  editShapes?: boolean;
  /**
   * How many vertices a circle drawn in `circle` mode gets (default 64; an integer from 3 to 1,024; `setCircleSteps`).
   * A circle is drawn as a Polygon (GeoJSON has no circle): its vertices are at the same distance on the ground from
   * the centre (`@turf/circle`), so a large one is not round on the screen. Once drawn it is a polygon like any other
   */
  circleSteps?: number;
  /**
   * How the pieces of a split go into the value (default `ask`; `setSplitAs`):
   * - `ask`: the pieces are worked out and shown, and the draw waits for a choice (`state.splitChoice`) among the ways
   *   below that fit the value's shape and `geometryTypes`, in this order: `multi`, `features` (with a
   *   FeatureCollection as the value), `pick`. `chooseSplit(way)` goes on that way (Enter: the first), `cancelSplit()`
   *   cuts nothing (the blades stay). Pressing on the map, Esc or another key (but Tab and the modifier keys) also
   *   cancels it. With one way only, that way is taken without asking; with none, the split is refused (the reason of
   *   `multi`, e.g. `type-not-allowed`)
   * - `features`: each piece in a feature of its own. The first piece (of a line from its start, of a polygon the
   *   largest) keeps the feature (id, properties); the others are new features (`createId`) with a copy of the
   *   properties. Refused with a single Geometry / Feature as the value (`not-single-feature`): use `multi` there
   * - `multi`: the pieces become parts of the same feature (a LineString / Polygon becomes a Multi*); the id stays
   * - `pick`: the pieces are shown on the map to pick from (`state.picking`). The largest piece of each part cut is kept
   *   at first (area for polygons, length for lines), and Tab (`cyclePick()`) goes through all of them, the largest,
   *   the next largest… the smallest, and all again (all is left out when `geometryTypes` do not allow it). A click on
   *   a piece keeps it or drops it. Enter or a right click (`confirmPick()`) keeps the ones picked, as parts of the
   *   feature they were cut from (as `multi`), unless they would not fit (`state.picking.refused`: none kept, or a type
   *   not allowed); Esc (`cancelPick()`) splits nothing
   * While it waits for a choice or a pick, other operations are refused (`busy`)
   */
  splitAs?: DrawSplitAs;
  /**
   * Asked before a split is made, with the result worked out (`BeforeSplitEvent`). Return true (or nothing) to make
   * it, false to make nothing (the split resolves with `cancelled`), or a value (Geometry / Feature /
   * FeatureCollection) to make in its place, which is checked as `setValue` checks a value (ids, rounding). May return
   * a Promise (to ask the user first): the draw is not blocked meanwhile, and when the value has changed by the time
   * it resolves, nothing is split (`value-changed`)
   */
  beforeSplit?: (e: BeforeSplitEvent) => BeforeSplitAnswer | Promise<BeforeSplitAnswer>;
  /**
   * The geometry types the value may hold (default: any; `setGeometryTypes`), e.g. those of the database column it is
   * saved to. Only what an operation makes is held to them (a feature it makes, or whose type it changes):
   * - known in advance: the drawing modes whose shape no allowed type takes are not offered (`state.modes`;
   *   `setMode` refuses them with `type-not-allowed`), and `state.canUnion`, `canSubtract` and `canSplit` are false
   *   when no result could fit (no polygon type allowed; no line or polygon type)
   * - known only from the result (polygons apart combined make a MultiPolygon): refused with `type-not-allowed`
   *   (`detail`: the feature and the type it would have had), nothing changes
   * - a Point, LineString or Polygon where only its Multi* is allowed becomes that Multi* with one part, as PostGIS'
   *   ST_Multi does (a polygon drawn into a `geometry(MultiPolygon)` value)
   * A value given with other types is accepted as it is, and they are reported in `issues` (`type-not-allowed`)
   */
  geometryTypes?: readonly EditableType[] | null;
};

/** How the pieces of a split go into the value (see the `splitAs` option) */
export type DrawSplitAs = SplitAs | "pick" | "ask";

/** A way to keep the pieces of a split that `splitAs: "ask"` offers (`state.splitChoice`, `chooseSplit`) */
export type SplitChoice = SplitAs | "pick";

/** What `beforeSplit` is asked with */
export type BeforeSplitEvent = {
  /** The pieces of each part that was cut (with `pick`, the pieces picked), as SplitShapes gives them */
  cuts: SplitCut[];
  /** The way they go into the value (with `ask`, the one chosen) */
  splitAs: SplitChoice;
  /** The value now, and as it would be after the split */
  before: GeoJsonInput;
  after: GeoJsonInput;
};

/** true / nothing: split; false: do not; a value: make it in place of the split */
export type BeforeSplitAnswer = boolean | void | GeoJsonInput;

export type SelfIntersectionMode = "refuse" | "allow";

/** What `beforeClearHistory` is asked with */
export type BeforeClearHistoryEvent = {
  /** The value being set (the object given to setValue) */
  value: GeoJsonInput;
  /** The value until now */
  previous: GeoJsonInput;
  /** How many operations would be lost */
  undoCount: number;
  redoCount: number;
};

export type SetValueOptions = {
  /**
   * Keep the undo history when the value really changes (default false: it is cleared, as for a value loaded from
   * elsewhere). For a controller that adjusts the values it is handed (adds properties, normalises, …) before passing
   * them back; undo then goes back to the state before the last operation. Call `clearHistory()` when it loads another value
   */
  keepHistory?: boolean;
};

export type DrawState = Readonly<{
  mode: DrawMode;
  selection: Selection;
  /**
   * `undo()` would do something: an operation to undo, or a point of the shape being drawn or a blade to remove. Like
   * every `can*` flag, false while an operation is worked out (`busy`) or pieces are picked (`picking`), as the call is
   * refused then (a drag in progress refuses them too)
   */
  canUndo: boolean;
  canRedo: boolean;
  /** Something is being dragged (vertices, segments, shapes, or a vertex just inserted), or moved with held arrow keys */
  dragging: boolean;
  /** How many points are placed in the shape being drawn (line, polygon, rectangle, circle); 0 while nothing is being drawn */
  sketchPoints: number;
  /** `deleteSelection()` has something to delete: shapes, parts, rings or vertices are selected (segments alone are not deleted) */
  canDelete: boolean;
  /** Snapping is on (`setSnapping`). Holding Alt turns it off for the moment without changing this */
  snapping: boolean;
  /** Join on snap is on (`setJoinOnSnap`). Shift held during a drag does the same for that drag without changing this */
  joinOnSnap: boolean;
  /** Selecting with a rectangle without Shift is on (`setBoxSelect`). Shift + drag does the same without changing this */
  boxSelect: boolean;
  /** Vertices on the same position move together (`setLinked`; see the `linked` option) */
  linked: boolean;
  /** The user can change the shapes by hand (`setEditShapes`; see the `editShapes` option) */
  editShapes: boolean;
  /** `joinLines()` has lines to join: two lines or more are selected (anything in them), and nothing else */
  canJoin: boolean;
  /** `unionPolygons()` has polygons to combine: two polygons (parts) or more are selected (anything in them), and nothing else */
  canUnion: boolean;
  /** `subtractPolygons()` has something to subtract: only polygons are selected, and some besides the first selected shape */
  canSubtract: boolean;
  /** `splitSelection()` has something to cut and something to cut it with: only lines and polygons are selected, and some besides the first selected shape */
  canSplit: boolean;
  /** How the pieces of a split go into the value (`setSplitAs`) */
  splitAs: DrawSplitAs;
  /** The geometry types the value may hold (`setGeometryTypes`); null: any */
  geometryTypes: readonly EditableType[] | null;
  /** The modes that can be used: `static`, `select`, and the drawing modes whose shape an allowed type takes (all without `geometryTypes`) */
  modes: readonly DrawMode[];
  /** How many blades are drawn in `split` mode, waiting to cut (`splitWithBlades()`); 0 in the other modes */
  blades: number;
  /**
   * The pieces of a split wait for a choice of how to keep them (`splitAs: "ask"`): how many there are, and the ways
   * that fit (`chooseSplit`); null otherwise
   */
  splitChoice: Readonly<{ pieces: number; options: readonly SplitChoice[] }> | null;
  /**
   * The pieces of a split are being picked (`splitAs: "pick"`): how many there are, how many are kept, and why keeping
   * them would be refused now (`confirmPick`; null: it would not): `empty-result` with none kept, `type-not-allowed`
   * when they would make a type `geometryTypes` does not allow. Null when nothing is being picked
   */
  picking: Readonly<{ pieces: number; kept: number; refused: Readonly<{ reason: OperationReason; detail?: unknown }> | null }> | null;
  /**
   * An operation that can take a while (joining lines, combining or subtracting polygons) is being worked out. Meanwhile
   * the map shows the `progress` cursor, the pointer and the keys edit nothing (presses made while it worked are
   * dropped too), and other operations, undo and redo are refused (`busy`)
   */
  busy: boolean;
}>;

/**
 * What an operation did. A move is named after the biggest thing it moved: `moveFeature` when a ring, a part or a
 * whole shape moved, `moveSegment` when a segment did, otherwise `moveVertices`. A drawn shape became a new feature
 * (`drawFeature`), a part of a Multi* (`drawPart`) or a hole (`drawHole`). A deletion removed whole features
 * (`deleteFeatures`), only parts and holes (`deleteParts`), or vertices (`deleteVertices`). Lines joined into one: `joinLines`.
 * Polygons combined into one: `unionPolygons`; subtracted from the first one: `subtractPolygons`. Joined on snap (see
 * `joinOnSnap`): `joinLines` or `unionPolygons`, `addJunction` (a line's end onto another line's edge, which got a
 * vertex there), `extendLine` (a line drawn on from its end). Lines or polygons cut: `split`
 */
export type DrawAction =
  | "moveVertices"
  | "moveSegment"
  | "moveFeature"
  | "insertVertex"
  | "deleteVertices"
  | "deleteFeatures"
  | "deleteParts"
  | "drawFeature"
  | "drawPart"
  | "drawHole"
  | "joinLines"
  | "unionPolygons"
  | "subtractPolygons"
  | "addJunction"
  | "extendLine"
  | "split"
  | "undo"
  | "redo";
type MoveAction = "moveVertices" | "moveSegment" | "moveFeature";

/**
 * Once per operation (also for undo and redo). `before` and `after` have the shape the value was given in (see
 * FromCollection). `issues` are the validity issues of the features the operation changed (the shape is kept as it
 * is: nothing is changed behind the caller's back). Controlled: pass `after` back to `setValue` to accept it, or `before` to refuse it (see `setValue`)
 */
export type FinishEvent = { action: DrawAction; before: GeoJsonInput; after: GeoJsonInput; issues: Issue[] };

/** While an operation is in progress (at most once per animation frame), for things that follow the shape live */
export type ChangeEvent = { action: DrawAction; value: GeoJsonInput };

/** `draw`: a drawn shape (before it is known where it goes); `delete`: deleting the selection */
export type RejectAction = DrawAction | "draw" | "delete" | "setValue" | "setSelection" | "setBase" | "setMode";
/**
 * Reasons of the draw itself:
 * - `nothing-selected`: an operation on the selection with nothing selected
 * - `no-vertices-selected`: deleting with only segments selected (segments are not deleted; vertices, rings, parts and
 *   shapes are), or `deleteVertices()` with no vertex selected
 * - `busy`: an operation while a drag is in progress, or while another operation is being worked out (`state.busy`)
 * - `destroyed`: the draw was destroyed while the operation waited to be worked out (no `reject` is emitted)
 * - `no-sketch`: finishing a shape while nothing is being drawn
 * - `self-intersection`: the operation would make a shape cross itself (see the `selfIntersection` option).
 *   `detail` is `{ issues }`, the validator's issues for it
 * - `cancelled`: a split that `beforeSplit` said no to, or whose picking was cancelled (no `reject` is emitted)
 * - `value-changed`: the value changed while a split waited for `beforeSplit` or for the pieces to be picked
 * - `empty-result` (a split): no piece was kept
 * - `type-not-allowed`: the operation would make a feature of a type `geometryTypes` does not allow. `detail` is
 *   `{ featureId, type }` (a mode refused by `setMode`: `{ mode }`)
 */
export type DrawReason =
  "nothing-selected" | "no-vertices-selected" | "busy" | "destroyed" | "no-sketch" | "self-intersection" | "cancelled" | "value-changed" | "type-not-allowed";
export type OperationReason = AddReason | DeleteItemsReason | JoinReason | PolygonsReason | ConnectReason | SplitReason | PlaceSplitReason | DrawReason;
export type RejectReason = InputReason | OperationReason;
export type OperationResult = Result<GeoJsonInput, OperationReason>;
/** A split can also be refused for the value `beforeSplit` gave in its place (as `setValue` would refuse it) */
export type SplitOperationResult = Result<GeoJsonInput, OperationReason | InputReason>;
/** An input or operation that was not accepted. The same reason is also returned where there is a return value */
export type RejectEvent = { action: RejectAction; reason: RejectReason; detail?: unknown };

export type DrawEvents = {
  finish: FinishEvent;
  change: ChangeEvent;
  state: DrawState;
  reject: RejectEvent;
};

/**
 * How `joinLines()` treats the ends, in css px on screen (turned into meters at the selection; see JoinLines):
 * - `trim`: ends that cross each other are cut at the crossing when it is at most this far from both ends (default
 *   3 × `hitTolerance`)
 * - `merge`: ends at most this far apart become one point, the first line's end (default `hitTolerance`, the
 *   distance things snap within); farther ends are joined with a segment
 */
export type JoinLinesOptions = { trim?: number; merge?: number };

export type SetValueResult = Result<{ changed: boolean; issues: Issue[] }, InputReason>;
/** `changed: false` when the same object was given again */
export type SetBaseResult = Result<{ changed: boolean }, InputReason>;

/**
 * What is under a point, by the hit rule (all within `hitTolerance` css px):
 * 1. a vertex or a midpoint of an active shape (one with anything selected in it): the nearest; a vertex when as near
 * 2. otherwise an edge of any shape: the nearest (`path` is the edge's first vertex)
 * 3. otherwise a shape: the topmost one drawn there (points, then lines, then fills)
 * Vertices and midpoints are shown and hit only on active shapes; edges of every shape can be picked in one click.
 * A midpoint is shown only while its edge is at least twice `hitTolerance` long on screen
 */
export type DrawHit = VertexHit | MidpointHit | SegmentHit | { kind: "feature"; featureId: FeatureId };

/**
 * In `select` mode:
 * - click: selects what is hit (a vertex, an edge, or the whole shape); on nothing, deselects
 * - Shift + click: adds what is hit to the selection, or removes it when it is selected
 * - Shift + drag: selects the vertices inside the rectangle, added to the selection (instead of MapLibre's box zoom).
 *   With `boxSelect` on, so does a drag without Shift that starts where nothing is dragged (instead of panning)
 * - double click: selects one level up from what is hit (the ring, or the part of a Multi*; inside a
 *   MultiPolygon, the part under the pointer); when that is already selected, the whole shape. So repeated
 *   double clicks go edge → ring / part → shape. On nothing, the map zooms as usual
 * - drag a vertex of an active shape: when it is itself selected, moves the whole selection; otherwise only it (and it
 *   becomes the selection), also when its edge, ring, part or shape is selected
 * - drag an edge of an active shape: when it is in the selection (itself, or through its ring, part or shape), moves
 *   the whole selection; otherwise only it (and it becomes the selection)
 * - drag inside a shape with a ring, part or the whole of it selected: moves the selection
 * - press a midpoint, or Cmd / Ctrl + press an edge: inserts a vertex there (and drags it until release)
 * - Delete / Backspace: deletes the selection (see `deleteSelection`); arrow keys: move the selection by 1 css px (Shift: 10)
 * - Esc: deselects (or cancels a drag / the rectangle)
 * - while a vertex is dragged (also one just inserted), it snaps (see `snap`), unless Alt (Option) is held
 * Dragging anywhere else pans the map as usual. Every move, insertion and deletion is one operation (one `finish`).
 * With `editShapes` off, only selecting whole shapes, Delete, undo and Esc are left
 *
 * In the drawing modes (dragging pans the map as usual; double click does not zoom):
 * - `point`: a click places a point
 * - `line`, `polygon`: clicks place points. Clicking the last point again (a double click does), clicking the first
 *   point of a polygon, or Enter finishes the shape. Backspace / Delete or Cmd / Ctrl + Z removes the last point; Esc
 *   cancels the shape
 * - `rectangle`: a click places a corner, a second click the opposite corner (along longitude and latitude)
 * - `circle`: a click places the centre, a second click a point on the circle (a polygon of `circleSteps` vertices)
 * - Esc while nothing is being drawn deselects
 * - the points placed snap (see `snap`), and so does the pointer the shape follows, unless Alt (Option) is held
 * Where a finished shape goes is AddShape's rule, with the feature the selection is in as the target (with a single
 * Geometry / Feature as the value, that one feature): a part of a Multi*, a hole of a polygon, or a new feature.
 * Too few points → `reject` (`too-few-vertices`), and the shape stays to go on with. Each shape is one operation
 *
 * In `split` mode, lines are drawn as in `line` mode, but each one finished becomes a blade (drawn dashed; not in the
 * value, the history or `finish`), and more can be drawn. Dragging a blade's vertex moves it (it snaps), dragging its
 * edge moves the whole blade; a press on a blade that does not move does nothing (new blades start off the blades). Enter (with no blade being drawn) or a right click (`splitWithBlades()`) cuts with all
 * of them at once, as one operation (`split`): the selected shapes, or every line and polygon the blades cross when
 * nothing is selected. Esc drops the blade being drawn, then the blades; Backspace / Delete or undo removes the last
 * point, then the last blade. Leaving the mode drops the blades. How the pieces go into the value: `splitAs`
 */
export type Draw = {
  readonly map: MapLibreMap;
  readonly idPrefix: string;
  readonly destroyed: boolean;
  on<K extends keyof DrawEvents>(type: K, listener: (event: DrawEvents[K]) => void): () => void;
  off<K extends keyof DrawEvents>(type: K, listener: (event: DrawEvents[K]) => void): void;
  /** The same object until something in it changes (usable with React's useSyncExternalStore) */
  getState(): DrawState;
  /** The current value, in the shape it was given in. The same object until the value changes */
  getValue(): GeoJsonInput;
  /**
   * Replaces the value (the controlled round trip, or a value loaded from elsewhere). What it does depends on `input`:
   * 1. the object last handed out (`getValue()`, `finish.after`, `change.value`): nothing (`changed: false`)
   * 2. the `before` of the last `finish`: the last operation is refused. The value, the selection and the history go
   *    back to what they were before it (it can not be redone)
   * 3. a value with the same content as the current one (e.g. the same value back from a server): nothing changes
   *    and the history is kept (`changed: false`); later values are handed out as this object
   * 4. anything else: the value is replaced and the undo history is cleared, unless `keepHistory`, or
   *    `beforeClearHistory` returns false
   * Not accepted → the reason is returned and a `reject` is emitted, and nothing changes. A drag in progress is
   * cancelled in 2 and 4. `issues` are computed only when the value changes. Selected items that no longer exist are deselected
   */
  setValue(input: GeoJsonInput, options?: SetValueOptions): SetValueResult;
  /** The `base` as it was given (null when there is none) */
  getBase(): GeoJsonInput | null;
  /**
   * Replaces the `base` (null for none). The same object again does nothing; another one is drawn and indexed for
   * snapping again. Not GeoJSON → the reason is returned and a `reject` is emitted, and the base stays as it was
   */
  setBase(input: GeoJsonInput | null): SetBaseResult;
  getSelection(): Selection;
  setSelection(selection: Selection): Result<Selection, EditReason>;
  /** What is at a screen point (css px from the map's top left), by the hit rule; null in `static` mode */
  hitTest(point: { x: number; y: number }): DrawHit | null;
  /** A drawing mode whose shape no allowed type takes (not in `state.modes`) is refused with `type-not-allowed` */
  setMode(mode: DrawMode): void;
  setStyles(styles: DrawStylesInput): void;
  setHitTolerance(px: number): void;
  setKeyboard(enabled: boolean): void;
  /** Turns snapping on or off (`state.snapping`) */
  setSnapping(enabled: boolean): void;
  /** Replaces where the pointer can snap to (see the `snap` option) */
  setSnap(providers: readonly SnapProvider[]): void;
  /** Whether operations that make a shape cross itself are refused (see the `selfIntersection` option) */
  setSelfIntersection(mode: SelfIntersectionMode): void;
  /** Turns join on snap on or off (`state.joinOnSnap`; see the `joinOnSnap` option) */
  setJoinOnSnap(enabled: boolean): void;
  /** Turns selecting with a rectangle without Shift on or off (`state.boxSelect`; see the `boxSelect` option) */
  setBoxSelect(enabled: boolean): void;
  /** Turns moving vertices on the same position together on or off (`state.linked`; see the `linked` option) */
  setLinked(enabled: boolean): void;
  /**
   * Lets the user change the shapes by hand, or not (`state.editShapes`; see the `editShapes` option). Turned off, a
   * drag in progress is cancelled and the selection becomes the whole shapes it is in
   */
  setEditShapes(enabled: boolean): void;
  /** How many vertices a drawn circle gets (see the `circleSteps` option) */
  setCircleSteps(steps: number): void;
  /**
   * The geometry types the value may hold (null: any; see the `geometryTypes` option). A drawing mode that is no longer
   * offered is left for `select`
   */
  setGeometryTypes(types: readonly EditableType[] | null): void;
  /** Moves the selection by a lng/lat delta, as one operation. Returns the new value, or why not */
  moveSelection(delta: readonly [number, number]): OperationResult;
  /** Inserts a vertex on a segment (`segment` is its first vertex) and selects it, as one operation */
  insertVertex(segment: VertexRef, position: Position): OperationResult;
  /** Deletes the selected vertices, as one operation (refused when a ring or line would have too few left) */
  deleteVertices(): OperationResult;
  /**
   * Deletes what is selected, as one operation: the selected shapes, parts and rings when there are any (see
   * DeleteItems: a hole goes from its polygon, an outer ring takes its polygon or part with it), otherwise the selected
   * vertices. A single Geometry / Feature value can not lose its feature (`not-single-feature`)
   */
  deleteSelection(): OperationResult;
  /** Adds a shape as if it had been drawn (the same rule as the drawing modes), as one operation */
  addShape(geometry: DrawnGeometry): OperationResult;
  /**
   * Joins the selected lines into one (`state.canJoin`), as one operation (see JoinLines): the lines anything is
   * selected in, nearest ends first. The first selected line keeps its feature (id, properties) and direction; the
   * others are removed. Anything selected in a shape that is not a line → `not-a-line`; fewer than two lines →
   * `too-few-lines`. Resolved once it is worked out (`state.busy` meanwhile)
   */
  joinLines(options?: JoinLinesOptions): Promise<OperationResult>;
  /**
   * Combines the selected polygons into one shape (`state.canUnion`), as one operation (see UnionPolygons): the
   * polygons (parts) anything is selected in. Overlapping and touching ones become one, ones apart become parts of a
   * MultiPolygon, and one inside another becomes its hole (an island in a hole is a part again). The first selected
   * polygon keeps its feature (id, properties); the others are removed. Anything selected in a shape that is not a
   * polygon → `not-a-polygon`; fewer than two polygons → `too-few-polygons`; nothing left → `empty-result`. Resolved
   * once it is worked out (`state.busy` meanwhile; polygons of 50,000 vertices take about half a second)
   */
  unionPolygons(): Promise<OperationResult>;
  /**
   * Subtracts the other selected polygons from the first selected shape (`state.canSubtract`), as one operation (see
   * SubtractPolygons). The first shape keeps its feature (id, properties); the polygons subtracted are removed. Nothing
   * besides the first shape → `too-few-polygons`; nothing left of it → `empty-result`. Resolved once it is worked out
   * (`state.busy` meanwhile)
   */
  subtractPolygons(): Promise<OperationResult>;
  /**
   * Cuts the first selected shape (all its parts) by the other selected ones, which stay as they are (`state.canSplit`;
   * see SplitByShapes), as one operation (`split`). Resolved once it is worked out (`state.busy` meanwhile), the pieces
   * picked (`splitAs: "pick"`) and `beforeSplit` answered
   */
  splitSelection(): Promise<SplitOperationResult>;
  /**
   * Cuts with the blades drawn in `split` mode (a blade being drawn is finished first), as one operation (`split`): the
   * selected shapes, or every line and polygon the blades cross when nothing is selected (see SplitShapes). The blades
   * go when it is made, and stay when it is refused. Otherwise as `splitSelection()`
   */
  splitWithBlades(): Promise<SplitOperationResult>;
  /** Drops the blades drawn in `split` mode (as Esc does). False when there are none, or while pieces are picked or an operation is worked out */
  clearBlades(): boolean;
  /** How the pieces of a split go into the value (see the `splitAs` option) */
  setSplitAs(splitAs: DrawSplitAs): void;
  /**
   * Goes on with a split waiting for a choice (`state.splitChoice`) the way given, one of its options (as Enter does
   * for the first). False when nothing waits, or the way is not one of the options
   */
  chooseSplit(way: SplitChoice): boolean;
  /** Cuts nothing (as Esc or a press on the map does while a split waits for a choice; it resolves with `cancelled`). False when nothing waits */
  cancelSplit(): boolean;
  /**
   * Keeps the pieces picked (as Enter or a right click does while picking). False when nothing is being picked, or they
   * cannot be kept (`state.picking.refused`, which is emitted as a `reject`; picking goes on)
   */
  confirmPick(): boolean;
  /** Splits nothing (as Esc does while picking; the split resolves with `cancelled`). False when nothing is being picked */
  cancelPick(): boolean;
  /** Keeps the next set of pieces (as Tab does while picking; see the `splitAs` option). False when nothing is being picked */
  cyclePick(): boolean;
  /** Finishes the shape being drawn (as Enter does). Refused with the reason (and the shape stays) when it has too few points */
  finishSketch(): OperationResult;
  /** Drops the shape being drawn (as Esc does). False when nothing is being drawn */
  cancelSketch(): boolean;
  /** Removes the last point of the shape being drawn (as Backspace does). False when nothing is being drawn */
  removeSketchPoint(): boolean;
  /**
   * Undoes the last operation (one `finish` with action "undo"). While a shape is being drawn, removes its last point
   * instead, and in `split` mode the last blade. False when there is nothing to undo (`state.canUndo`), or a drag is in progress
   */
  undo(): boolean;
  redo(): boolean;
  clearHistory(): void;
  /** Removes our layers, sources and listeners. Safe to call more than once, and after `map.remove()` */
  destroy(): void;
};

/** The initial `value` (or `base`) given to CreateDraw was not accepted */
export class DrawInputError extends Error {
  constructor(
    readonly reason: InputReason,
    readonly detail?: unknown,
    /** Which option it was */
    readonly option: "value" | "base" = "value",
  ) {
    super(`kazamap-draw: the ${option} was not accepted (${reason})`);
    this.name = "DrawInputError";
  }
}

const DEFAULT_HIT_TOLERANCE = 8;
/** joinLines' default `trim`, in `hitTolerance`s: an overshoot past a line is often longer than the snapping distance */
const JOIN_TRIM_FACTOR = 3;
/** A shape dragged with more vertices moving than this does not snap (each of them is looked up on every frame) */
const SHAPE_SNAP_LIMIT = 1000;
/** The action an operation joined on snap is recorded as (`junction` changes nothing more: the move's own action) */
const CONNECTION_ACTION: Record<Exclude<Connection, "junction">, DrawAction> = { joinLines: "joinLines", addJunction: "addJunction", unionPolygons: "unionPolygons" };
/** How far (css px) the pointer moves before a press becomes a drag (MapLibre's default clickTolerance) */
const CLICK_TOLERANCE = 3;
/** Clicks closer in time than this belong to one double click (longer than the usual system setting of 500ms) */
const DOUBLE_CLICK_MS = 600;

type ScreenPoint = { x: number; y: number };

type Abilities = Pick<DrawState, "canJoin" | "canUnion" | "canSubtract" | "canSplit">;

/** Resolves after the next paint: a requestAnimationFrame callback runs just before it, a task queued there after it */
const NextPaint = (): Promise<void> => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
type Snapshot = { value: DrawCollection; selection: Selection };
/** The undo and redo stacks. Replaced, never changed in place, so a state of them can be kept and put back */
type History = { past: readonly Snapshot[]; future: readonly Snapshot[] };
/** The last `finish`: what to go back to when its `before` is passed back to setValue (the operation is refused) */
type LastFinish = { before: GeoJsonInput; snapshot: Snapshot; history: History };
/** Arrow keys held down: one operation from the first press until the keys are released */
/** `items`: what moves, the selection and the vertices linked to it (`linked`) */
type Nudge = { base: Snapshot; items: Selection; action: MoveAction; delta: [number, number]; watch: CrossingWatch | null };
/**
 * The shape being drawn: the points placed so far (lng/lat; replaced, never changed in place) and the pointer. `extend`:
 * the end of a line it draws on (joinOnSnap), the first point. `ends` (`line` mode), one per point: the end of a line the
 * point snapped to, and whether Shift was held on that click; finished on such a point with joining asked for, the
 * line joins that line (finishEnd)
 */
type Sketch = {
  mode: "line" | "polygon" | "rectangle" | "circle" | "split";
  points: readonly Position[];
  cursor: Position | null;
  extend?: VertexRef;
  ends?: readonly ({ ref: VertexRef; shift: boolean } | null)[];
};

const PLACEMENT_ACTION: Record<AddPlacement, DrawAction> = { feature: "drawFeature", part: "drawPart", hole: "drawHole" };

const DEFAULT_HISTORY_LIMIT = 100;

/** A press that the draw took over from the map (dragPan etc. are stopped for it) */
type GestureBase = {
  startPoint: ScreenPoint;
  startClient: ScreenPoint;
  /** css px per client px (the container may be scaled by a css transform) */
  scale: ScreenPoint;
  pending: ScreenPoint | null;
  frame: number | null;
};
/** Dragging what is selected (or what was pressed), or a vertex inserted at the press */
type MoveDrag = GestureBase & {
  type: "move";
  action: MoveAction | "insertVertex";
  /** What was pressed or selected to move. For an insertion, the new vertex once it is inserted */
  items: Selection;
  /** What moves: `items` and the vertices linked to them (`linked`); made when the drag starts moving */
  moving: Selection;
  /** Select `items` when the drag starts (what was pressed was not in the selection) */
  selectItems: boolean;
  /** The value and selection before the operation (undo goes back to them) */
  base: Snapshot;
  /** The value the drag moves from: `base`'s, or with the vertex inserted. Null until a pending insertion is made */
  from: DrawCollection | null;
  /** An insertion that is made when the pointer starts moving, or on release */
  insert: { segment: VertexRef; position: Position } | null;
  /** The vertex under the pointer (the active marker follows it) */
  grabbed: VertexRef | null;
  startLngLat: { lng: number; lat: number };
  /** The pointer has moved past the click tolerance (until then nothing moves, so a click records nothing) */
  moved: boolean;
  /** Alt is held: no snapping for now */
  alt: boolean;
  /** Shift is held (pressed after the press): joins on release, as joinOnSnap does */
  shift: boolean;
  /** Where the last frame snapped: the moving vertex (in `from`) and where it went */
  snap: { from: VertexRef; candidate: SnapCandidate } | null;
  /** The moving vertices that can snap when no vertex is grabbed (made on the first such frame) */
  vertices: { ref: VertexRef; position: Position }[] | null;
  /** The last pointer position (client px), to apply again when Alt is pressed or released */
  client: ScreenPoint | null;
  /** When it does not move, the press is a click and the click handler selects (edges and shape insides) */
  clickThrough: boolean;
  /** Finds where what moves crosses its own shape; made when the drag starts moving */
  watch: CrossingWatch | null;
};
/** `toggle`: Shift was held on the press, so one that does not move toggles what is hit (without, it is a click) */
type BoxSelect = GestureBase & { type: "box"; current: ScreenPoint | null; toggle: boolean };
/** Dragging a blade (`split` mode): one of its vertices (it snaps), or the whole blade by an edge (`vertex` null) */
type BladeDrag = GestureBase & {
  type: "blade";
  blade: number;
  vertex: number | null;
  /** The blades when the drag started */
  start: readonly Position[][];
  startLngLat: { lng: number; lat: number };
  moved: boolean;
  alt: boolean;
};
type Gesture = MoveDrag | BoxSelect | BladeDrag;

/** The pieces of a split shown: waiting for a choice (`ask`) or being picked (`pick`), and what waits for the answer */
type Picking = {
  cuts: SplitCut[];
  /** The ways offered while it waits for a choice (`splitAs: "ask"`), and its `state.splitChoice`; null while the pieces are picked */
  options: readonly SplitChoice[] | null;
  choice: DrawState["splitChoice"];
  kept: boolean[][];
  /** Per cut, its pieces from the largest to the smallest (indexes), and which of them Tab keeps now (0: all) */
  ranks: number[][];
  cycle: number;
  /** All the pieces can be kept (`geometryTypes`): Tab goes through all of them */
  all: boolean;
  state: DrawState["picking"] & {};
  /** The features being split (hidden from the shape layers meanwhile) */
  hidden: Set<FeatureId>;
  /** The line pieces, to find the one under the pointer (ids `${cut}/${piece}`) */
  lines: SegmentIndex;
  /** The markers of the pieces (kept or not, polygons and lines), made again when a piece is clicked */
  shown: [HandleKind, "MultiPolygon" | "MultiLineString", unknown][];
  resolve: (r: { way: SplitChoice; cuts: SplitCut[] } | null) => void;
};

/** The markers of the pieces being picked: the kept and the dropped ones, polygons and lines apart */
function PickShown(p: Picking): Picking["shown"] {
  const shown: Picking["shown"] = [];
  for (const [kind, kept, type, multi] of [
    ["pickKeep", true, "Polygon", "MultiPolygon"],
    ["pickKeepLine", true, "LineString", "MultiLineString"],
    ["pickDrop", false, "Polygon", "MultiPolygon"],
    ["pickDropLine", false, "LineString", "MultiLineString"],
  ] as const) {
    // While it waits for a choice, every piece is shown as kept
    const coordinates = p.cuts.flatMap((c, i) =>
      c.pieces.filter((piece, j) => piece.type === type && (p.options !== null || p.kept[i]![j]) === kept).map((piece) => piece.coordinates),
    );
    if (coordinates.length > 0) shown.push([kind, multi, coordinates]);
  }
  return shown;
}

/** The arrow keys, as a direction on screen */
const ARROWS: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

/** Ids of the markers in the handles source (stable, so updateData replaces only what changed) */
const HANDLE_IDS = {
  segment: 1,
  vertex: 2,
  midpoint: 3,
  hover: 4,
  active: 5,
  box: 6,
  sketch: 7,
  sketchVertex: 8,
  snapLine: 9,
  snapEdge: 10,
  snapVertex: 11,
  intersectionLine: 12,
  intersectionPoint: 13,
  snapJoin: 14,
  blade: 15,
  bladeVertex: 16,
  pickKeep: 17,
  pickKeepLine: 18,
  pickDrop: 19,
  pickDropLine: 20,
  linkedVertex: 21,
} as const;
type HandleKind = keyof typeof HANDLE_IDS;

/** The move action for what moves (see DrawAction) */
function MoveActionOf(items: Selection): MoveAction {
  if (items.some((s) => s.kind === "feature" || s.kind === "part" || s.kind === "ring")) return "moveFeature";
  return items.some((s) => s.kind === "segment") ? "moveSegment" : "moveVertices";
}

function CheckHistoryLimit(n: number): number {
  if (!(typeof n === "number" && (Number.isInteger(n) || n === Infinity) && n >= 0)) throw new RangeError(`historyLimit must be a non-negative integer: ${n}`);
  return n;
}

/** Whether a key event is undo (Cmd / Ctrl + Z) or redo (Shift + Cmd / Ctrl + Z, Ctrl + Y) */
function HistoryKey(e: KeyboardEvent): "undo" | "redo" | null {
  if (!(e.metaKey || e.ctrlKey) || e.altKey) return null;
  const key = e.key.toLowerCase();
  if (key === "z") return e.shiftKey ? "redo" : "undo";
  return key === "y" && !e.shiftKey ? "redo" : null;
}

function CheckSplitAs(splitAs: DrawSplitAs): DrawSplitAs {
  if (splitAs !== "features" && splitAs !== "multi" && splitAs !== "pick" && splitAs !== "ask")
    throw new RangeError(`splitAs must be "ask", "features", "multi" or "pick": ${String(splitAs)}`);
  return splitAs;
}

const EDITABLE_TYPES: readonly EditableType[] = ["Point", "MultiPoint", "LineString", "MultiLineString", "Polygon", "MultiPolygon"];

function CheckGeometryTypes(types: readonly EditableType[] | null | undefined): ReadonlySet<EditableType> | null {
  if (types == null) return null;
  const wrong = types.find((t) => !EDITABLE_TYPES.includes(t));
  if (wrong !== undefined) throw new RangeError(`geometryTypes must be editable geometry types (${EDITABLE_TYPES.join(", ")}): ${String(wrong)}`);
  return new Set(types);
}

/** The type of shape each drawing mode makes */
const MODE_TYPE: Record<DrawingMode, EditableType | null> = { point: "Point", line: "LineString", polygon: "Polygon", rectangle: "Polygon", circle: "Polygon", split: null };
const ALL_MODES: readonly DrawMode[] = ["static", "select", "point", "line", "polygon", "rectangle", "circle", "split"];

/** Lines or polygons can be cut into pieces that fit (a piece keeps its type: one piece of each is always placeable) */
const CanCut = (allowed: ReadonlySet<EditableType> | null) => CanHold("LineString", allowed) || CanHold("Polygon", allowed);

/** The modes offered with these allowed types (see `state.modes`) */
function ModesFor(allowed: ReadonlySet<EditableType> | null): readonly DrawMode[] {
  if (!allowed) return ALL_MODES;
  return ALL_MODES.filter((m) => !IsDrawingMode(m) || (m === "split" ? CanCut(allowed) : CanHold(MODE_TYPE[m]!, allowed)));
}

const IsThenable = <T>(v: unknown): v is PromiseLike<T> => typeof (v as { then?: unknown } | null)?.then === "function";

/** The blades as lines of a collection (ids: their indexes), for the hit indexes */
const BladeCollection = (blades: readonly Position[][]): DrawCollection => ({
  type: "FeatureCollection",
  features: blades.map((coordinates, id) => ({ type: "Feature", id, properties: {}, geometry: { type: "LineString", coordinates } })),
});

function CheckSelfIntersection(mode: SelfIntersectionMode): SelfIntersectionMode {
  if (mode !== "refuse" && mode !== "allow") throw new RangeError(`selfIntersection must be "refuse" or "allow": ${String(mode)}`);
  return mode;
}

function CheckHitTolerance(px: number): number {
  if (!(typeof px === "number" && Number.isFinite(px) && px >= 0)) throw new RangeError(`hitTolerance must be a non-negative number: ${px}`);
  return px;
}

function IsStyleNotLoaded(e: unknown): boolean {
  return e instanceof Error && /style is not done loading/i.test(e.message);
}

const DEFAULT_CIRCLE_STEPS = 64;

function CheckCircleSteps(steps: number): number {
  if (!(Number.isInteger(steps) && steps >= 3 && steps <= 1024)) throw new RangeError(`circleSteps must be an integer from 3 to 1024: ${steps}`);
  return steps;
}

function ItemOf(hit: DrawHit): SelectionItem {
  if (hit.kind === "feature") return { kind: "feature", featureId: hit.featureId, path: [] };
  return { kind: hit.kind === "midpoint" ? "segment" : hit.kind, featureId: hit.featureId, path: hit.path };
}

/** The rectangle with corners `a` and `b`, along longitude and latitude (an open ring; AddShape closes and turns it) */
function RectangleRing(a: Position, b: Position): Position[] {
  const [w, e] = a[0]! <= b[0]! ? [a[0]!, b[0]!] : [b[0]!, a[0]!];
  const [s, n] = a[1]! <= b[1]! ? [a[1]!, b[1]!] : [b[1]!, a[1]!];
  return [
    [w, s],
    [e, s],
    [e, n],
    [w, n],
  ];
}

/**
 * The circle around `center` through `through`, as `steps` vertices at that distance on the ground (an open ring;
 * AddShape closes and turns it)
 */
function CircleRing(center: Position, through: Position, steps: number): Position[] {
  const ring = circle(center, distance(center, through), { steps }).geometry.coordinates[0]!;
  return ring.slice(0, -1);
}

/** The ring of a rectangle or a circle being drawn, from its two points */
const TwoPointRing = (mode: "rectangle" | "circle", a: Position, b: Position, circleSteps: number) => (mode === "rectangle" ? RectangleRing(a, b) : CircleRing(a, b, circleSteps));

/** The geometry of a shape being drawn with these points */
function SketchGeometry(mode: Sketch["mode"], points: readonly Position[], circleSteps: number): DrawnGeometry {
  if (mode === "line" || mode === "split") return { type: "LineString", coordinates: points.slice() };
  if (mode === "polygon") return { type: "Polygon", coordinates: [points.slice()] };
  return { type: "Polygon", coordinates: [points.length < 2 ? points.slice() : TwoPointRing(mode, points[0]!, points[1]!, circleSteps)] };
}

/** How a shape being drawn is shown: up to the pointer, a polygon once it has three positions */
function SketchShape(sketch: Sketch, circleSteps: number): Feature["geometry"] | null {
  const all = sketch.cursor ? [...sketch.points, sketch.cursor] : sketch.points.slice();
  if (sketch.mode === "rectangle" || sketch.mode === "circle") {
    if (all.length < 2) return null;
    const ring = TwoPointRing(sketch.mode, all[0]!, all[1]!, circleSteps);
    return { type: "Polygon", coordinates: [[...ring, ring[0]!]] };
  }
  if (all.length < 2) return null;
  if (sketch.mode === "line" || sketch.mode === "split" || all.length < 3) return { type: "LineString", coordinates: all };
  return { type: "Polygon", coordinates: [[...all, all[0]!]] };
}

const KeyOf = (ref: VertexRef) => `${String(ref.featureId)}:${ref.path.join(",")}`;

/** The idPrefixes in use per map: two draws with the same prefix would share (and fight over) the same layers */
const PrefixesInUse = new WeakMap<MapLibreMap, Set<string>>();

/**
 * Creates a draw on the map. The layers are added now, or as soon as the style has loaded.
 * Throws when another live draw on the same map uses the same `idPrefix`
 */
export function CreateDraw(map: MapLibreMap, options: DrawOptions = {}): Draw {
  return new DrawController(map, options);
}

class DrawController implements Draw {
  readonly idPrefix: string;
  private readonly precision: number;
  private hitTolerance: number;
  private styles: DrawStyles;
  private mode: DrawMode;
  private keyboard: boolean;
  private readonly historyLimit: number;
  private readonly beforeClearHistory: DrawOptions["beforeClearHistory"];
  private readonly createId: DrawOptions["createId"];
  private snapProviders: readonly SnapProvider[];
  private snapping: boolean;
  private selfIntersection: SelfIntersectionMode;
  private joinOnSnap: boolean;
  private boxSelect: boolean;
  private linked: boolean;
  private editShapes: boolean;
  private circleSteps: number;
  private splitAs: DrawSplitAs;
  private readonly beforeSplit: DrawOptions["beforeSplit"];
  /** `geometryTypes` as a set (null: any), the array as given for `state`, and the modes offered with them */
  private allowed: ReadonlySet<EditableType> | null;
  private geometryTypes: readonly EditableType[] | null;
  private modes: readonly DrawMode[];
  private readonly events = new Emitter<DrawEvents>();

  private value: DrawCollection = { type: "FeatureCollection", features: [] };
  /** The `base` as given (drawn as it is), and in the form the snap indexes take */
  private baseInput: GeoJsonInput | null = null;
  private base: DrawCollection = { type: "FeatureCollection", features: [] };
  private shape: InputShape = { type: "FeatureCollection" };
  private selection: Selection = [];
  private history: History = { past: [], future: [] };
  private lastFinish: LastFinish | null = null;
  private nudging: Nudge | null = null;
  private sketch: Sketch | null = null;
  /** The blades drawn in `split` mode, and their hit indexes (built when first needed for these blades) */
  private blades: readonly Position[][] = [];
  private bladeIndex: { blades: readonly Position[][]; vertices: VertexIndex; segments: SegmentIndex } | null = null;
  private picking: Picking | null = null;
  /** The last click in a drawing mode (the second click of a double click places nothing in `point` / `rectangle` / `circle`) */
  private lastDrawClick: { time: number; point: ScreenPoint } | null = null;
  private state: DrawState;
  /**
   * The output handed out for each value (getValue / events), so it can be recognised when it comes back, and the
   * same object is handed out again. Per value (not only the current one): `finish.before` must be the very object
   * the controller holds, even after a drag handed out other values in between. Reset when the shape changes
   */
  private outputs = new WeakMap<DrawCollection, GeoJsonInput>();

  private readonly renderIds = new RenderIds();
  /** Vertex and midpoint indexes of the active features, rebuilt only when the value or the set of active features changes */
  private vertexIndex: { value: DrawCollection; key: string; index: VertexIndex } | null = null;
  private midpointIndex: { value: DrawCollection; key: string; index: MidpointIndex } | null = null;
  private activeCache: { selection: Selection; ids: Set<FeatureId>; key: string } | null = null;
  private abilityCache: { value: DrawCollection; selection: Selection; can: Abilities } | null = null;
  /** Segment index of all features, rebuilt when the value changes */
  private segmentIndex: { value: DrawCollection; index: SegmentIndex } | null = null;
  /** All vertices (for the selection rectangle), built when a rectangle is first dragged for this value */
  private allVertices: { value: DrawCollection; index: VertexIndex } | null = null;
  private markers: { value: DrawCollection; selection: Selection; markers: ReturnType<typeof SelectionMarkers> } | null = null;
  private baseSource: unknown = null;
  private shapesSource: unknown = null;
  private handlesSource: unknown = null;
  /** The markers in the handles source by id, with the coordinates they were made from; null: set it all again */
  private handlesShown: Map<number, { coordinates: unknown; feature: Feature }> | null = null;
  private ensuring = false;
  private gesture: Gesture | null = null;
  private suppressClick = false;
  /** The press dropped a split's choice: the click (or right click) that follows it is not one */
  private dropClick = false;
  private hoverFrame: number | null = null;
  private hoverPoint: ScreenPoint | null = null;
  /** Cmd / Ctrl was held at the last hover (an edge then inserts a vertex) */
  private hoverInsert = false;
  /** Alt was held at the last hover, or pressed since (no snapping) */
  private hoverAlt = false;
  /** Shift was held at the last hover, or pressed since (a line started on a line's end draws it on) */
  private hoverShift = false;
  /** Where what is dragged or moved with the arrow keys crosses its own shape (shown in red), and its key */
  private crossings: { crossings: Crossings; key: string } | null = null;
  /** Where the shape being drawn crosses itself, for that sketch object */
  private sketchCrossings: { sketch: Sketch; crossings: Crossings } | null = null;
  /** The validator's issues per feature object (features are never changed in place) */
  private readonly issueCache = new WeakMap<DrawFeature, Issue[]>();
  /** Where the pointer snaps to now (its marker is shown), whether releasing there would join, and its key */
  private snapped: { candidate: SnapCandidate; join: boolean; key: string } | null = null;
  /** The vertex or midpoint marker under the pointer / being dragged, and the key of the hovered one */
  private active: { position: Position; key: string } | null = null;
  /** The edge under the pointer, and its key */
  private hovered: { line: Position[]; key: string } | null = null;
  /** The vertex under the pointer (in `select` mode), for the linked marker */
  private hoverVertex: SelectionItem | null = null;
  /** The positions of the vertices linked to the selection (cached by value and selection) */
  private linkedMarkers: { value: DrawCollection; selection: Selection; positions: Position[] } | null = null;
  /** The linked marker's positions last drawn */
  private linkedShown: Position[] = [];
  private box: ScreenRect | null = null;
  /**
   * The clicks in a row at about the same place, and the selection before the first of them. The browser sends two
   * clicks before a double click, and they change the selection; the double click goes up from what was before them
   */
  private clicks: { time: number; point: ScreenPoint; before: Selection } | null = null;
  private cursorSet = false;
  private isDestroyed = false;
  /** An operation is being worked out (operateLater) */
  private busy = false;
  /** When the last one was done (performance.now()): input events made before it were queued while it worked */
  private busyEnd = -Infinity;

  constructor(
    readonly map: MapLibreMap,
    options: DrawOptions,
  ) {
    // Its style and canvas are gone: nothing could be drawn, and the first call on the style would throw something obscure
    if (map._removed) throw new Error("kazamap-draw: the map has been removed (map.remove()); create the draw on a map that is in use");
    this.idPrefix = options.idPrefix ?? "kzd";
    const prefixes = PrefixesInUse.get(map) ?? new Set<string>();
    if (prefixes.has(this.idPrefix)) throw new Error(`kazamap-draw: another draw on this map already uses idPrefix "${this.idPrefix}"`);
    this.precision = CheckPrecision(options.precision ?? DEFAULT_PRECISION);
    this.hitTolerance = CheckHitTolerance(options.hitTolerance ?? DEFAULT_HIT_TOLERANCE);
    this.styles = MergeStyles(options.styles);
    this.mode = options.mode ?? "select";
    this.keyboard = options.keyboard ?? true;
    this.historyLimit = CheckHistoryLimit(options.historyLimit ?? DEFAULT_HISTORY_LIMIT);
    this.beforeClearHistory = options.beforeClearHistory;
    this.createId = options.createId;
    this.snapProviders = options.snap ?? [SelfSnap(), BaseSnap()];
    this.snapping = options.snapping ?? true;
    this.selfIntersection = CheckSelfIntersection(options.selfIntersection ?? "refuse");
    this.joinOnSnap = options.joinOnSnap ?? false;
    this.boxSelect = options.boxSelect ?? false;
    this.linked = options.linked ?? true;
    this.editShapes = options.editShapes ?? true;
    this.circleSteps = CheckCircleSteps(options.circleSteps ?? DEFAULT_CIRCLE_STEPS);
    this.splitAs = CheckSplitAs(options.splitAs ?? "ask");
    this.beforeSplit = options.beforeSplit;
    this.allowed = CheckGeometryTypes(options.geometryTypes);
    this.geometryTypes = this.allowed && [...this.allowed];
    this.modes = ModesFor(this.allowed);
    if (!this.modes.includes(this.mode)) this.mode = "select";
    if (options.value !== undefined) {
      const r = ToCollection(options.value, { precision: this.precision });
      if (!r.ok) throw new DrawInputError(r.reason, r.detail);
      this.value = r.value.value;
      this.shape = r.value.shape;
      this.outputs.set(this.value, options.value);
    }
    if (options.base != null) {
      const r = SnapCollection(options.base);
      if (!r.ok) throw new DrawInputError(r.reason, r.detail, "base");
      this.baseInput = options.base;
      this.base = r.value;
    }
    this.state = this.makeState();

    prefixes.add(this.idPrefix);
    PrefixesInUse.set(map, prefixes);
    map.on("styledata", this.onStyleData);
    map.on("mousedown", this.onMouseDown);
    map.on("mousemove", this.onMouseMove);
    map.on("mouseout", this.onMouseOut);
    map.on("click", this.onClick);
    map.on("dblclick", this.onDblClick);
    map.on("contextmenu", this.onContextMenu);
    map.on("zoomend", this.onZoomEnd);
    // Capture: before MapLibre's keyboard handler on the same element, so arrow keys that move the selection do not pan
    map.getCanvasContainer().addEventListener("keydown", this.onKey, true);
    map.getCanvasContainer().addEventListener("keyup", this.onKeyUp, true);
    map.getCanvasContainer().addEventListener("focusout", this.onFocusOut);
    try {
      this.ensureLayers();
    } catch (e) {
      if (!IsStyleNotLoaded(e)) {
        this.destroy();
        throw e;
      }
      // The style is still loading: `styledata` adds the layers once it has
    }
  }

  get destroyed(): boolean {
    return this.isDestroyed;
  }

  // ---- events and state ----

  on<K extends keyof DrawEvents>(type: K, listener: (event: DrawEvents[K]) => void): () => void {
    return this.events.on(type, listener);
  }

  off<K extends keyof DrawEvents>(type: K, listener: (event: DrawEvents[K]) => void): void {
    this.events.off(type, listener);
  }

  getState(): DrawState {
    return this.state;
  }

  private makeState(): DrawState {
    // The `can*` flags tell whether the call would do something now: none while an operation is worked out or the
    // pieces of a split are picked (they are refused then)
    const blocked = this.busy || this.picking !== null;
    const can = this.abilities();
    return Object.freeze({
      mode: this.mode,
      selection: this.selection,
      canUndo: !blocked && (this.history.past.length > 0 || this.nudging !== null || this.sketch !== null || this.blades.length > 0),
      canRedo: !blocked && this.history.future.length > 0 && this.nudging === null && this.sketch === null,
      dragging: this.gesture?.type === "move" || this.nudging !== null,
      sketchPoints: this.sketch?.points.length ?? 0,
      canDelete: !blocked && this.selection.some((s) => s.kind !== "segment"),
      snapping: this.snapping,
      joinOnSnap: this.joinOnSnap,
      boxSelect: this.boxSelect,
      linked: this.linked,
      editShapes: this.editShapes,
      canJoin: !blocked && can.canJoin,
      canUnion: !blocked && can.canUnion,
      canSubtract: !blocked && can.canSubtract,
      canSplit: !blocked && can.canSplit,
      splitAs: this.splitAs,
      geometryTypes: this.geometryTypes,
      modes: this.modes,
      blades: this.blades.length,
      splitChoice: this.picking?.choice ?? null,
      picking: this.picking && !this.picking.options ? this.picking.state : null,
      busy: this.busy,
    });
  }

  private updateState(): void {
    const next = this.makeState();
    const prev = this.state;
    if (
      next.mode === prev.mode &&
      next.selection === prev.selection &&
      next.canUndo === prev.canUndo &&
      next.canRedo === prev.canRedo &&
      next.dragging === prev.dragging &&
      next.sketchPoints === prev.sketchPoints &&
      next.canDelete === prev.canDelete &&
      next.snapping === prev.snapping &&
      next.joinOnSnap === prev.joinOnSnap &&
      next.boxSelect === prev.boxSelect &&
      next.linked === prev.linked &&
      next.editShapes === prev.editShapes &&
      next.canJoin === prev.canJoin &&
      next.canUnion === prev.canUnion &&
      next.canSubtract === prev.canSubtract &&
      next.canSplit === prev.canSplit &&
      next.splitAs === prev.splitAs &&
      next.geometryTypes === prev.geometryTypes &&
      next.modes === prev.modes &&
      next.blades === prev.blades &&
      next.splitChoice === prev.splitChoice &&
      next.picking === prev.picking &&
      next.busy === prev.busy
    ) {
      return;
    }
    this.state = next;
    this.events.emit("state", next);
  }

  private reject(action: RejectAction, reason: RejectReason, detail?: unknown): void {
    this.events.emit("reject", { action, reason, detail });
  }

  private assertAlive(): void {
    if (this.isDestroyed) throw new Error("kazamap-draw: this draw has been destroyed");
  }

  // ---- value ----

  getValue(): GeoJsonInput {
    return this.outputOf(this.value);
  }

  private outputOf(value: DrawCollection): GeoJsonInput {
    const cached = this.outputs.get(value);
    if (cached) return cached;
    const r = FromCollection(value, this.shape);
    // The operations that change the number of features (drawing, deleting) refuse beforehand when the value was
    // given as a single Geometry / Feature
    if (!r.ok) throw new Error(`kazamap-draw: internal error, the value cannot be returned in its input shape (${r.reason})`);
    this.outputs.set(value, r.value);
    return r.value;
  }

  getBase(): GeoJsonInput | null {
    return this.baseInput;
  }

  setBase(input: GeoJsonInput | null): SetBaseResult {
    this.assertAlive();
    if (input === this.baseInput) return { ok: true, value: { changed: false } };
    let base: DrawCollection = { type: "FeatureCollection", features: [] };
    if (input !== null) {
      const r = SnapCollection(input);
      if (!r.ok) {
        this.reject("setBase", r.reason, r.detail);
        return r;
      }
      base = r.value;
    }
    this.baseInput = input;
    this.base = base;
    if (this.layersReady()) this.renderBase();
    this.resnap();
    return { ok: true, value: { changed: true } };
  }

  setValue(input: GeoJsonInput, options: SetValueOptions = {}): SetValueResult {
    this.assertAlive();
    const unchanged: SetValueResult = { ok: true, value: { changed: false, issues: [] } };
    if (this.outputs.get(this.value) === input) return unchanged;
    const last = this.lastFinish;
    if (last && input === last.before) {
      // The controller passed back the value from before the last operation: it refused it
      this.cancelGesture();
      this.nudging = null;
      this.lastFinish = null;
      this.history = last.history;
      const prev = this.value;
      this.applyValue(last.snapshot.value);
      this.selection = this.validSelection(last.snapshot.selection);
      this.afterSelectionChange();
      this.updateState();
      return { ok: true, value: { changed: true, issues: this.changedIssues(prev) } };
    }
    const r = ToCollection(input, { precision: this.precision });
    if (!r.ok) {
      this.reject("setValue", r.reason, r.detail);
      return r;
    }
    if (SameJson(r.value.value, this.value)) {
      // The same content as a new object: keep everything, and hand out this object from now on
      this.setShape(r.value.shape);
      this.outputs.set(this.value, input);
      return unchanged;
    }
    this.cancelGesture();
    this.nudging = null;
    const { past, future } = this.history;
    const keep =
      options.keepHistory === true ||
      (past.length + future.length > 0 && this.beforeClearHistory?.({ value: input, previous: this.getValue(), undoCount: past.length, redoCount: future.length }) === false);
    this.lastFinish = null;
    this.value = r.value.value;
    this.setShape(r.value.shape);
    this.outputs.set(this.value, input);
    if (!keep) this.history = { past: [], future: [] };
    this.selection = this.validSelection(this.selection);
    this.renderIds.retain(this.value);
    this.renderAll();
    this.afterSelectionChange();
    this.updateState();
    return { ok: true, value: { changed: true, issues: this.value.features.flatMap(this.validate) } };
  }

  private setShape(shape: InputShape): void {
    if (SameJson(shape, this.shape)) return;
    this.shape = shape;
    this.outputs = new WeakMap();
  }

  /** The validity issues of the features that are not the same objects as in `prev` (the ones an operation changed) */
  private changedIssues(prev: DrawCollection): Issue[] {
    const before = new Map(prev.features.map((f) => [f.id, f]));
    return this.value.features.filter((f) => before.get(f.id) !== f).flatMap(this.validate);
  }

  /** ValidateFeature (cached per feature object), and whether its type is allowed (`geometryTypes`) */
  private readonly validate = (f: DrawFeature): Issue[] => {
    let issues = this.issueCache.get(f);
    if (!issues) this.issueCache.set(f, (issues = ValidateFeature(f)));
    return this.allowed && !this.allowed.has(f.geometry.type) ? [...issues, { kind: "type-not-allowed", featureId: f.id, path: [] }] : issues;
  };

  /** The self-intersections a change from `before` to `after` would make, when they are refused (otherwise none) */
  private refusedCrossings(before: DrawCollection, after: DrawCollection): Issue[] {
    return this.selfIntersection === "refuse" && before !== after ? NewSelfIntersections(before, after, this.validate) : [];
  }

  /** Shows (or hides) where what moves crosses its own shape. Drawn with the next renderHandles */
  private setCrossings(crossings: Crossings | null): void {
    const key = crossings && crossings.points.length > 0 ? JSON.stringify(crossings) : "";
    if (key !== (this.crossings?.key ?? "")) this.crossings = key ? { crossings: crossings!, key } : null;
  }

  /** The items of a selection that still exist in the current value */
  private validSelection(selection: Selection): Selection {
    const index = IndexFeatures(this.value);
    const kept = selection.filter((item) => ResolveItem(this.value, index, item).ok);
    return this.shapesOnly(kept.length === selection.length ? selection : kept);
  }

  /** With `editShapes` off, what is selected is the whole shapes the items are in (the same array when it is already) */
  private shapesOnly(selection: Selection): Selection {
    if (this.editShapes || selection.every((s) => s.kind === "feature")) return selection;
    return AddItems(
      [],
      selection.map((s): SelectionItem => ({ kind: "feature", featureId: s.featureId, path: [] })),
    );
  }

  // ---- selection ----

  getSelection(): Selection {
    return this.selection;
  }

  setSelection(selection: Selection): Result<Selection, EditReason> {
    this.assertAlive();
    const index = IndexFeatures(this.value);
    for (const item of selection) {
      const r = ResolveItem(this.value, index, item);
      if (!r.ok) {
        this.reject("setSelection", r.reason, r.detail);
        return r;
      }
    }
    this.select(selection.slice());
    return { ok: true, value: this.selection };
  }

  private select(selection: Selection): void {
    selection = this.shapesOnly(selection);
    if (selection === this.selection || (selection.length === 0 && this.selection.length === 0)) return;
    this.endNudge(); // the moves so far belong to the old selection
    this.selection = selection;
    this.afterSelectionChange();
    this.updateState();
  }

  private selectedRenderIds(): SelectedRenderIds {
    const ids = (set: Set<FeatureId>) => [...set].map((id) => this.renderIds.get(id));
    return {
      whole: ids(WholeFeatureIds(this.selection)),
      // The vertices of active shapes are shown only where they can be dragged
      active: this.editShapes ? ids(ActiveFeatureIds(this.selection)) : [],
      hidden: ids(this.picking?.hidden ?? new Set()),
    };
  }

  /** Points the selection layers at the selection, and redraws the markers */
  private afterSelectionChange(): void {
    if (!this.gesture) this.active = null;
    this.hovered = null;
    this.hoverVertex = null;
    this.renderHandles();
    if (!this.layersReady()) return;
    for (const [layer, filter] of SelectionFilters(this.idPrefix, this.selectedRenderIds())) this.map.setFilter(layer, filter);
  }

  /** The active features, and a key that is the same for the same set (cached per selection) */
  private activeFeatures(): { ids: Set<FeatureId>; key: string } {
    if (this.activeCache?.selection !== this.selection) {
      const ids = ActiveFeatureIds(this.selection);
      this.activeCache = {
        selection: this.selection,
        ids,
        key: [...ids]
          .map((id) => `${typeof id}:${String(id)}`)
          .sort()
          .join("\n"),
      };
    }
    return this.activeCache;
  }

  /** The vertex index of the active features (cached) */
  private vertices(): VertexIndex {
    const { ids, key } = this.activeFeatures();
    if (this.vertexIndex?.value !== this.value || this.vertexIndex.key !== key) {
      this.vertexIndex = { value: this.value, key, index: new VertexIndex(this.value, ids) };
    }
    return this.vertexIndex.index;
  }

  /** The midpoint index of the active features (cached) */
  private midpoints(): MidpointIndex {
    const { ids, key } = this.activeFeatures();
    if (this.midpointIndex?.value !== this.value || this.midpointIndex.key !== key) {
      this.midpointIndex = { value: this.value, key, index: new MidpointIndex(this.value, ids) };
    }
    return this.midpointIndex.index;
  }

  /** Midpoints are shown on edges at least this long (Web Mercator units): twice the hit tolerance on screen */
  private midpointMinLength(): number {
    return (2 * Math.max(this.hitTolerance, 1)) / WorldSize(this.map.getZoom());
  }

  /** The segment index of all features (cached) */
  private segments(): SegmentIndex {
    if (this.segmentIndex?.value !== this.value) this.segmentIndex = { value: this.value, index: new SegmentIndex(this.value) };
    return this.segmentIndex.index;
  }

  hitTest(point: ScreenPoint): DrawHit | null {
    if (this.mode === "static" || this.isDestroyed) return null;
    if (!this.editShapes) return this.pickShape(point); // shapes only: there is no vertex or edge to take
    const t = this.hitTolerance;
    const vertex = this.vertices().nearest(this.map, point, t);
    const midpoint = this.midpoints().nearest(this.map, point, t, this.midpointMinLength());
    const near = midpoint && (!vertex || midpoint.distance < vertex.distance) ? midpoint : vertex;
    return near ?? this.segments().nearest(this.map, point, t) ?? this.pickShape(point);
  }

  /** The topmost shape drawn within the tolerance of a point (MapLibre's queryRenderedFeatures on our layers) */
  private pickShape(point: ScreenPoint): DrawHit | null {
    if (!this.layersReady()) return null;
    const t = this.hitTolerance;
    const hits = this.map.queryRenderedFeatures(
      [
        [point.x - t, point.y - t],
        [point.x + t, point.y + t],
      ],
      { layers: PickableLayerIds(this.idPrefix) },
    );
    for (const h of hits) {
      const id = typeof h.id === "number" ? this.renderIds.feature(h.id) : undefined;
      if (id !== undefined) return { kind: "feature", featureId: id };
    }
    return null;
  }

  // ---- options ----

  setMode(mode: DrawMode): void {
    this.assertAlive();
    if (mode === this.mode) return;
    if (!this.modes.includes(mode)) {
      this.reject("setMode", "type-not-allowed", { mode });
      return;
    }
    this.endNudge();
    this.cancelGesture();
    this.endPick()?.resolve(null); // a split waiting for a choice or a pick: nothing is cut
    if (this.mode === "split") {
      // Blades do not cut on their own: leaving the mode drops them, and the one being drawn
      this.sketch = null;
      this.blades = [];
    } else this.endSketch();
    this.mode = mode;
    if (mode === "static") this.select([]);
    this.hoverPoint = null;
    this.setHovered(null);
    this.setActive(null);
    this.setSnapped(null);
    this.setCursor(IsDrawingMode(mode) ? "crosshair" : null);
    this.renderHandles(); // midpoints are shown only in `select`
    this.updateState();
  }

  setStyles(styles: DrawStylesInput): void {
    this.assertAlive();
    const prev = this.styles;
    this.styles = MergeStyles(styles);
    if (!this.layersReady()) return;
    for (const [role, layer] of Object.entries(LayerIds(this.idPrefix)) as [keyof DrawStyles, string][]) {
      const before = prev[role] as Record<string, unknown>;
      const after = this.styles[role] as Record<string, unknown>;
      // A property left out of the new styles goes back to its default (undefined resets it)
      for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
        if (before[key] !== after[key]) this.map.setPaintProperty(layer, key as never, after[key] as never);
      }
    }
  }

  setHitTolerance(px: number): void {
    this.assertAlive();
    this.hitTolerance = CheckHitTolerance(px);
    this.renderHandles(); // which midpoints are shown depends on it
  }

  setKeyboard(enabled: boolean): void {
    this.assertAlive();
    this.keyboard = enabled;
  }

  setSnapping(enabled: boolean): void {
    this.assertAlive();
    if (enabled === this.snapping) return;
    this.snapping = enabled;
    this.resnap();
    this.updateState();
  }

  setSnap(providers: readonly SnapProvider[]): void {
    this.assertAlive();
    this.snapProviders = providers.slice();
    this.resnap();
  }

  setSelfIntersection(mode: SelfIntersectionMode): void {
    this.assertAlive();
    this.selfIntersection = CheckSelfIntersection(mode);
  }

  setSplitAs(splitAs: DrawSplitAs): void {
    this.assertAlive();
    this.splitAs = CheckSplitAs(splitAs);
    this.updateState();
  }

  setGeometryTypes(types: readonly EditableType[] | null): void {
    this.assertAlive();
    const allowed = CheckGeometryTypes(types);
    if (allowed === this.allowed || (allowed && this.allowed && allowed.size === this.allowed.size && [...allowed].every((t) => this.allowed!.has(t)))) return;
    this.allowed = allowed;
    this.geometryTypes = allowed && [...allowed];
    this.modes = ModesFor(allowed);
    this.abilityCache = null;
    if (!this.modes.includes(this.mode)) this.setMode("select");
    this.updateState();
  }

  setJoinOnSnap(enabled: boolean): void {
    this.assertAlive();
    if (enabled === this.joinOnSnap) return;
    this.joinOnSnap = enabled;
    this.resnap();
    this.updateState();
  }

  setBoxSelect(enabled: boolean): void {
    this.assertAlive();
    if (enabled === this.boxSelect) return;
    this.boxSelect = enabled;
    this.updateState();
  }

  setLinked(enabled: boolean): void {
    this.assertAlive();
    if (enabled === this.linked) return;
    this.linked = enabled;
    this.renderHandles(); // the linked markers
    this.updateState();
  }

  setEditShapes(enabled: boolean): void {
    this.assertAlive();
    if (enabled === this.editShapes) return;
    this.editShapes = enabled;
    if (!enabled) {
      this.endNudge();
      if (this.gesture?.type === "move") this.cancelGesture();
      this.setHovered(null);
      this.setActive(null);
      this.select(this.selection);
    }
    this.afterSelectionChange();
    this.updateState();
  }

  setCircleSteps(steps: number): void {
    this.assertAlive();
    const next = CheckCircleSteps(steps);
    if (next === this.circleSteps) return;
    this.circleSteps = next;
    this.sketchCrossings = null;
    this.renderHandles();
  }

  // ---- snapping ----

  /**
   * Where a point snaps to: the best candidate of the providers (PickSnap), or null when snapping is off or Alt is
   * held. `moving` (in `value`) is left out
   */
  private snapAt(point: ScreenPoint, value: DrawCollection, moving: Selection, alt: boolean): SnapCandidate | null {
    if (!this.snapping || alt || this.snapProviders.length === 0) return null;
    const ll = this.map.unproject([point.x, point.y]);
    const ctx = { map: this.map, point, lngLat: [ll.lng, ll.lat], tolerance: this.hitTolerance, value, base: this.base, moving };
    return PickSnap(this.snapProviders.map((p) => p(ctx)));
  }

  /**
   * Shows (or hides) where the pointer snaps to; `join`: releasing there would join (the join marker). Drawn with the
   * next renderHandles, or now when `render`
   */
  private setSnapped(candidate: SnapCandidate | null, render = true, join = false): void {
    const key = candidate ? `${candidate.kind}:${candidate.coordinate.join(",")}:${candidate.segment?.flat().join(",") ?? ""}:${join}` : "";
    if (key === (this.snapped?.key ?? "")) return;
    this.snapped = candidate ? { candidate, join, key } : null;
    if (render) this.renderHandles();
  }

  /** Joining on snap is asked for: by the option, or by Shift held */
  private joinArmed(shift: boolean): boolean {
    return shift || this.joinOnSnap;
  }

  /** How the vertex `from` (in `value`) would join with what it snapped to (ConnectionOf); null: it would not */
  private connectionOf(value: DrawCollection, from: VertexRef, candidate: SnapCandidate): Connection | null {
    return candidate.source === "self" && candidate.ref ? ConnectionOf(value, from, { kind: candidate.kind, ref: candidate.ref }) : null;
  }

  /** Applies a change of the snapping (on / off, the providers, Alt) to what is going on: a drag or the drawing pointer */
  private resnap(): void {
    const g = this.gesture;
    if (g?.type === "move") {
      if (g.client && g.moved) {
        g.pending ??= g.client;
        g.frame ??= requestAnimationFrame(() => this.gestureFrame());
      }
      return;
    }
    if (IsDrawingMode(this.mode) && this.hoverPoint) this.hoverFrame ??= requestAnimationFrame(() => this.hover());
    else this.setSnapped(null);
  }

  // ---- operations (each is one entry in the history and one `finish`) ----

  moveSelection(delta: readonly [number, number]): OperationResult {
    this.assertAlive();
    return this.operate(MoveActionOf(this.selection), () => {
      if (this.selection.length === 0) return { ok: false, reason: "nothing-selected" };
      // The linked vertices move along; the selection stays what it was
      const r = Move(this.value, this.withLinked(this.value, this.selection), delta, { precision: this.precision });
      return r.ok ? { ok: true, value: { value: r.value.value, selection: this.selection } } : r;
    });
  }

  insertVertex(segment: VertexRef, position: Position): OperationResult {
    this.assertAlive();
    return this.operate("insertVertex", () => {
      const r = InsertVertex(this.value, this.selection, segment, position, { precision: this.precision });
      return r.ok ? { ok: true, value: { value: r.value.value, selection: [{ kind: "vertex", ...r.value.vertex }] } } : r;
    });
  }

  deleteVertices(): OperationResult {
    this.assertAlive();
    return this.operate("deleteVertices", () => {
      const vertices = this.selection.filter((s) => s.kind === "vertex");
      if (vertices.length === 0) return { ok: false, reason: this.selection.length === 0 ? "nothing-selected" : "no-vertices-selected" };
      return DeleteVertices(this.value, this.selection, vertices);
    });
  }

  deleteSelection(): OperationResult {
    this.assertAlive();
    const items = this.selection.filter((s) => s.kind === "feature" || s.kind === "part" || s.kind === "ring");
    if (items.length === 0) return this.deleteVertices();
    return this.operate("delete", () => {
      const r = DeleteItems(this.value, this.selection, items, { allowRemoveFeature: this.shape.type === "FeatureCollection" });
      return r.ok ? { ok: true, value: { value: r.value.value, selection: r.value.selection, action: r.value.removedFeatures ? "deleteFeatures" : "deleteParts" } } : r;
    });
  }

  addShape(geometry: DrawnGeometry): OperationResult {
    this.assertAlive();
    return this.operate("draw", () => {
      // The target is the feature the selection is in; with a single Geometry / Feature value, its only feature
      const single = this.shape.type !== "FeatureCollection";
      const active = this.activeFeatures().ids;
      // With `editShapes` off a shape is never added to one that is there (a single value then takes nothing)
      const target = !this.editShapes ? undefined : active.size === 1 ? [...active][0] : single ? this.value.features[0]?.id : undefined;
      const r = AddShape(this.value, geometry, { precision: this.precision, target, allowNewFeature: !single, createId: this.createId });
      return r.ok ? { ok: true, value: { value: r.value.value, selection: r.value.selection, action: PLACEMENT_ACTION[r.value.placement] } } : r;
    });
  }

  joinLines(options: JoinLinesOptions = {}): Promise<OperationResult> {
    this.assertAlive();
    const trim = options.trim ?? JOIN_TRIM_FACTOR * this.hitTolerance;
    const merge = options.merge ?? this.hitTolerance;
    return this.operateLater("joinLines", () => {
      const m = this.metersPerPixel();
      return JoinLines(this.value, this.selection, this.selection, { precision: this.precision, trim: trim * m, merge: merge * m });
    });
  }

  unionPolygons(): Promise<OperationResult> {
    this.assertAlive();
    return this.operateLater("unionPolygons", () => UnionPolygons(this.value, this.selection, this.selection, { precision: this.precision }));
  }

  subtractPolygons(): Promise<OperationResult> {
    this.assertAlive();
    return this.operateLater("subtractPolygons", () => SubtractPolygons(this.value, this.selection, this.selection, { precision: this.precision }));
  }

  /**
   * An operation that can take a while (it blocks the page while it runs): `state.busy` and the `progress` cursor are
   * shown first (after the next paint), then it runs on the value and selection of that moment. Input made while it
   * ran is dropped (inputBlocked). Nothing selected is refused at once
   */
  private operateLater(action: DrawAction, edit: () => Result<Snapshot & { action?: DrawAction }, OperationReason>): Promise<OperationResult> {
    if (this.selection.length === 0) return Promise.resolve(this.operate(action, () => ({ ok: false, reason: "nothing-selected" })));
    return this.workOut(action, () => this.operate(action, edit, true));
  }

  /** Runs `work` after the next paint, with `state.busy` and the `progress` cursor meanwhile (see operateLater) */
  private async workOut<T extends Result<unknown, OperationReason>>(action: DrawAction, work: () => T): Promise<T | { ok: false; reason: "busy" | "destroyed" }> {
    this.endNudge();
    if (this.gesture || this.busy || this.picking) {
      this.reject(action, "busy");
      return { ok: false, reason: "busy" };
    }
    this.busy = true;
    this.updateState();
    this.setCursor("progress");
    await NextPaint();
    if (this.isDestroyed) return { ok: false, reason: "destroyed" };
    try {
      return work();
    } finally {
      this.busy = false;
      this.busyEnd = performance.now();
      this.setCursor(IsDrawingMode(this.mode) ? "crosshair" : null);
      this.updateState();
    }
  }

  splitSelection(): Promise<SplitOperationResult> {
    this.assertAlive();
    if (this.selection.length === 0) return Promise.resolve(this.operate("split", () => ({ ok: false, reason: "nothing-selected" })));
    return this.split(() => SplitByShapes(this.value, this.selection, { precision: this.precision }));
  }

  splitWithBlades(): Promise<SplitOperationResult> {
    this.assertAlive();
    if (this.sketch?.mode === "split") {
      const r = this.finishSketch();
      if (!r.ok) return Promise.resolve(r);
    }
    if (this.blades.length === 0) return Promise.resolve(this.operate("split", () => ({ ok: false, reason: "no-blade" })));
    const blades = this.blades;
    return this.split(
      () => {
        // The selected shapes, or else every line and polygon (the ones no blade crosses are left as they are)
        const items: Selection =
          this.selection.length > 0
            ? this.selection
            : this.value.features.filter((f) => f.geometry.type !== "Point" && f.geometry.type !== "MultiPoint").map((f) => ({ kind: "feature", featureId: f.id, path: [] }));
        return SplitShapes(
          this.value,
          items,
          this.blades.map((coordinates) => ({ type: "LineString", coordinates })),
          { precision: this.precision },
        );
      },
      () => {
        if (this.blades === blades) this.setBlades([]);
      },
    );
  }

  clearBlades(): boolean {
    this.assertAlive();
    if (this.blades.length === 0 || this.busy || this.picking) return false;
    this.setBlades([]);
    return true;
  }

  private setBlades(blades: readonly Position[][]): void {
    this.blades = blades;
    this.renderHandles();
    this.updateState();
  }

  /**
   * A split: the pieces worked out (busy meanwhile), then the way to keep them chosen (`splitAs: "ask"`) and the pieces
   * picked (`pick`), placed in the value, and asked about (`beforeSplit`), then made as one operation. `done` runs when
   * it is made
   */
  private async split(work: () => SplitResult, done?: () => void): Promise<SplitOperationResult> {
    const action = "split";
    const worked = await this.workOut(action, work);
    if (!worked.ok) {
      if (worked.reason !== "busy" && worked.reason !== "destroyed") this.reject(action, worked.reason, "detail" in worked ? worked.detail : undefined);
      return worked;
    }
    const base = this.value;
    let cuts = worked.value;
    let way: SplitChoice;
    if (this.splitAs === "ask") {
      const options = this.splitOptions(cuts);
      if (options.length === 0) {
        const refused = this.placeSplit(cuts, "multi");
        return this.refuseSplit(refused.ok ? "type-not-allowed" : refused.reason, refused.ok ? undefined : refused.detail);
      }
      way = options[0]!;
      if (options.length > 1) {
        const chosen = await this.showPieces(cuts, options);
        if (this.isDestroyed) return { ok: false, reason: "destroyed" };
        if (!chosen) return { ok: false, reason: "cancelled" };
        ({ way, cuts } = chosen);
      } else if (way === "pick") {
        const picked = await this.showPieces(cuts, null);
        if (this.isDestroyed) return { ok: false, reason: "destroyed" };
        if (!picked) return { ok: false, reason: "cancelled" };
        cuts = picked.cuts;
      }
    } else {
      way = this.splitAs;
      if (way === "pick") {
        const picked = await this.showPieces(cuts, null);
        if (this.isDestroyed) return { ok: false, reason: "destroyed" };
        if (!picked) return { ok: false, reason: "cancelled" };
        cuts = picked.cuts;
      }
    }
    if (cuts.every((c) => c.pieces.length === 0)) return this.refuseSplit("empty-result");
    if (this.value !== base) return this.refuseSplit("value-changed");
    const placed = this.placeSplit(cuts, way === "pick" ? "multi" : way);
    if (!placed.ok) return this.refuseSplit(placed.reason, placed.detail);
    let next: Snapshot = placed.value;
    let replaced = false;
    if (this.beforeSplit) {
      const asked = this.beforeSplit({ cuts, splitAs: way, before: this.getValue(), after: this.outputOf(next.value) });
      const answer = IsThenable<BeforeSplitAnswer>(asked) ? await asked : asked;
      if (this.isDestroyed) return { ok: false, reason: "destroyed" };
      if (this.value !== base) return this.refuseSplit("value-changed");
      if (answer === false) return { ok: false, reason: "cancelled" };
      if (answer !== true && answer != null) {
        const r = ToCollection(answer, { precision: this.precision });
        if (!r.ok) return this.refuseSplit(r.reason, r.detail);
        if (!FromCollection(r.value.value, this.shape).ok) return this.refuseSplit("not-single-feature");
        const index = IndexFeatures(r.value.value);
        next = { value: r.value.value, selection: next.selection.filter((item) => ResolveItem(r.value.value, index, item).ok) };
        replaced = true;
      }
    }
    // A value `beforeSplit` gave is the caller's own: taken as setValue takes it, whatever its types
    const r = this.operate(action, () => ({ ok: true, value: next }), false, replaced);
    if (r.ok) done?.();
    return r;
  }

  private refuseSplit(reason: OperationReason | InputReason, detail?: unknown): SplitOperationResult {
    this.reject("split", reason, detail);
    return { ok: false, reason, detail };
  }

  /** The pieces placed in the current value one way (PlaceSplit), held to `geometryTypes` */
  private placeSplit(cuts: readonly SplitCut[], as: SplitAs): Result<Snapshot, PlaceSplitReason | "type-not-allowed"> {
    const placed = PlaceSplit(this.value, this.selection, cuts, { as, allowNewFeature: this.shape.type === "FeatureCollection", createId: this.createId });
    return placed.ok ? FitTypes(this.value, placed.value, this.allowed) : placed;
  }

  /**
   * The ways to keep the pieces that fit (`splitAs: "ask"`), in their order: all of them as parts (`multi`), as features
   * of their own (`features`), or some of them (`pick`: when one piece of each part cut fits, as it keeps its type).
   * New features are not made here (an id that counts), so `features` is tried with ids of its own
   */
  private splitOptions(cuts: readonly SplitCut[]): SplitChoice[] {
    const options: SplitChoice[] = [];
    if (this.placeSplit(cuts, "multi").ok) options.push("multi");
    if (this.shape.type === "FeatureCollection") {
      let n = 0;
      const placed = PlaceSplit(this.value, this.selection, cuts, { as: "features", createId: () => `kzd:piece:${n++}` });
      if (placed.ok && FitTypes(this.value, placed.value, this.allowed).ok) options.push("features");
    }
    const one = cuts.map((c) => ({ ...c, pieces: c.pieces.slice(0, 1) }));
    if (this.placeSplit(one, "multi").ok) options.push("pick");
    return options;
  }

  /**
   * Shows the pieces of a split: waiting for a choice among `options`, or (null) to pick from. Resolved with the way
   * and the pieces (the ones picked), or null when cancelled
   */
  private showPieces(cuts: SplitCut[], options: readonly SplitChoice[] | null): Promise<{ way: SplitChoice; cuts: SplitCut[] } | null> {
    const count = cuts.reduce((n, c) => n + c.pieces.length, 0);
    const lines: DrawCollection = {
      type: "FeatureCollection",
      features: cuts.flatMap((c, i) =>
        c.pieces.flatMap((piece, j) => (piece.type === "LineString" ? [{ type: "Feature" as const, id: `${i}/${j}`, properties: {}, geometry: piece }] : [])),
      ),
    };
    // From the largest piece to the smallest: area for polygons, length for lines
    const ranks = cuts.map((c) => {
      const sizes = c.pieces.map((piece) => (piece.type === "Polygon" ? area(piece) : length({ type: "Feature", properties: {}, geometry: piece })));
      return sizes.map((_, j) => j).sort((a, b) => sizes[b]! - sizes[a]! || a - b);
    });
    return new Promise((resolve) => {
      this.picking = {
        cuts,
        options,
        choice: options && { pieces: count, options },
        kept: cuts.map((c) => c.pieces.map(() => true)),
        ranks,
        cycle: 0,
        all: this.placeSplit(cuts, "multi").ok,
        state: { pieces: count, kept: count, refused: null },
        hidden: new Set(cuts.map((c) => c.featureId)),
        lines: new SegmentIndex(lines),
        shown: [],
        resolve,
      };
      if (!options) this.keepRank(this.picking, 1);
      this.picking.shown = PickShown(this.picking);
      this.afterSelectionChange(); // hides the shapes being split
      this.updateState();
    });
  }

  /** Keeps the pieces of a rank (Tab): 0 all of them, 1 the largest of each part cut, 2 the next… */
  private keepRank(p: Picking, rank: number): void {
    p.cycle = rank;
    p.kept = p.ranks.map((order) => {
      const keep = rank === 0 ? null : order[Math.min(rank, order.length) - 1];
      return order.map((_, j) => keep === null || j === keep);
    });
    this.pickChanged(p);
  }

  /** The pieces kept changed: the count, and whether they can be kept (`state.picking.refused`) */
  private pickChanged(p: Picking): void {
    const kept = p.kept.flat().filter(Boolean).length;
    let refused: { reason: OperationReason; detail?: unknown } | null = null;
    if (kept === 0) refused = { reason: "empty-result" };
    else {
      const r = this.placeSplit(this.keptCuts(p), "multi");
      if (!r.ok) refused = { reason: r.reason, detail: r.detail };
    }
    p.state = { pieces: p.state.pieces, kept, refused };
    p.shown = PickShown(p);
  }

  private keptCuts(p: Picking): SplitCut[] {
    return p.cuts.map((c, i) => ({ ...c, pieces: c.pieces.filter((_, j) => p.kept[i]![j]) }));
  }

  chooseSplit(way: SplitChoice): boolean {
    this.assertAlive();
    const p = this.picking;
    if (!p?.options?.includes(way)) return false;
    if (way !== "pick") {
      this.endPick();
      p.resolve({ way, cuts: p.cuts });
      return true;
    }
    // Picked on the map from here
    p.options = null;
    p.choice = null;
    this.keepRank(p, 1);
    this.renderHandles();
    this.updateState();
    return true;
  }

  cancelSplit(): boolean {
    this.assertAlive();
    if (!this.picking?.options) return false;
    this.endPick()?.resolve(null);
    return true;
  }

  confirmPick(): boolean {
    this.assertAlive();
    const p = this.picking;
    if (!p || p.options) return false;
    const refused = p.state.refused;
    if (refused) {
      this.reject("split", refused.reason, refused.detail);
      return false;
    }
    this.endPick();
    p.resolve({ way: "pick", cuts: this.keptCuts(p) });
    return true;
  }

  cancelPick(): boolean {
    this.assertAlive();
    if (!this.picking || this.picking.options) return false;
    this.endPick()?.resolve(null);
    return true;
  }

  cyclePick(): boolean {
    this.assertAlive();
    const p = this.picking;
    if (!p || p.options) return false;
    const most = Math.max(0, ...p.ranks.map((r) => r.length));
    const next = p.cycle >= most ? (p.all ? 0 : 1) : p.cycle + 1;
    this.keepRank(p, next);
    this.renderHandles();
    this.updateState();
    return true;
  }

  private endPick(): Picking | null {
    const p = this.picking;
    if (!p) return null;
    this.picking = null;
    this.afterSelectionChange();
    this.setCursor(IsDrawingMode(this.mode) ? "crosshair" : null);
    this.updateState();
    return p;
  }

  /** The piece under a screen point while picking: a line within `hitTolerance`, else the polygon it is in */
  private pieceAt(point: ScreenPoint): [number, number] | null {
    const p = this.picking;
    if (!p || p.options) return null;
    const line = p.lines.nearest(this.map, point, this.hitTolerance);
    if (line) return String(line.featureId).split("/").map(Number) as [number, number];
    const first = p.cuts[0]?.pieces[0];
    const at = this.pointerPosition(point, null, first ? (FirstLng(first) ?? null) : null);
    for (const [i, c] of p.cuts.entries()) {
      for (const [j, piece] of c.pieces.entries()) if (piece.type === "Polygon" && booleanPointInPolygon(at, piece)) return [i, j];
    }
    return null;
  }

  private togglePiece(point: ScreenPoint): void {
    const p = this.picking;
    const at = this.pieceAt(point);
    if (!p || !at) return;
    const [i, j] = at;
    p.kept[i]![j] = !p.kept[i]![j];
    this.pickChanged(p);
    this.renderHandles();
    this.updateState();
  }

  /** The blade vertex or edge under a screen point (vertices first), with the blades' hit indexes */
  private bladeAt(point: ScreenPoint): { blade: number; vertex: number | null; position: Position } | null {
    if (this.blades.length === 0) return null;
    if (this.bladeIndex?.blades !== this.blades) {
      const fc = BladeCollection(this.blades);
      this.bladeIndex = { blades: this.blades, vertices: new VertexIndex(fc), segments: new SegmentIndex(fc) };
    }
    const v = this.bladeIndex.vertices.nearest(this.map, point, this.hitTolerance);
    if (v) return { blade: v.featureId as number, vertex: v.path[0]!, position: v.position };
    const e = this.bladeIndex.segments.nearest(this.map, point, this.hitTolerance);
    return e ? { blade: e.featureId as number, vertex: null, position: e.position } : null;
  }

  /** While an operation is worked out, and for the input events made meanwhile (queued until it was done) */
  private inputBlocked(e: Event | undefined): boolean {
    return this.busy || (e?.timeStamp ?? Infinity) <= this.busyEnd;
  }

  /** Whether the selection has lines to join, polygons to combine, something to subtract (cached per value and selection) */
  private abilities(): Abilities {
    if (this.abilityCache?.value !== this.value || this.abilityCache.selection !== this.selection) {
      const [value, selection] = [this.value, this.selection];
      this.abilityCache = {
        value,
        selection,
        // Joining keeps the types; combining and cutting can fit only when a polygon (a line or polygon) type is allowed
        can: {
          canJoin: CanJoinLines(value, selection),
          canUnion: CanHold("Polygon", this.allowed) && CanUnionPolygons(value, selection),
          canSubtract: CanHold("Polygon", this.allowed) && CanSubtractPolygons(value, selection),
          canSplit: CanCut(this.allowed) && CanSplitByShapes(value, selection),
        },
      };
    }
    return this.abilityCache.can;
  }

  /** How many meters one css px is on screen, at the selection (0 when there is nothing selected) */
  private metersPerPixel(): number {
    const anchor = this.anchor();
    if (!anchor) return 0;
    const p = ProjectNear(this.map, anchor, this.viewLng());
    const ll = this.map.unproject([p.x + 1, p.y]);
    return distance(anchor, [UnwrapLng(ll.lng, anchor[0]!), ll.lat], { units: "meters" });
  }

  // ---- the shape being drawn (line, polygon, rectangle, circle) ----

  finishSketch(): OperationResult {
    this.assertAlive();
    return this.completeSketch(false);
  }

  /** Finishes the shape being drawn; `shift`: Shift was held on the click or key that finishes it (joins, see finishEnd) */
  private completeSketch(shift: boolean): OperationResult {
    const sketch = this.sketch;
    if (!sketch) {
      this.reject("draw", "no-sketch");
      return { ok: false, reason: "no-sketch" };
    }
    if (sketch.mode === "split") return this.finishBlade(sketch);
    // Gone before the operation, so the state in `finish` has no sketch; back when it is refused, to go on with
    this.sketch = null;
    const end = this.finishEnd(sketch, shift);
    const r = sketch.extend || end ? this.connectLine(sketch.points, sketch.extend, end ?? undefined) : this.addShape(SketchGeometry(sketch.mode, sketch.points, this.circleSteps));
    if (!r.ok) this.sketch = sketch;
    this.renderHandles();
    this.updateState();
    return r;
  }

  /** A blade drawn in `split` mode is finished: it waits with the others (too few points → refused, and it stays) */
  private finishBlade(sketch: Sketch): OperationResult {
    const points = sketch.points.filter((p, i, a) => i === 0 || !SamePosition(p, a[i - 1]!));
    if (points.length < 2) {
      const detail = { min: 2, remaining: points.length };
      this.reject("draw", "too-few-vertices", detail);
      return { ok: false, reason: "too-few-vertices", detail };
    }
    this.sketch = null;
    this.setActive(null);
    this.setBlades([...this.blades, points]);
    return { ok: true, value: this.getValue() };
  }

  /**
   * A line drawn from the end of a line (`start`), to the end of one (`end`), or both, as one operation
   * (ConnectDrawnLine): `extendLine` when it draws one line on, `joinLines` when it joins two
   */
  private connectLine(points: readonly Position[], start?: VertexRef, end?: VertexRef): OperationResult {
    return this.operate(start && end ? "joinLines" : "extendLine", () => ConnectDrawnLine(this.value, this.selection, points, { start, end }, { precision: this.precision }));
  }

  /**
   * The end of a line a line being drawn finishes on and joins (see `joinOnSnap`): its last point snapped to it, joining
   * is asked for (the option, or Shift on that click or on the one that finishes), and it is still that end. Null otherwise
   */
  private finishEnd(sketch: Sketch, shift: boolean): VertexRef | null {
    const last = sketch.ends?.[sketch.points.length - 1];
    const point = sketch.points.at(-1);
    if (sketch.mode !== "line" || !last || !point || !this.joinArmed(shift || last.shift) || !IsLineEnd(this.value, last.ref)) return null;
    const at = this.positionOf(last.ref);
    return at && SamePosition(UnwrapPosition(at, point[0]!), point) ? last.ref : null;
  }

  cancelSketch(): boolean {
    this.assertAlive();
    if (!this.sketch) return false;
    this.setSketch(null);
    return true;
  }

  removeSketchPoint(): boolean {
    this.assertAlive();
    const sketch = this.sketch;
    if (!sketch) return false;
    const points = sketch.points.slice(0, -1);
    this.setSketch(points.length > 0 ? { ...sketch, points } : null);
    return true;
  }

  private setSketch(sketch: Sketch | null): void {
    this.sketch = sketch;
    if (!sketch) this.setActive(null);
    this.renderHandles();
    this.updateState();
  }

  /** Leaving a drawing mode: the shape being drawn is finished, or (too few points) dropped with the reason */
  private endSketch(): void {
    if (!this.sketch) return;
    if (!this.finishSketch().ok) this.setSketch(null);
  }

  /**
   * Runs an edit on the current value and records it, or emits `reject` with the reason. What it makes is held to
   * `geometryTypes` (FitTypes), unless `anyTypes` (a value of the caller's own, as setValue takes it)
   */
  private operate(
    action: DrawAction | "draw" | "delete",
    edit: () => Result<Snapshot & { action?: DrawAction }, OperationReason>,
    later = false,
    anyTypes = false,
  ): OperationResult {
    this.endNudge();
    if (this.gesture || this.picking || (this.busy && !later)) {
      this.reject(action, "busy");
      return { ok: false, reason: "busy" };
    }
    const edited = edit();
    const r = edited.ok && !anyTypes ? this.fitTypes(edited.value) : edited;
    if (!r.ok) {
      this.reject(action, r.reason, r.detail);
      return r;
    }
    const issues = this.refusedCrossings(this.value, r.value.value);
    if (issues.length > 0) {
      const refused = { ok: false, reason: "self-intersection", detail: { issues } } as const;
      this.reject(action, refused.reason, refused.detail);
      return refused;
    }
    const before: Snapshot = { value: this.value, selection: this.selection };
    this.applyValue(r.value.value);
    this.selection = this.shapesOnly(r.value.selection);
    this.afterSelectionChange();
    this.commit(r.value.action ?? (action as DrawAction), before);
    return { ok: true, value: this.getValue() };
  }

  /** What an operation made, held to `geometryTypes` (see FitTypes); the action it was named with stays */
  private fitTypes<T extends Snapshot & { action?: DrawAction }>(made: T): Result<T, "type-not-allowed"> {
    const r = FitTypes(this.value, made, this.allowed);
    return r.ok ? { ok: true, value: r.value === made ? made : { ...made, ...r.value } } : r;
  }

  /**
   * Moves the selection by css px on screen (the arrow keys), measured at the selection. Presses while an arrow key
   * is held are one operation, recorded when the keys are released (endNudge)
   */
  private nudge(dx: number, dy: number): void {
    const anchor = this.anchor();
    if (!anchor) return;
    const p = ProjectNear(this.map, anchor, this.viewLng());
    const ll = this.map.unproject([p.x + dx, p.y + dy]);
    let n = this.nudging;
    if (!n) {
      const items = this.withLinked(this.value, this.selection);
      n = this.nudging = {
        base: { value: this.value, selection: this.selection },
        items,
        action: MoveActionOf(this.selection),
        delta: [0, 0],
        watch: this.watch(this.value, items),
      };
    }
    const delta: [number, number] = [n.delta[0] + UnwrapLng(ll.lng, anchor[0]!) - anchor[0]!, n.delta[1] + ll.lat - anchor[1]!];
    // Always from the value before the first press, so rounding does not accumulate
    const r = Move(n.base.value, n.items, delta, { precision: this.precision });
    if (!r.ok) {
      this.endNudge();
      this.reject(n.action, r.reason, r.detail);
      return;
    }
    n.delta = delta;
    this.applyValue(r.value.value);
    this.setCrossings(n.watch?.find(this.value) ?? null);
    this.renderHandles();
    this.updateState();
    this.events.emit("change", { action: n.action, value: this.getValue() });
  }

  /** Records the arrow key moves so far as one operation */
  private endNudge(): void {
    const n = this.nudging;
    if (!n) return;
    this.nudging = null;
    this.setCrossings(null);
    const issues = this.refusedCrossings(n.base.value, this.value);
    if (issues.length > 0) {
      // Refused: back to where the keys started
      this.applyValue(n.base.value);
      this.renderHandles();
      this.updateState();
      this.events.emit("change", { action: n.action, value: this.getValue() });
      this.reject(n.action, "self-intersection", { issues });
      return;
    }
    this.renderHandles();
    if (this.value !== n.base.value) this.commit(n.action, n.base);
    else this.updateState();
  }

  /** `items` and the vertices linked to them, when `linked` is on (the same array when nothing is linked) */
  private withLinked(value: DrawCollection, items: Selection): Selection {
    if (!this.linked) return items;
    const r = LinkedVertices(value, items);
    return r.ok && r.value.length > 0 ? [...items, ...r.value] : items;
  }

  /** Watches what moving `selection` moves in `value` cross its own shape */
  private watch(value: DrawCollection, selection: Selection): CrossingWatch | null {
    const targets = MovingVertices(value, selection);
    return targets.ok ? new CrossingWatch(value, targets.value) : null;
  }

  /** A position in the selection: the first vertex of its first item */
  private anchor(): Position | null {
    const item = this.selection[0];
    if (!item) return null;
    const r = ResolveItem(this.value, IndexFeatures(this.value), item);
    if (!r.ok) return null;
    const ring = ToParts(this.value.features[r.value.featureIndex]!.geometry)[r.value.part]?.[r.value.ring];
    return ring?.[item.kind === "vertex" || item.kind === "segment" ? r.value.index : 0] ?? null;
  }

  // ---- world copies (world.ts): longitudes from the pointer go next to what they work on ----

  /** The longitude at the middle of the screen (the copy of the world in view) */
  private viewLng(): number {
    const r = this.map.getCanvasContainer().getBoundingClientRect();
    return this.map.unproject([r.width / 2, r.height / 2]).lng;
  }

  /**
   * The longitude what is drawn now goes next to: the last point of the shape being drawn, else the selection (a
   * part or a hole goes into it). Null when there is neither
   */
  private drawRef(): number | null {
    const last = this.sketch?.points.at(-1);
    if (last) return last[0]!;
    return this.anchor()?.[0] ?? null;
  }

  /**
   * A position from the pointer: where it snaps to, or else the point under it, with its longitude next to `ref`.
   * Without a reference, a snapped position stays as it is and the point under the pointer is wrapped into ±180 (a
   * shape started on a world copy goes into the value at its place within ±180, and is drawn on every copy)
   */
  private pointerPosition(point: ScreenPoint, snap: SnapCandidate | null, ref: number | null = this.drawRef()): Position {
    if (snap) return ref === null ? snap.coordinate : UnwrapPosition(snap.coordinate, ref);
    const ll = this.map.unproject([point.x, point.y]);
    return [ref === null ? WrapLng(ll.lng) : UnwrapLng(ll.lng, ref), ll.lat];
  }

  // ---- history: a snapshot (value and selection) before each operation ----

  undo(): boolean {
    this.assertAlive();
    if (this.busy || this.picking) return false;
    if (this.sketch) return this.removeSketchPoint();
    if (this.blades.length > 0) {
      this.setBlades(this.blades.slice(0, -1));
      return true;
    }
    return this.travel("undo");
  }

  redo(): boolean {
    this.assertAlive();
    if (this.sketch) return false;
    return this.travel("redo");
  }

  clearHistory(): void {
    this.assertAlive();
    this.endNudge();
    this.history = { past: [], future: [] };
    this.lastFinish = null;
    this.updateState();
  }

  private travel(action: "undo" | "redo"): boolean {
    this.endNudge();
    const prev = this.history;
    const [from, to] = action === "undo" ? [prev.past, prev.future] : [prev.future, prev.past];
    const target = from.at(-1);
    if (this.gesture || this.busy || this.picking || !target) return false;
    const current: Snapshot = { value: this.value, selection: this.selection };
    const rest = from.slice(0, -1);
    const moved = [...to, current];
    this.history = action === "undo" ? { past: rest, future: moved } : { past: moved, future: rest };
    this.applyValue(target.value);
    this.selection = this.validSelection(target.selection);
    this.afterSelectionChange();
    this.finish(action, current, prev);
    return true;
  }

  /** Records an operation that changed the value from `before` */
  private commit(action: DrawAction, before: Snapshot): void {
    const prev = this.history;
    const past = [...prev.past, before];
    this.history = { past: past.length > this.historyLimit ? past.slice(past.length - this.historyLimit) : past, future: [] };
    this.finish(action, before, prev);
  }

  /** Emits `finish`, remembering how to go back if the controller refuses it (setValue with its `before`) */
  private finish(action: DrawAction, before: Snapshot, history: History): void {
    const out = this.outputOf(before.value);
    this.lastFinish = { before: out, snapshot: before, history };
    this.updateState();
    // The drawing pointer's marker was for the value before (a line's end may no longer be one)
    if (IsDrawingMode(this.mode)) this.resnap();
    // A listener may pass `before` back right away (refusing): the state is already up to date for it
    this.events.emit("finish", { action, before: out, after: this.getValue(), issues: this.changedIssues(before.value) });
  }

  // ---- rendering ----

  private layersReady(): boolean {
    return !this.isDestroyed && this.shapesSource !== null && HasAllLayers(this.map, this.idPrefix);
  }

  private source(id: string): GeoJSONSource | undefined {
    return this.map.getSource(id) as GeoJSONSource | undefined;
  }

  /** Adds what is missing, and puts the shapes back into sources that were (re)created */
  private ensureLayers(): void {
    if (this.isDestroyed || this.ensuring) return;
    const baseId = BaseSourceId(this.idPrefix);
    const shapesId = ShapesSourceId(this.idPrefix);
    const handlesId = HandlesSourceId(this.idPrefix);
    if (
      HasAllLayers(this.map, this.idPrefix) &&
      this.source(baseId) === this.baseSource &&
      this.source(shapesId) === this.shapesSource &&
      this.source(handlesId) === this.handlesSource
    ) {
      return;
    }
    this.ensuring = true; // adding fires `styledata` synchronously
    try {
      EnsureLayers(this.map, this.idPrefix, this.styles, this.selectedRenderIds());
      // A source that is a different object was recreated: by us just now, or by a setStyle that carried its spec
      // over (PreserveDrawLayers), whose data may be older than the latest updateData. Either way, set it again
      const base = this.source(baseId);
      if (base !== this.baseSource) {
        this.baseSource = base ?? null;
        this.renderBase();
      }
      const shapes = this.source(shapesId);
      if (shapes !== this.shapesSource) {
        shapes?.setData(RenderCollection(this.value, this.renderIds));
        this.shapesSource = shapes ?? null;
      }
      const handles = this.source(handlesId);
      if (handles !== this.handlesSource) {
        this.handlesSource = handles ?? null;
        this.handlesShown = null;
        this.renderHandles();
      }
      // Layers that survived keep their own filters; the recreated ones got the current selection above
    } finally {
      this.ensuring = false;
    }
  }

  /** Draws the base as it was given (its properties stay, for styles that use them) */
  private renderBase(): void {
    this.source(BaseSourceId(this.idPrefix))?.setData((this.baseInput ?? EMPTY_COLLECTION) as Parameters<GeoJSONSource["setData"]>[0]);
  }

  private renderAll(): void {
    if (!this.layersReady()) return;
    this.source(ShapesSourceId(this.idPrefix))?.setData(RenderCollection(this.value, this.renderIds));
  }

  /** Changes the value and draws only the features that changed */
  private applyValue(next: DrawCollection): void {
    const prev = this.value;
    this.value = next;
    // The diff first: the render ids of the features that are gone are needed to remove them, and retain forgets them
    const diff = this.layersReady() ? RenderDiff(prev, next, this.renderIds) : null;
    this.renderIds.retain(next);
    if (diff && (diff.add?.length ?? 0) + (diff.remove?.length ?? 0) > 0) void this.source(ShapesSourceId(this.idPrefix))?.updateData(diff);
  }

  /**
   * Draws the markers: selected vertices and segments, the hovered edge, midpoints, the active vertex, the selection
   * rectangle. Each kind is one feature under a fixed id, and only the ones whose coordinates changed are sent
   * (updateData), so hovering does not send the midpoints and the selected vertices again
   */
  private renderHandles(): void {
    if (this.isDestroyed || this.map._removed) return;
    const handles = this.handlesSource ? this.source(HandlesSourceId(this.idPrefix)) : undefined;
    if (!handles) return;
    if (this.markers?.value !== this.value || this.markers.selection !== this.selection) {
      this.markers = { value: this.value, selection: this.selection, markers: SelectionMarkers(this.value, this.selection) };
    }
    const { vertices, lines } = this.markers.markers;
    const next: [HandleKind, Feature["geometry"]["type"], unknown][] = [];
    if (lines.length > 0) next.push(["segment", "MultiLineString", lines]);
    if (vertices.length > 0) next.push(["vertex", "MultiPoint", vertices]);
    const linked = this.linkedPositions();
    if (linked.length > 0) next.push(["linkedVertex", "MultiPoint", linked]);
    if (this.hovered) next.push(["hover", "LineString", this.hovered.line]);
    // Midpoints are hidden while something is dragged (they would be in the wrong place)
    const dragging = this.gesture?.type === "move" && this.gesture.moved;
    if (this.mode === "select" && this.editShapes && !dragging && this.selection.length > 0) {
      const midpoints = this.midpoints().visible(this.midpointMinLength());
      if (midpoints.length > 0) next.push(["midpoint", "MultiPoint", midpoints]);
    }
    if (this.active) next.push(["active", "Point", this.active.position]);
    if (this.box) {
      const { minX, minY, maxX, maxY } = this.box;
      const ring = (
        [
          [minX, minY],
          [maxX, minY],
          [maxX, maxY],
          [minX, maxY],
          [minX, minY],
        ] as [number, number][]
      ).map((c) => {
        const ll = this.map.unproject(c);
        return [ll.lng, ll.lat];
      });
      next.push(["box", "Polygon", [ring]]);
    }
    if (this.snapped) {
      const { kind, coordinate, segment } = this.snapped.candidate;
      if (segment) next.push(["snapLine", "LineString", segment]);
      next.push([this.snapped.join ? "snapJoin" : kind === "vertex" ? "snapVertex" : "snapEdge", "Point", coordinate]);
    }
    if (this.sketch) {
      const shape = SketchShape(this.sketch, this.circleSteps);
      if (shape) next.push(["sketch", shape.type, (shape as { coordinates: unknown }).coordinates]);
      next.push(["sketchVertex", "MultiPoint", this.sketch.points]);
    }
    if (this.blades.length > 0) {
      next.push(["blade", "MultiLineString", this.blades]);
      next.push(["bladeVertex", "MultiPoint", this.blades.flat()]);
    }
    for (const [kind, type, coordinates] of this.picking?.shown ?? []) next.push([kind, type, coordinates]);
    const crossings = this.crossings?.crossings ?? this.crossingsOfSketch();
    if (crossings.points.length > 0) {
      next.push(["intersectionLine", "MultiLineString", crossings.segments]);
      next.push(["intersectionPoint", "MultiPoint", crossings.points]);
    }

    const prev = this.handlesShown;
    const shown = new Map<number, { coordinates: unknown; feature: Feature }>();
    const add: Feature[] = [];
    for (const [kind, type, coordinates] of next) {
      const id = HANDLE_IDS[kind];
      const old = prev?.get(id);
      if (old && old.coordinates === coordinates) {
        shown.set(id, old);
        continue;
      }
      const feature = { type: "Feature", id, properties: { kind }, geometry: { type, coordinates } } as Feature;
      shown.set(id, { coordinates, feature });
      add.push(feature);
    }
    this.handlesShown = shown;
    if (!prev) {
      handles.setData({ type: "FeatureCollection", features: [...shown.values()].map((h) => h.feature) });
      return;
    }
    const remove = [...prev.keys()].filter((id) => !shown.has(id));
    if (add.length > 0 || remove.length > 0) void handles.updateData({ add, remove });
  }

  /** Where the shape being drawn (up to the pointer) crosses itself; the same object for the same sketch */
  private crossingsOfSketch(): Crossings {
    const sketch = this.sketch;
    if (!sketch) return NO_CROSSINGS;
    const prev = this.sketchCrossings;
    if (prev?.sketch === sketch) return prev.crossings;
    const shape = SketchShape(sketch, this.circleSteps);
    let crossings = NO_CROSSINGS;
    if (shape?.type === "LineString") crossings = PartCrossings([shape.coordinates], false);
    else if (shape?.type === "Polygon") crossings = PartCrossings(shape.coordinates, true);
    // The same points as before: the same object, so the markers are not sent again
    if (prev && JSON.stringify(prev.crossings) === JSON.stringify(crossings)) crossings = prev.crossings;
    this.sketchCrossings = { sketch, crossings };
    return crossings;
  }

  /** Shows the vertex marker under the pointer. `key` names the hovered vertex, so the same one is not set again */
  private setActive(position: Position | null, key = ""): void {
    if (position ? key !== "" && key === this.active?.key : !this.active) return;
    this.active = position ? { position, key } : null;
    this.renderHandles();
  }

  /**
   * Where the vertices that would move along (`linked`) are: those linked to the selection, or while something moves,
   * those moving along with it, and those linked to the vertex under the pointer. One position each (they sit on the
   * position of a vertex that moves)
   */
  private linkedPositions(): Position[] {
    if (!this.linked) return [];
    const g = this.gesture?.type === "move" && this.gesture.moved ? this.gesture : null;
    let positions: Position[];
    if (g || this.nudging) {
      // What moves along now, where it is now (no index of the value is built on every frame)
      const [all, own] = g ? [g.moving, g.items] : [this.nudging!.items, this.nudging!.base.selection];
      positions = this.positionsOf(all.slice(own.length));
    } else {
      if (this.linkedMarkers?.value !== this.value || this.linkedMarkers.selection !== this.selection) {
        const r = LinkedVertices(this.value, this.selection);
        this.linkedMarkers = { value: this.value, selection: this.selection, positions: r.ok ? this.positionsOf(r.value) : [] };
      }
      positions = this.linkedMarkers.positions;
      const hover = this.hoverVertex && LinkedVertices(this.value, [this.hoverVertex]);
      if (hover?.ok && hover.value.length > 0) {
        const p = this.positionOf(this.hoverVertex!);
        if (p) positions = [...positions, p];
      }
    }
    const seen = new Set<string>();
    const out = positions.filter((p) => {
      const key = `${p[0]} ${p[1]}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    // The same array while nothing changed, so the marker is not sent again
    const prev = this.linkedShown;
    if (prev.length === out.length && prev.every((p, i) => SamePosition(p, out[i]!))) return prev;
    return (this.linkedShown = out);
  }

  /** The positions of vertex items in the value (those that are not there are left out) */
  private positionsOf(items: readonly VertexRef[]): Position[] {
    return items.map((item) => this.positionOf(item)).filter((p): p is Position => p !== null);
  }

  /** Shows (or hides) the edge under the pointer */
  private setHovered(hit: SegmentHit | null): void {
    const key = hit ? KeyOf(hit) : "";
    if (key === (this.hovered?.key ?? "")) return;
    const markers = hit ? SelectionMarkers(this.value, [{ kind: "segment", featureId: hit.featureId, path: hit.path }]).lines[0] : undefined;
    this.hovered = markers ? { line: markers, key } : null;
    this.renderHandles();
  }

  private positionOf(ref: VertexRef, value = this.value): Position | null {
    const f = value.features.find((x) => x.id === ref.featureId);
    if (!f) return null;
    const n = NormalizePath(f.geometry.type, ref.path);
    return n ? (ToParts(f.geometry)[n[0]]?.[n[1]]?.[n[2]] ?? null) : null;
  }

  private setCursor(cursor: string | null): void {
    const canvas = this.map.getCanvas();
    if (cursor) {
      canvas.style.cursor = cursor;
      this.cursorSet = true;
    } else if (this.cursorSet) {
      canvas.style.cursor = "";
      this.cursorSet = false;
    }
  }

  // ---- pointer ----

  private readonly onStyleData = (): void => {
    this.ensureLayers();
  };

  /** Which midpoints are shown depends on the zoom */
  private readonly onZoomEnd = (): void => {
    if (this.selection.length > 0) this.renderHandles();
  };

  private readonly onMouseDown = (e: MapMouseEvent): void => {
    this.dropClick = false;
    if (this.picking?.options) {
      // A press on the map while a split waits for a choice: it is dropped (and the press is not a click)
      this.cancelSplit();
      this.dropClick = true;
      return;
    }
    if (this.mode === "line" && e.originalEvent.shiftKey && e.originalEvent.button === 0) {
      // MapLibre's box zoom would take the press and swallow its click: Shift + click draws a line on (joinOnSnap)
      e.preventDefault();
      return;
    }
    if (this.picking) return; // a click picks a piece; a drag pans
    if (this.mode === "split" && !this.sketch && !this.gesture && e.originalEvent.button === 0 && !this.inputBlocked(e.originalEvent)) {
      // A blade's vertex or edge: drag it. A press on a blade only edits it: one that does not move does nothing (no
      // blade is started there, by double clicks either)
      const hit = this.bladeAt(e.point);
      if (!hit) return;
      e.preventDefault();
      this.startGesture(e, {
        type: "blade",
        blade: hit.blade,
        vertex: hit.vertex,
        start: this.blades,
        startLngLat: { lng: e.lngLat.lng, lat: e.lngLat.lat },
        moved: false,
        alt: e.originalEvent.altKey,
      });
      this.setCursor("move");
      return;
    }
    if (this.mode !== "select" || this.gesture || e.originalEvent.button !== 0 || this.inputBlocked(e.originalEvent)) return;
    this.endNudge();
    const oe = e.originalEvent;
    if (oe.shiftKey) {
      // Shift + drag selects with a rectangle; Shift + click toggles (decided on release)
      this.startBox(e, true);
      return;
    }
    if (!this.editShapes) {
      // Nothing is dragged: a press pans the map (or starts a rectangle), Cmd / Ctrl + press does nothing of ours
      if (!(oe.metaKey || oe.ctrlKey)) this.panOrBox(e);
      return;
    }
    const base: Snapshot = { value: this.value, selection: this.selection };
    const move = {
      base,
      from: base.value,
      insert: null,
      grabbed: null,
      startLngLat: { lng: e.lngLat.lng, lat: e.lngLat.lat },
      moved: false,
      selectItems: false,
      clickThrough: false,
      alt: oe.altKey,
      shift: false,
      snap: null,
      vertices: null,
      client: null,
      watch: null,
      moving: [],
    };
    let rest: Omit<MoveDrag, keyof GestureBase>;
    if (oe.metaKey || oe.ctrlKey) {
      // Cmd / Ctrl + press on an edge inserts a vertex there (as pressing a midpoint does)
      const hit = this.segments().nearest(this.map, e.point, this.hitTolerance);
      if (!hit) return;
      rest = { ...move, type: "move", action: "insertVertex", items: [], from: null, insert: { segment: { featureId: hit.featureId, path: hit.path }, position: hit.position } };
    } else {
      // With `boxSelect`, a press that would pan the map selects with a rectangle instead
      const hit = this.hitTest(e.point);
      const f = hit && this.value.features.find((x) => x.id === hit.featureId);
      if (!hit || !f) return this.panOrBox(e);
      const item = ItemOf(hit);
      if (hit.kind === "midpoint") {
        rest = { ...move, type: "move", action: "insertVertex", items: [], from: null, insert: { segment: { featureId: hit.featureId, path: hit.path }, position: hit.position } };
      } else if (hit.kind === "vertex") {
        // The vertex becomes the selection right away (a press on it selects it, as a click would)
        if (!Covers(f, this.selection, item)) this.select([item]);
        const items = this.selection;
        rest = { ...move, type: "move", action: MoveActionOf(items), items, base: { value: this.value, selection: items }, grabbed: hit };
      } else if (hit.kind === "segment") {
        if (!ActiveFeatureIds(this.selection).has(f.id)) return this.panOrBox(e); // an edge of another shape: a click selects it, a drag pans
        const covered = Covers(f, this.selection, item);
        const items = covered ? this.selection : [item];
        rest = { ...move, type: "move", action: MoveActionOf(items), items, selectItems: !covered, clickThrough: true };
      } else {
        // Inside a shape: only one with a ring, part or the whole of it selected moves; any other press pans
        if (!this.selection.some((s) => s.featureId === f.id && (s.kind === "feature" || s.kind === "part" || s.kind === "ring"))) return this.panOrBox(e);
        rest = { ...move, type: "move", action: MoveActionOf(this.selection), items: this.selection, clickThrough: true };
      }
    }
    e.preventDefault(); // stops dragPan / dragRotate for this press (MapLibre's rule; no need to disable them)
    this.startGesture(e, rest);
    if (rest.grabbed) this.setActive(this.positionOf(rest.grabbed), KeyOf(rest.grabbed));
    this.setCursor(rest.insert ? "copy" : "move");
    this.updateState();
  };

  /** A press where nothing is dragged: the map pans, or with `boxSelect` a rectangle selects */
  private panOrBox(e: MapMouseEvent): void {
    if (this.boxSelect) this.startBox(e, false);
  }

  /** Starts selecting with a rectangle (see BoxSelect for `toggle`) */
  private startBox(e: MapMouseEvent, toggle: boolean): void {
    e.preventDefault(); // stops dragPan and MapLibre's box zoom for this press
    this.startGesture(e, { type: "box", current: null, toggle });
    this.setCursor("crosshair");
  }

  private startGesture(e: MapMouseEvent, rest: Omit<MoveDrag, keyof GestureBase> | Omit<BoxSelect, keyof GestureBase> | Omit<BladeDrag, keyof GestureBase>): void {
    const container = this.map.getCanvasContainer();
    const rect = container.getBoundingClientRect();
    this.gesture = {
      startPoint: { x: e.point.x, y: e.point.y },
      startClient: { x: e.originalEvent.clientX, y: e.originalEvent.clientY },
      scale: { x: rect.width / container.offsetWidth || 1, y: rect.height / container.offsetHeight || 1 },
      pending: null,
      frame: null,
      ...rest,
    } as Gesture;
    // On the document, so the gesture goes on when the pointer leaves the map
    const doc = container.ownerDocument;
    doc.addEventListener("mousemove", this.onGestureMove);
    doc.addEventListener("mouseup", this.onGestureEnd);
    doc.addEventListener("keydown", this.onGestureKey);
    doc.addEventListener("keyup", this.onGestureKeyUp);
  }

  private readonly onGestureMove = (e: MouseEvent): void => {
    const g = this.gesture;
    if (!g) return;
    g.pending = { x: e.clientX, y: e.clientY };
    if (g.type === "move") {
      g.client = g.pending;
      g.alt = e.altKey;
      g.shift = e.shiftKey;
    } else if (g.type === "blade") g.alt = e.altKey;
    g.frame ??= requestAnimationFrame(() => this.gestureFrame());
  };

  /** The map point of a client position during a gesture */
  private gesturePoint(g: Gesture, client: ScreenPoint): ScreenPoint {
    return { x: g.startPoint.x + (client.x - g.startClient.x) / g.scale.x, y: g.startPoint.y + (client.y - g.startClient.y) / g.scale.y };
  }

  /** Applies the latest pointer position of the gesture (once per animation frame) */
  private gestureFrame(): void {
    const g = this.gesture;
    if (!g) return;
    g.frame = null;
    const client = g.pending;
    if (!client) return;
    g.pending = null;
    const point = this.gesturePoint(g, client);
    if (g.type === "box") {
      g.current = point;
      const moved = Math.hypot(point.x - g.startPoint.x, point.y - g.startPoint.y) >= CLICK_TOLERANCE;
      this.box = moved
        ? { minX: Math.min(point.x, g.startPoint.x), minY: Math.min(point.y, g.startPoint.y), maxX: Math.max(point.x, g.startPoint.x), maxY: Math.max(point.y, g.startPoint.y) }
        : null;
      this.renderHandles();
      return;
    }
    if (g.type === "blade") {
      this.bladeFrame(g, point);
      return;
    }
    if (!g.moved) {
      if (Math.hypot(point.x - g.startPoint.x, point.y - g.startPoint.y) < CLICK_TOLERANCE) return;
      g.moved = true;
      if (!this.startMove(g)) return;
    }
    const ll = this.map.unproject([point.x, point.y]);
    const delta = this.snapDelta(g, [ll.lng - g.startLngLat.lng, ll.lat - g.startLngLat.lat]);
    // Always from the value at the start of the drag, so rounding does not accumulate
    const r = Move(g.from!, g.moving, delta, { precision: this.precision });
    if (!r.ok) {
      this.cancelGesture();
      this.reject(g.action, r.reason, r.detail);
      return;
    }
    this.applyValue(r.value.value);
    this.setCrossings(g.watch?.find(this.value) ?? null);
    const position = g.grabbed && this.positionOf(g.grabbed);
    this.active = position ? { position, key: "" } : null;
    this.renderHandles();
    this.events.emit("change", { action: g.action, value: this.getValue() });
  }

  /** A blade dragged: its vertex goes where the pointer snaps to, or the whole blade moves with the pointer */
  private bladeFrame(g: BladeDrag, point: ScreenPoint): void {
    if (!g.moved) {
      if (Math.hypot(point.x - g.startPoint.x, point.y - g.startPoint.y) < CLICK_TOLERANCE) return;
      g.moved = true;
    }
    const blade = g.start[g.blade]!;
    let next: Position[];
    if (g.vertex !== null) {
      const snap = this.snapAt(point, this.value, [], g.alt);
      this.setSnapped(snap, false);
      next = blade.slice();
      next[g.vertex] = this.pointerPosition(point, snap, blade[g.vertex]![0]!);
      this.active = { position: next[g.vertex]!, key: "" };
    } else {
      const ll = this.map.unproject([point.x, point.y]);
      const [dx, dy] = [ll.lng - g.startLngLat.lng, ll.lat - g.startLngLat.lat];
      next = blade.map((p) => [p[0]! + dx, p[1]! + dy]);
    }
    const blades = g.start.slice();
    blades[g.blade] = next;
    this.blades = blades;
    this.renderHandles();
  }

  /**
   * The move of a drag, snapped: the grabbed vertex goes where it snaps to (the rest moves with it). Without a grabbed
   * vertex (an edge or a shape is dragged), nothing snaps, unless joining is asked for (joinOnSnap or Shift): then the
   * moving vertex nearest to something snaps (see shapeSnap). Sets the snap marker (drawn by the caller) and `g.snap`
   */
  private snapDelta(g: MoveDrag, delta: [number, number]): [number, number] {
    g.snap = null;
    const armed = this.joinArmed(g.shift);
    let found: { from: VertexRef; start: Position; candidate: SnapCandidate } | null = null;
    const start = g.grabbed && this.positionOf(g.grabbed, g.from!);
    if (g.grabbed && start) {
      // Against the value the drag started from: what moves is left out, and the rest is the same as now
      const candidate = this.snapAt(this.movedPoint(g, start, delta), g.from!, g.moving, g.alt);
      if (candidate) found = { from: g.grabbed, start, candidate };
    } else if (!g.grabbed && armed) {
      found = this.shapeSnap(g, delta);
    }
    this.setSnapped(found?.candidate ?? null, false, !!found && armed && this.connectionOf(g.from!, found.from, found.candidate) !== null);
    if (!found) return delta;
    g.snap = { from: found.from, candidate: found.candidate };
    // The candidate at the copy where the vertex goes (not 360° away from it)
    const to = UnwrapPosition(found.candidate.coordinate, found.start[0]! + delta[0]);
    return [to[0]! - found.start[0]!, to[1]! - found.start[1]!];
  }

  /** Where a position moved by a lng/lat delta is on screen, at the copy of the drag (`g.startLngLat`, the pointer's longitudes) */
  private movedPoint(g: MoveDrag, position: Position, delta: readonly [number, number]): ScreenPoint {
    const p = ProjectNear(this.map, [position[0]! + delta[0], position[1]! + delta[1]], g.startLngLat.lng + delta[0]);
    return { x: p.x, y: p.y };
  }

  /**
   * A shape dragged by an edge or its inside, joining asked for: the best snap of its moving vertices (one that would
   * join first, then a vertex before an edge, then the nearest). Only the vertices on screen are looked up; with more
   * than SHAPE_SNAP_LIMIT moving, none
   */
  private shapeSnap(g: MoveDrag, delta: [number, number]): { from: VertexRef; start: Position; candidate: SnapCandidate } | null {
    if (!this.snapping || g.alt || this.snapProviders.length === 0) return null;
    const vertices = (g.vertices ??= this.movingVertexList(g.from!, g.items));
    const canvas = this.map.getCanvas();
    const [w, h, t] = [canvas.clientWidth, canvas.clientHeight, this.hitTolerance];
    let best: { from: VertexRef; start: Position; candidate: SnapCandidate; join: boolean } | null = null;
    for (const v of vertices) {
      const p = this.movedPoint(g, v.position, delta);
      // Off screen (when the size is known): nothing there to snap to
      if (w > 0 && h > 0 && (p.x < -t || p.y < -t || p.x > w + t || p.y > h + t)) continue;
      const candidate = this.snapAt(p, g.from!, g.moving, false);
      if (!candidate) continue;
      const join = this.connectionOf(g.from!, v.ref, candidate) !== null;
      const better =
        !best ||
        (join && !best.join) ||
        (join === best.join &&
          ((candidate.kind === "vertex" && best.candidate.kind === "edge") || (candidate.kind === best.candidate.kind && candidate.distance < best.candidate.distance)));
      if (better) best = { from: v.ref, start: v.position, candidate, join };
    }
    return best;
  }

  /** The vertices that move when `items` move in `value` (none when there are more than SHAPE_SNAP_LIMIT) */
  private movingVertexList(value: DrawCollection, items: Selection): { ref: VertexRef; position: Position }[] {
    const targets = MovingVertices(value, items);
    if (!targets.ok) return [];
    const out: { ref: VertexRef; position: Position }[] = [];
    for (const { fi, part, ring, indices } of targets.value.values()) {
      const f = value.features[fi]!;
      const coords = ToParts(f.geometry)[part]![ring]!;
      const list = indices === "all" ? Array.from({ length: VertexCount(f.geometry.type, coords) }, (_, i) => i) : [...indices];
      for (const i of list) {
        if (out.length >= SHAPE_SNAP_LIMIT) return [];
        out.push({ ref: { featureId: f.id, path: ExternalPath(f.geometry.type, [part, ring, i]) }, position: coords[i]! });
      }
    }
    return out;
  }

  /**
   * Joining on release (joinOnSnap or Shift; see the option): null for a plain move; otherwise the joined value, or
   * why not (with the action to name in the reject)
   */
  private joinOnRelease(g: MoveDrag): null | { ok: true; value: Snapshot; action: DrawAction } | { ok: false; reason: OperationReason; detail?: unknown; action: DrawAction } {
    if (!this.joinArmed(g.shift)) return null;
    const snap = g.snap;
    const connection = snap ? this.connectionOf(this.value, snap.from, snap.candidate) : null;
    if (!snap || !connection) return g.shift ? { ok: false, reason: "nothing-to-join", action: g.action } : null;
    const action = connection === "junction" ? g.action : CONNECTION_ACTION[connection];
    const target = { kind: snap.candidate.kind, ref: snap.candidate.ref!, position: snap.candidate.coordinate };
    const r = ConnectAt(this.value, this.selection, snap.from, target, { precision: this.precision });
    if (!r.ok) return { ...r, action };
    const fit = this.fitTypes({ value: r.value.value, selection: r.value.selection });
    return fit.ok ? { ok: true, value: fit.value, action } : { ...fit, action };
  }

  /** The drag starts moving: makes a pending insertion and selects what moves. False when that was refused */
  private startMove(g: MoveDrag): boolean {
    if (g.insert && !this.makeInsertion(g)) return false;
    if (g.selectItems) {
      g.selectItems = false;
      this.select(g.items);
    }
    // The linked vertices move with what was pressed for this drag only (the selection stays)
    g.moving = this.withLinked(g.from!, g.items);
    g.watch = this.watch(g.from!, g.moving);
    this.hovered = null;
    this.hoverVertex = null;
    this.renderHandles(); // hides the midpoints
    this.updateState();
    return true;
  }

  /** Inserts the vertex of an insertion gesture; it becomes what moves and the selection */
  private makeInsertion(g: MoveDrag): boolean {
    const r = InsertVertex(g.base.value, g.base.selection, g.insert!.segment, g.insert!.position, { precision: this.precision });
    g.insert = null;
    if (!r.ok) {
      this.cancelGesture();
      this.reject("insertVertex", r.reason, r.detail);
      return false;
    }
    const item: SelectionItem = { kind: "vertex", ...r.value.vertex };
    g.from = r.value.value;
    g.items = [item];
    g.grabbed = r.value.vertex;
    this.applyValue(g.from);
    this.select([item]);
    return true;
  }

  private readonly onGestureEnd = (e?: MouseEvent): void => {
    const g = this.gesture;
    if (!g) return;
    if (g.frame !== null) cancelAnimationFrame(g.frame);
    if (g.type === "blade") {
      this.gestureFrame();
      this.endGesture();
      // Moved or not, the click that follows is not one that places a point (see onMouseDown)
      this.suppressClick = true;
      setTimeout(() => (this.suppressClick = false), 0);
      return;
    }
    if (g.type === "move" && e && e.shiftKey !== g.shift) {
      // Shift is read on release: the last frame snaps for it
      g.shift = e.shiftKey;
      if (g.moved && g.client) g.pending ??= g.client;
    }
    this.gestureFrame();
    if (this.gesture !== g) return; // the last frame was refused
    // A press on a midpoint that did not move is a click on it: insert the vertex there
    if (g.type === "move" && g.insert && !this.makeInsertion(g)) return;
    const box = this.box;
    const join = g.type === "move" && g.moved ? this.joinOnRelease(g) : null;
    const crossings = g.type === "move" ? this.refusedCrossings(g.base.value, join?.ok ? join.value.value : this.value) : [];
    if (crossings.length > 0 || join?.ok === false)
      this.cancelGesture(); // refused: what moved goes back
    else this.endGesture();
    // MapLibre still fires `click` after a press it did not see as a drag. It is ours, unless the press was on an edge
    // or inside a shape and did not move: then it is a click, and the click handler selects (and counts double clicks)
    // (so is a press without Shift that started a rectangle, see `boxSelect`)
    if (!((g.type === "move" && g.clickThrough && !g.moved) || (g.type === "box" && !g.toggle && !box))) {
      this.suppressClick = true;
      setTimeout(() => (this.suppressClick = false), 0);
    }
    if (g.type === "box") {
      if (box) this.select(AddItems(this.selection, this.verticesIn(box)));
      else if (g.toggle) {
        const hit = this.hitTest(g.startPoint);
        if (hit) this.select(ToggleItem(this.selection, ItemOf(hit)));
      }
    } else if (join?.ok === false) {
      this.reject(join.action, join.reason, join.detail);
    } else if (crossings.length > 0) {
      this.reject(join?.action ?? g.action, "self-intersection", { issues: crossings });
    } else if (join) {
      this.applyValue(join.value.value);
      this.selection = join.value.selection;
      this.afterSelectionChange();
      this.commit(join.action, g.base);
    } else if (this.value !== g.base.value) {
      this.commit(g.action, g.base);
    }
  };

  /** The vertices (of all features) inside a screen rectangle, as selection items */
  private verticesIn(rect: ScreenRect): SelectionItem[] {
    if (this.allVertices?.value !== this.value) this.allVertices = { value: this.value, index: new VertexIndex(this.value) };
    return this.allVertices.index.within(this.map, rect).map((v) => ({ kind: "vertex", ...v }));
  }

  /** Keys during a gesture: Esc cancels it; Alt turns snapping off while held; Shift joins on release */
  private readonly onGestureKey = (e: KeyboardEvent): void => {
    if (e.key === "Alt" || e.key === "Shift") this.gestureModifier(e.key, true);
    if (e.key === "Escape" && this.keyboard) this.cancelGesture();
  };

  private readonly onGestureKeyUp = (e: KeyboardEvent): void => {
    if (e.key === "Alt" || e.key === "Shift") this.gestureModifier(e.key, false);
  };

  private gestureModifier(key: "Alt" | "Shift", down: boolean): void {
    const g = this.gesture;
    if (g?.type === "blade") {
      if (key === "Alt") g.alt = down; // from the next move of the pointer
      return;
    }
    if (g?.type !== "move") return;
    const field = key === "Alt" ? "alt" : "shift";
    if (g[field] === down) return;
    g[field] = down;
    this.resnap();
  }

  /** Ends the gesture without applying it (what moved goes back, an inserted vertex goes away) */
  private cancelGesture(): void {
    const g = this.gesture;
    if (!g) return;
    if (g.frame !== null) cancelAnimationFrame(g.frame);
    this.endGesture();
    if (g.type === "blade") {
      this.setBlades(g.start);
      return;
    }
    if (g.type !== "move") return;
    if (this.value !== g.base.value) {
      this.applyValue(g.base.value);
      this.events.emit("change", { action: g.action, value: this.getValue() });
    }
    // An inserted vertex is gone, and what was pressed (not in the selection) is no longer selected
    if (this.selection !== g.base.selection) this.select(this.validSelection(g.base.selection));
    this.renderHandles();
  }

  private endGesture(): void {
    const doc = this.map.getCanvasContainer().ownerDocument;
    doc.removeEventListener("mousemove", this.onGestureMove);
    doc.removeEventListener("mouseup", this.onGestureEnd);
    doc.removeEventListener("keydown", this.onGestureKey);
    doc.removeEventListener("keyup", this.onGestureKeyUp);
    this.gesture = null;
    this.box = null;
    this.active = null;
    this.hovered = null;
    this.hoverVertex = null;
    this.snapped = null;
    this.crossings = null;
    this.renderHandles();
    this.setCursor(null);
    this.updateState();
  }

  private readonly onMouseMove = (e: MapMouseEvent): void => {
    if (this.mode === "static" || this.gesture || this.inputBlocked(e.originalEvent)) return;
    this.hoverPoint = { x: e.point.x, y: e.point.y };
    this.hoverInsert = e.originalEvent.metaKey || e.originalEvent.ctrlKey;
    this.hoverAlt = e.originalEvent.altKey;
    this.hoverShift = e.originalEvent.shiftKey;
    this.hoverFrame ??= requestAnimationFrame(() => this.hover());
  };

  private hover(): void {
    this.hoverFrame = null;
    const point = this.hoverPoint;
    if (!point || this.gesture || this.mode === "static" || this.isDestroyed || this.busy) return;
    if (this.picking) {
      this.setCursor(this.pieceAt(point) ? "pointer" : null);
      return;
    }
    if (IsDrawingMode(this.mode)) {
      this.sketchHover(point);
      return;
    }
    if (this.hoverInsert && this.editShapes) {
      // Cmd / Ctrl: an edge inserts a vertex where the marker is
      const edge = this.segments().nearest(this.map, point, this.hitTolerance);
      this.setHovered(edge);
      this.setActive(edge?.position ?? null, edge ? `insert:${edge.position.join(",")}` : "");
      this.setCursor(edge ? "copy" : null);
      return;
    }
    const hit = this.hitTest(point);
    this.setHovered(hit?.kind === "segment" ? hit : null);
    this.hoverVertex = hit?.kind === "vertex" ? ItemOf(hit) : null;
    if (hit?.kind === "vertex" || hit?.kind === "midpoint") {
      this.setActive(hit.position, `${hit.kind}:${KeyOf(hit)}`);
      this.setCursor(hit.kind === "vertex" ? "move" : "copy");
      return;
    }
    this.setActive(null);
    this.setCursor(hit ? (this.draggable(hit) ? "move" : "pointer") : this.boxSelect ? "crosshair" : null);
  }

  /**
   * Drawing: the shape being drawn follows the pointer (snapped); over a point that finishes it, that point is marked
   * instead
   */
  private sketchHover(point: ScreenPoint): void {
    const sketch = this.sketch;
    if (this.mode === "split" && !sketch) {
      // Over a blade: it can be dragged (its vertex is marked)
      const blade = this.bladeAt(point);
      if (blade) {
        this.setSnapped(null);
        this.setActive(blade.vertex !== null ? blade.position : null, blade.vertex !== null ? `blade:${blade.blade}:${blade.vertex}` : "");
        this.setCursor("move");
        return;
      }
    }
    const close = this.closingPoint(point);
    this.setActive(close, close ? `close:${close.join(",")}` : "");
    this.setCursor(close ? "pointer" : "crosshair");
    const snap = close ? null : this.snapAt(point, this.value, [], this.hoverAlt);
    const join = sketch ? this.finishJoins(sketch, snap, this.hoverShift) : this.extendFrom(snap, this.hoverShift) !== null;
    this.setSnapped(snap, !sketch, join);
    if (!sketch) return;
    this.sketch = { ...sketch, cursor: this.pointerPosition(point, snap) };
    this.renderHandles();
  }

  /**
   * The end of a line a line started at the candidate would draw on: in `line` mode, joining asked for (joinOnSnap or
   * Shift), snapped to the end of one of the draw's lines. Otherwise null
   */
  private extendFrom(candidate: SnapCandidate | null, shift: boolean): VertexRef | null {
    return this.mode === "line" && this.joinArmed(shift) ? this.lineEndAt(candidate) : null;
  }

  /**
   * Whether a line being drawn, finished at the candidate, would join the line whose end it is (the join marker): in
   * `line` mode, joining asked for, a line's end that is not on the line it was started from
   */
  private finishJoins(sketch: Sketch, candidate: SnapCandidate | null, shift: boolean): boolean {
    const end = this.extendFrom(candidate, shift);
    if (!end || sketch.mode !== "line") return false;
    return !sketch.extend || !OnSameLine(this.value, sketch.extend, end);
  }

  /**
   * The point of the shape being drawn that a click at `point` would finish it on: the last one (a line or a
   * polygon), or the first one of a polygon with three points or more. Null when none is within `hitTolerance`
   */
  private closingPoint(point: ScreenPoint): Position | null {
    const sketch = this.sketch;
    if (!sketch || sketch.mode === "rectangle" || sketch.mode === "circle") return null;
    const at = this.map.unproject([point.x, point.y]).lng;
    const near = (p: Position | undefined) => {
      if (!p) return false;
      const q = ProjectNear(this.map, p, at);
      return Math.hypot(q.x - point.x, q.y - point.y) <= this.hitTolerance;
    };
    const last = sketch.points.at(-1);
    if (near(last)) return last!;
    const first = sketch.points[0];
    return sketch.mode === "polygon" && sketch.points.length >= 3 && near(first) ? first! : null;
  }

  /** Whether pressing on an edge or inside a shape drags something (see onMouseDown) */
  private draggable(hit: DrawHit): boolean {
    if (!this.editShapes) return false;
    if (hit.kind === "segment") return ActiveFeatureIds(this.selection).has(hit.featureId);
    return this.selection.some((s) => s.featureId === hit.featureId && (s.kind === "feature" || s.kind === "part" || s.kind === "ring"));
  }

  private readonly onMouseOut = (): void => {
    if (this.gesture) return;
    this.hoverPoint = null;
    if (this.sketch?.cursor) {
      this.sketch = { ...this.sketch, cursor: null };
      this.renderHandles();
    }
    this.setHovered(null);
    this.setActive(null);
    this.setSnapped(null);
    this.setCursor(null);
  };

  private readonly onClick = (e: MapMouseEvent): void => {
    if (this.dropClick) {
      this.dropClick = false;
      return;
    }
    if (this.inputBlocked(e.originalEvent)) return;
    if (this.picking) {
      this.togglePiece(e.point);
      return;
    }
    if (IsDrawingMode(this.mode)) {
      this.drawClick(e);
      return;
    }
    if (this.suppressClick || this.mode !== "select" || this.gesture) return;
    const now = performance.now();
    const c = this.clicks;
    if (c && now - c.time < DOUBLE_CLICK_MS && Math.hypot(e.point.x - c.point.x, e.point.y - c.point.y) <= CLICK_TOLERANCE) c.time = now;
    else this.clicks = { time: now, point: { x: e.point.x, y: e.point.y }, before: this.selection };
    const hit = this.hitTest(e.point);
    if (!hit) {
      this.select([]);
      return;
    }
    const item = ItemOf(hit);
    if (!(this.selection.length === 1 && HasItem(this.selection, item))) this.select([item]);
  };

  /** A click in a drawing mode: places a point, or finishes the shape being drawn */
  private drawClick(e: MapMouseEvent): void {
    const mode = this.mode;
    const now = performance.now();
    const prev = this.lastDrawClick;
    const repeat = prev !== null && now - prev.time < DOUBLE_CLICK_MS && Math.hypot(e.point.x - prev.point.x, e.point.y - prev.point.y) <= CLICK_TOLERANCE;
    this.lastDrawClick = { time: now, point: { x: e.point.x, y: e.point.y } };
    const snap = this.snapAt(e.point, this.value, [], e.originalEvent.altKey);
    const position = this.pointerPosition(e.point, snap);
    if (mode === "point") {
      if (!repeat) this.addShape({ type: "Point", coordinates: position });
      return;
    }
    if (mode === "rectangle" || mode === "circle") {
      if (repeat) return; // the second click of a double click on the first corner (or the centre)
      const sketch = this.sketch;
      if (!sketch) this.setSketch({ mode, points: [position], cursor: null });
      else {
        this.sketch = { ...sketch, points: [sketch.points[0]!, position] };
        // Refused (no area): back to the first corner (or the centre)
        if (!this.finishSketch().ok) this.setSketch(sketch);
      }
      return;
    }
    if (mode !== "line" && mode !== "polygon" && mode !== "split") return;
    if (this.suppressClick) return; // the end of a blade's drag
    if (this.closingPoint(e.point)) {
      this.completeSketch(e.originalEvent.shiftKey);
      return;
    }
    if (!this.sketch && mode === "line" && this.editShapes) {
      // Started on a line's end with joining asked for: draws that line on. Shift elsewhere: nothing to join to
      const extend = this.extendFrom(snap, e.originalEvent.shiftKey);
      if (extend) {
        this.setSketch({ mode, points: [position], cursor: null, extend });
        return;
      }
      if (e.originalEvent.shiftKey) {
        this.reject("draw", "nothing-to-join");
        return;
      }
    }
    const sketch = this.sketch;
    if (!sketch) {
      this.setSketch({ mode, points: [position], cursor: null });
      return;
    }
    // A point on a line's end (`line` mode): finished there, the line joins it (finishEnd)
    const end = mode === "line" ? this.lineEndAt(snap) : null;
    const ends = mode === "line" ? [...sketch.points.map((_, i) => sketch.ends?.[i] ?? null), end && { ref: end, shift: e.originalEvent.shiftKey }] : undefined;
    this.setSketch({ ...sketch, points: [...sketch.points, position], ends });
  }

  /** The end of one of the draw's lines a snap candidate is on (null when it is not one) */
  private lineEndAt(candidate: SnapCandidate | null): VertexRef | null {
    if (!this.editShapes) return null; // a line is not drawn on, nor joined to another
    if (candidate?.source !== "self" || candidate.kind !== "vertex" || !candidate.ref) return null;
    return IsLineEnd(this.value, candidate.ref) ? candidate.ref : null;
  }

  /** A right click: keeps the pieces picked, or cuts with the blades (`split` mode) */
  private readonly onContextMenu = (e: MapMouseEvent): void => {
    if (this.dropClick) {
      // The right press dropped a split's choice: it does not cut again
      this.dropClick = false;
      e.originalEvent.preventDefault();
      return;
    }
    if (this.inputBlocked(e.originalEvent)) return;
    if (this.picking) {
      e.originalEvent.preventDefault();
      this.confirmPick();
    } else if (this.mode === "split" && (this.sketch || this.blades.length > 0)) {
      e.originalEvent.preventDefault();
      void this.splitWithBlades();
    }
  };

  private readonly onDblClick = (e: MapMouseEvent): void => {
    if (this.inputBlocked(e.originalEvent)) {
      e.preventDefault(); // no zoom either: it was meant for the shapes
      return;
    }
    if (IsDrawingMode(this.mode) || this.picking) {
      e.preventDefault(); // its clicks place points, finish the shape or pick pieces: no zoom
      return;
    }
    if (this.mode !== "select" || this.gesture) return;
    const hit = this.hitTest(e.point);
    if (!hit) return; // on nothing, the map zooms as usual
    e.preventDefault(); // stops MapLibre's double click zoom
    const f = this.value.features.find((x) => x.id === hit.featureId);
    if (!f) return;
    const item =
      hit.kind === "feature" ? (PartAt(f, UnwrapPosition([e.lngLat.lng, e.lngLat.lat], FirstLng(f.geometry) ?? e.lngLat.lng)) ?? ItemOf(hit)) : ContainerOf(f, ItemOf(hit));
    // Already selected before this double click's clicks (a second double click on the same ring / part): up to the
    // whole shape
    const before = this.clicks?.before ?? this.selection;
    this.clicks = null;
    const whole: SelectionItem = { kind: "feature", featureId: f.id, path: [] };
    this.select([before.length === 1 && HasItem(before, item) ? whole : item]);
  };

  private readonly onKey = (e: KeyboardEvent): void => {
    if (e.key === "Alt" || e.key === "Shift") this.hoverModifier(e.key, true);
    if (this.inputBlocked(e)) return;
    if (this.keyboard && this.picking?.options) {
      // Waiting for a choice: Enter takes the first way, Esc cuts nothing, and so does any other key but Tab and the
      // modifiers (which goes on to the map: the question is dropped as by a press)
      if (e.key === "Tab" || e.key === "Shift" || e.key === "Alt" || e.key === "Control" || e.key === "Meta") return;
      if (e.key === "Enter" || e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
      }
      if (e.key === "Enter") this.chooseSplit(this.picking.options[0]!);
      else this.cancelSplit();
      return;
    }
    if (this.keyboard && this.picking) {
      // Enter keeps the pieces picked, Esc splits nothing, Tab keeps the next set; other keys do nothing meanwhile (the
      // map's own keys work)
      if (e.key !== "Enter" && e.key !== "Escape" && !(e.key === "Tab" && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Enter") this.confirmPick();
      else if (e.key === "Tab") this.cyclePick();
      else this.cancelPick();
      return;
    }
    if (this.keyboard && IsDrawingMode(this.mode)) {
      this.drawKey(e);
      return;
    }
    if (!this.keyboard || this.mode !== "select" || this.gesture) return; // during a gesture, onGestureKey handles it
    if (e.key === "Escape") {
      this.select([]);
      return;
    }
    const history = HistoryKey(e);
    if (history) {
      e.preventDefault();
      e.stopPropagation();
      if (history === "undo") this.undo();
      else this.redo();
      return;
    }
    if (this.selection.length === 0 || e.altKey || e.ctrlKey || e.metaKey) return; // the map's own keys
    const arrow = ARROWS[e.key];
    if (!arrow && e.key !== "Delete" && e.key !== "Backspace") return;
    if (arrow && !this.editShapes) return; // nothing moves: the map's own keys
    // Ours: the map must not pan (arrows) and the page must not scroll or go back
    e.preventDefault();
    e.stopPropagation();
    if (!arrow) this.deleteSelection();
    else this.nudge(arrow[0] * (e.shiftKey ? 10 : 1), arrow[1] * (e.shiftKey ? 10 : 1));
  };

  /** Keys in a drawing mode: Enter finishes, Backspace / Delete and undo remove the last point, Esc cancels */
  private drawKey(e: KeyboardEvent): void {
    if (e.key === "Escape") {
      if (!this.cancelSketch() && !this.clearBlades()) this.select([]);
      return;
    }
    const history = HistoryKey(e);
    if (history) {
      e.preventDefault();
      e.stopPropagation();
      if (history === "undo") this.undo();
      else this.redo();
      return;
    }
    if (!(this.sketch || this.blades.length > 0) || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key !== "Enter" && e.key !== "Backspace" && e.key !== "Delete") return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Enter") {
      // With no blade being drawn, Enter cuts with the blades
      if (this.sketch) this.completeSketch(e.shiftKey);
      else void this.splitWithBlades();
    } else this.undo(); // the last point, or the last blade
  }

  /** Releasing an arrow key ends the held-keys operation (one `finish` for all the presses) */
  private readonly onKeyUp = (e: KeyboardEvent): void => {
    if (e.key === "Alt" || e.key === "Shift") this.hoverModifier(e.key, false);
    if (this.nudging && ARROWS[e.key]) this.endNudge();
  };

  /**
   * Alt or Shift pressed or released over the map without moving the pointer: the drawing pointer snaps again or
   * stops (Alt), or the marker shows whether a line started there would draw on a line's end (Shift)
   */
  private hoverModifier(key: "Alt" | "Shift", down: boolean): void {
    if (this.gesture) return; // during a gesture, onGestureKey handles it
    if (key === "Alt") {
      if (down === this.hoverAlt) return;
      this.hoverAlt = down;
    } else {
      if (down === this.hoverShift) return;
      this.hoverShift = down;
    }
    this.resnap();
  }

  /** The keyup may never come when the focus leaves the map */
  private readonly onFocusOut = (): void => {
    this.endNudge();
  };

  // ---- teardown ----

  destroy(): void {
    if (this.isDestroyed) return;
    this.nudging = null; // what moved stays; no `finish` from a draw being destroyed
    this.sketch = null; // a shape being drawn is not part of the value
    this.blades = [];
    const picking = this.picking;
    this.picking = null;
    if (this.gesture) {
      if (this.gesture.frame !== null) cancelAnimationFrame(this.gesture.frame);
      this.endGesture();
    }
    if (this.hoverFrame !== null) cancelAnimationFrame(this.hoverFrame);
    this.isDestroyed = true;
    const map = this.map;
    PrefixesInUse.get(map)?.delete(this.idPrefix);
    map.off("styledata", this.onStyleData);
    map.off("mousedown", this.onMouseDown);
    map.off("mousemove", this.onMouseMove);
    map.off("mouseout", this.onMouseOut);
    map.off("click", this.onClick);
    map.off("dblclick", this.onDblClick);
    map.off("contextmenu", this.onContextMenu);
    map.off("zoomend", this.onZoomEnd);
    map.getCanvasContainer().removeEventListener("keydown", this.onKey, true);
    map.getCanvasContainer().removeEventListener("keyup", this.onKeyUp, true);
    map.getCanvasContainer().removeEventListener("focusout", this.onFocusOut);
    // After map.remove() the style is gone along with our layers
    if (!map._removed) {
      this.setCursor(null);
      RemoveLayers(map, this.idPrefix);
    }
    this.events.clear();
    picking?.resolve(null); // the split resolves with `destroyed`
  }
}
