import type {
  InfillPatternType,
  ModifierOperationType,
  PerimeterPlacementMode,
  SuppressionMatrixConfig,
  SuppressionScope,
  TransferCurveType,
} from '../core/types';

export type BuiltInPainterPresetId =
  | 'anchor'
  | 'structure'
  | 'detail'
  | 'path-follow'
  | 'contour'
  | 'crevice'
  | 'micro'
  | 'dense-infill'
  | 'gradient-infill'
  | 'chunky-solid'
  | 'mixed-footing'
  | 'double-perimeter-demo';

export const BUILT_IN_PRESET_IDS: readonly BuiltInPainterPresetId[] = [
  'anchor',
  'structure',
  'detail',
  'path-follow',
  'contour',
  'crevice',
  'micro',
  'dense-infill',
  'gradient-infill',
  'chunky-solid',
  'mixed-footing',
  'double-perimeter-demo',
];

export interface BuiltInStageSpec {
  type: ModifierOperationType;
  enabled?: boolean;
  presetId?: string | null;
  baseSpacingMm: number;
  endSpacingMm?: number;
  curveType?: TransferCurveType;
  placementMode?: PerimeterPlacementMode;
  insetDistanceMm?: number;
  wrapFraction?: number;
  infillPattern?: InfillPatternType;
  insetMarginMm?: number;
  suppressionScope?: SuppressionScope;
  suppression?: Partial<SuppressionMatrixConfig>;
}

export interface BuiltInPainterPresetSpec {
  supportPresetId: 'anchor' | 'structure' | 'detail';
  autoBrace: boolean;
  stages: readonly BuiltInStageSpec[];
}

export const BUILT_IN_PAINTER_PRESETS: Readonly<Record<BuiltInPainterPresetId, BuiltInPainterPresetSpec>> = {
  anchor: {
    supportPresetId: 'anchor',
    autoBrace: true,
    stages: [
      { type: 'minima', baseSpacingMm: 2.0 },
      { type: 'perimeter', baseSpacingMm: 2.0, placementMode: 'boundary', insetDistanceMm: 0.4 },
      { type: 'infill', baseSpacingMm: 2.0, infillPattern: 'poisson', insetMarginMm: 0.5 },
    ],
  },
  structure: {
    supportPresetId: 'structure',
    autoBrace: true,
    stages: [
      { type: 'minima', baseSpacingMm: 2.0 },
      { type: 'infill', baseSpacingMm: 2.0, infillPattern: 'poisson', insetMarginMm: 0.5 },
    ],
  },
  detail: {
    supportPresetId: 'detail',
    autoBrace: false,
    stages: [
      { type: 'minima', baseSpacingMm: 2.0 },
      { type: 'infill', baseSpacingMm: 2.0, infillPattern: 'honeycomb', insetMarginMm: 0.5 },
    ],
  },
  'path-follow': {
    supportPresetId: 'structure',
    autoBrace: true,
    stages: [
      { type: 'minima', baseSpacingMm: 2.0 },
      { type: 'perimeter', baseSpacingMm: 2.0, placementMode: 'midline', insetDistanceMm: 0.25 },
    ],
  },
  contour: {
    supportPresetId: 'detail',
    autoBrace: false,
    stages: [
      { type: 'minima', baseSpacingMm: 2.0 },
      { type: 'perimeter', baseSpacingMm: 2.0, placementMode: 'midline', insetDistanceMm: 0.25 },
    ],
  },
  crevice: {
    supportPresetId: 'detail',
    autoBrace: false,
    stages: [
      { type: 'minima', baseSpacingMm: 2.0 },
      { type: 'infill', baseSpacingMm: 2.0, infillPattern: 'honeycomb', insetMarginMm: 0.5 },
    ],
  },
  micro: {
    supportPresetId: 'detail',
    autoBrace: false,
    stages: [
      { type: 'minima', baseSpacingMm: 1.2 },
      { type: 'perimeter', baseSpacingMm: 1.2, placementMode: 'boundary', insetDistanceMm: 0.18 },
      { type: 'infill', baseSpacingMm: 1.6, infillPattern: 'grid', insetMarginMm: 0.35 },
    ],
  },
  'dense-infill': {
    supportPresetId: 'detail',
    autoBrace: false,
    stages: [
      { type: 'minima', baseSpacingMm: 1.0, endSpacingMm: 1.0, presetId: null },
      { type: 'infill', baseSpacingMm: 1.0, endSpacingMm: 1.0, infillPattern: 'poisson', insetMarginMm: 0.5, presetId: null },
    ],
  },
  'gradient-infill': {
    supportPresetId: 'structure',
    autoBrace: true,
    stages: [
      { type: 'minima', baseSpacingMm: 2.0, endSpacingMm: 2.0, presetId: null },
      { type: 'infill', baseSpacingMm: 2.0, endSpacingMm: 5.0, curveType: 'linear', infillPattern: 'poisson', insetMarginMm: 0.5, presetId: null },
    ],
  },
  'chunky-solid': {
    supportPresetId: 'structure',
    autoBrace: true,
    stages: [
      { type: 'perimeter', baseSpacingMm: 2.0, endSpacingMm: 2.0, placementMode: 'boundary', insetDistanceMm: 0.4, presetId: 'anchor' },
      { type: 'infill', baseSpacingMm: 1.0, endSpacingMm: 3.0, curveType: 'linear', infillPattern: 'poisson', insetMarginMm: 0.5, presetId: 'structure' },
      { type: 'minima', baseSpacingMm: 2.0, endSpacingMm: 2.0, suppressionScope: 'none', presetId: 'detail' },
    ],
  },
  'mixed-footing': {
    supportPresetId: 'structure',
    autoBrace: true,
    stages: [
      { type: 'minima', baseSpacingMm: 1.0, endSpacingMm: 1.0, presetId: 'detail', suppressionScope: 'none' },
      { type: 'perimeter', baseSpacingMm: 2.0, endSpacingMm: 2.0, placementMode: 'boundary', insetDistanceMm: 0.4, presetId: 'structure' },
      { type: 'infill', baseSpacingMm: 3.5, endSpacingMm: 3.5, infillPattern: 'poisson', insetMarginMm: 0.5, presetId: 'structure' },
    ],
  },
  'double-perimeter-demo': {
    supportPresetId: 'detail',
    autoBrace: false,
    stages: [
      {
        type: 'perimeter',
        baseSpacingMm: 0.6,
        endSpacingMm: 2.0,
        curveType: 'linear',
        placementMode: 'boundary',
        insetDistanceMm: 0.2,
        presetId: 'detail',
        suppression: { scope: 'current', suppressMinima: false, suppressPerimeter: false, suppressInfill: true, radiusMultiplier: 0.9 },
      },
      {
        type: 'perimeter',
        baseSpacingMm: 1.0,
        endSpacingMm: 1.0,
        placementMode: 'boundary',
        insetDistanceMm: 1.0,
        wrapFraction: 0.25,
        presetId: 'structure',
      },
      {
        type: 'infill',
        baseSpacingMm: 3.5,
        endSpacingMm: 3.5,
        infillPattern: 'honeycomb',
        insetMarginMm: 0.5,
        presetId: 'detail',
        suppression: { scope: 'current', suppressMinima: false, suppressPerimeter: true, suppressInfill: true, radiusMultiplier: 0.85 },
      },
    ],
  },
};
