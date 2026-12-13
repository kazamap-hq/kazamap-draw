import type { Feature, FeatureCollection, LineString, MultiLineString, MultiPoint, MultiPolygon, Point, Polygon, Position } from "geojson";

/** Shapes that can be edited (GeometryCollection is not handled) */
export type EditableGeometry = Point | MultiPoint | LineString | MultiLineString | Polygon | MultiPolygon;
export type EditableType = EditableGeometry["type"];

export type FeatureId = string | number;

/** The inside form: a FeatureCollection of features with ids */
export type DrawFeature = Feature<EditableGeometry> & { id: FeatureId };
export type DrawCollection = Omit<FeatureCollection<EditableGeometry>, "features"> & { features: DrawFeature[] };

/**
 * Vertex path (outside form). The natural length for each type:
 * Point `[]`, MultiPoint `[part]`, LineString `[index]`, MultiLineString `[part, index]`,
 * Polygon `[ring, index]`, MultiPolygon `[part, ring, index]`.
 * A ring's index does not include the closing position (the last one; it is the same as 0, so address it as 0)
 */
export type Path = readonly number[];

/** Path used inside: always `[part, ring, index]` */
export type NormalPath = readonly [part: number, ring: number, index: number];

export type VertexRef = { featureId: FeatureId; path: Path };

/**
 * One selected thing. `path` is the leading part of a vertex path:
 * - `feature`：`[]`
 * - `part`: Multi* only. `[part]`
 * - `ring`: Polygon `[ring]`, MultiPolygon `[part, ring]`
 * - `vertex`: the vertex path
 * - `segment`: the path of the segment's start vertex (the segment from vertex index to the next one; a ring's last segment goes back to 0). Not on point types
 */
export type SelectionItem = { kind: "feature" | "part" | "ring" | "vertex" | "segment"; featureId: FeatureId; path: Path };
export type Selection = readonly SelectionItem[];

/** Reasons an operation refuses */
export type EditReason =
  | "unknown-feature" // no feature with that id
  | "invalid-path" // the path does not fit the type, or is out of range
  | "invalid-number" // a delta or position is not a finite number
  | "ring-not-closed" // a ring's first and last positions differ (not edited, since it cannot be kept closed)
  | "too-few-vertices"; // deleting would drop below the minimum vertex count (2 for a line, 4 closed for a ring, 1 for a point)

export type { Position };
