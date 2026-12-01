/**
 * Base resin volumes for the models on screen, held where a render can read them.
 *
 * A model's base volume depends on its geometry alone, so it is measured once per
 * geometry version and kept in a module-wide cache that the app's estimate and the
 * stats card share. What the readers show is derived in render from that cache and
 * each model's scale: a scale step, the most frequent edit, sets no state at all.
 * State changes only when a measurement lands.
 */

import * as React from 'react';
import type { BufferGeometry } from 'three';
import {
  computeModelBaseResinMl,
  resinVolumeCacheKey,
  resinVolumeGeometryInputs,
  scaleResinMl,
} from './modelResinVolume';

/** The model fields the estimate reads. */
export interface ResinEstimateModel {
  geometry: { geometry: BufferGeometry };
  transform: { scale: { x: number; y: number; z: number } };
}

/**
 * A model's base volume in ml: null when the mesh has no finite volume,
 * undefined while it has not been measured yet.
 */
export type BaseResinMlLookup = (geometry: BufferGeometry) => number | null | undefined;

/**
 * How often the models' geometry keys are checked again. An edit that bumps an
 * attribute's version in place, without a new model object, is picked up here.
 */
const GEOMETRY_KEY_RECHECK_MS = 12_000;

/**
 * Measured base volumes by geometry key. Replaced, never mutated, on every
 * measurement, so a reader holding one snapshot sees a consistent cache and a new
 * snapshot is a new dependency for its memos.
 */
let measuredBaseResinMl: ReadonlyMap<string, number | null> = new Map();
const inFlightBaseResinMlByKey = new Map<string, Promise<void>>();
const measurementListeners = new Set<() => void>();

function subscribeToMeasurements(listener: () => void): () => void {
  measurementListeners.add(listener);
  return () => {
    measurementListeners.delete(listener);
  };
}

function getMeasuredBaseResinMl(): ReadonlyMap<string, number | null> {
  return measuredBaseResinMl;
}

function lookupIn(measured: ReadonlyMap<string, number | null>, geometry: BufferGeometry): number | null | undefined {
  const cacheKey = resinVolumeCacheKey(geometry);
  return cacheKey == null ? null : measured.get(cacheKey);
}

/** Starts measuring a geometry unless it is measured or being measured. */
function measureBaseResinMl(geometry: BufferGeometry): void {
  if (lookupIn(measuredBaseResinMl, geometry) !== undefined) return;
  const inputs = resinVolumeGeometryInputs(geometry);
  if (!inputs) return;
  const { position, index, cacheKey } = inputs;
  if (inFlightBaseResinMlByKey.has(cacheKey)) return;

  const promise = computeModelBaseResinMl(position, index)
    .catch(() => null)
    .then((result) => {
      inFlightBaseResinMlByKey.delete(cacheKey);
      measuredBaseResinMl = new Map(measuredBaseResinMl).set(cacheKey, result);
      for (const listener of measurementListeners) listener();
    });
  inFlightBaseResinMlByKey.set(cacheKey, promise);
}

/**
 * Measures any model whose base volume is missing and returns a lookup into the
 * cache. The lookup's identity changes when a measurement lands, so memos that
 * take it as a dependency recompute then and only then.
 */
export function useModelBaseResinMl(models: readonly ResinEstimateModel[]): BaseResinMlLookup {
  const measured = React.useSyncExternalStore(subscribeToMeasurements, getMeasuredBaseResinMl, getMeasuredBaseResinMl);

  React.useEffect(() => {
    const measureMissing = () => {
      for (const model of models) measureBaseResinMl(model.geometry.geometry);
    };
    measureMissing();
    if (models.length === 0) return undefined;
    const intervalId = window.setInterval(measureMissing, GEOMETRY_KEY_RECHECK_MS);
    return () => window.clearInterval(intervalId);
  }, [models]);

  return React.useCallback<BaseResinMlLookup>((geometry) => lookupIn(measured, geometry), [measured]);
}

export interface ScaledResinSum {
  /** The models' resin in ml; null when none of them has a known volume. */
  ml: number | null;
  /** Some model is still being measured, so `ml` will grow. */
  pending: boolean;
}

/** The models' resin as they print, each base volume scaled by its model's scale. */
export function sumScaledResinMl(models: readonly ResinEstimateModel[], baseResinMl: BaseResinMlLookup): ScaledResinSum {
  let ml = 0;
  let found = false;
  let pending = false;
  for (const model of models) {
    const baseMl = baseResinMl(model.geometry.geometry);
    if (baseMl === undefined) {
      pending = true;
      continue;
    }
    if (baseMl == null) continue;
    ml += scaleResinMl(baseMl, model.transform.scale);
    found = true;
  }
  return { ml: found ? ml : null, pending };
}
