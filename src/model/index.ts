// The core's model: paths, selection, edit operations, rounding, input/output, validation (pure functions; no map)
export type { DrawCollection, DrawFeature, EditableGeometry, EditableType, EditReason, FeatureId, NormalPath, Path, Selection, SelectionItem, VertexRef } from "./types.js";
export { CheckPrecision, DEFAULT_PRECISION, Round, RoundPosition } from "./precision.js";
export { ExternalPath, NormalizePath } from "./path.js";
export { AssignIds, FromCollection, SINGLE_FEATURE_ID, ToCollection, type GeoJsonInput, type InputReason, type InputShape } from "./input.js";
export { DeleteItems, DeleteVertices, InsertVertex, Move, type DeleteItemsOptions, type DeleteItemsReason, type EditOptions, type EditResult } from "./edit.js";
export { LinkedVertices } from "./linked.js";
export { AddShape, type AddOptions, type AddPlacement, type AddReason, type AddResult, type DrawnGeometry } from "./add.js";
export { CanJoinLines, JoinLines, type JoinOptions, type JoinReason, type JoinResult } from "./join.js";
export { CanSubtractPolygons, CanUnionPolygons, SubtractPolygons, UnionPolygons, type PolygonsOptions, type PolygonsReason, type PolygonsResult } from "./polygons.js";
export { Validate, ValidateFeature, type Issue, type IssueKind } from "./validate.js";
// Selection algebra for a UI of one's own; how the pointer reads the selection (Covers, ContainerOf…) stays inside
export { AddItems, HasItem, SameItem, SummarizeSelection, ToggleItem, type SelectionSummary } from "./selection.js";
export { ConnectAt, ConnectDrawnLine, ExtendLine, type Connection, type ConnectOptions, type ConnectReason, type ConnectResult, type ConnectTarget } from "./connect.js";
export {
  CanSplitByShapes,
  PlaceSplit,
  SplitByShapes,
  SplitShapes,
  type PlaceSplitOptions,
  type PlaceSplitReason,
  type PlaceSplitResult,
  type SplitAs,
  type SplitBlade,
  type SplitCut,
  type SplitOptions,
  type SplitReason,
  type SplitResult,
} from "./split.js";
