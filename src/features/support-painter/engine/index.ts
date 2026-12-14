export { CurveEvaluator, evaluateTransferCurve, evaluateUnitCubicBezierY } from './CurveEvaluator';
export {
  canonicalizeLoops2D, insetLoopsByEdt2D, meijster2DSqToVoid,
  pointInPolygon2D, signedArea2DLoop, simplifyClosedLoop2D,
  type EdtLoopInsetOptions, type Loop2DWithZ, type Point3Tuple,
} from './edtLoopInset2D';
export {
  processInfill, SymmetricSpatialHash3D,
  type InfillMinimaSeed, type ProcessInfillOptions,
} from './InfillProcessor';
export { computeGeodesicMedialSpine, computeGeodesicMedialSpines, type MedialSpinePolyline } from './medialSpineSolver';
export {
  isPointInsideMeshDownwardRay, processMinima,
  type ExistingTrunkRef, type ProcessMinimaOptions,
} from './MinimaProcessor';
export {
  detectInflectionApexes, extractBoundaryIslands, extractDihedralRidgePaths,
  extractOpposingPairMidline, insetIslandLoops3D, smoothLoop1DGaussian,
  type BoundaryIsland,
} from './perimeterHelpers';
export { processPerimeter, type ProcessPerimeterOptions } from './PerimeterProcessor';
export {
  findLexMinIndex, solveSharedZWaterlineIntervals,
  type WaterlineContourInput, type WaterlineInterval,
} from './perimeterWaterlineSolver';
export {
  createLoopSpacingEvaluator, sampleClosedLoopSymmetricFromZMinima, sampleOpenPolylineSymmetricFromZMinima,
  type ClosedLoopSymmetricSampleOptions, type OpenPolylineSymmetricSampleOptions, type PerimeterSampleMeta,
} from './perimeterWrapSampler';
export {
  executePipeline, mergePartialPipelineResult, PipelineExecutor, type PipelineExecutionInput,
} from './PipelineExecutor';
export {
  computeLocalPlaneBasis, distanceSqPointToSegment3D, extractRoiTriangles,
  projectPlanePointOntoTriangles, resampleAndSmoothClosedLoop, snapPointToRoiTriangles,
  type LocalPlaneBasis, type RoiTriangle,
} from './roiSurfaceHelpers';
export { SpatialVertexWelder } from './spatialVertexWelder';
export {
  pointToTriangleDistance, resolveCandidatePriority, SuppressionIndex,
  type BlockerTestResult, type BlockerTriangle, type SuppressionIndexOptions,
  type SuppressionTestResult, type TryInsertResult,
} from './SuppressionIndex';
export {
  buildFullMeshTopology, computeMatrixWorldSignature, extractWorldRoiGeometry,
  getOrBuildFullMeshTopology,
  type FullMeshVertexTopology, type WorldRoiExtractionInput,
  type WorldRoiExtractionResult, type WorldTriangleRecord,
} from './worldRoiExtractor';
