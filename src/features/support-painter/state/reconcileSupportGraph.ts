import * as THREE from 'three';
import { getSupportsForRoi } from '@/supports/PlacementLogic/SupportModelLinker';
import {
  cloneSupportState,
  deleteSupportsForRoi,
  getSnapshot,
  reassignSupportEntitiesRoi,
  reassignSupportEntityIdsRoi,
  removeSupportEntities,
} from '@/supports/state';
import type { EntityRef } from '@/supports/supportCascade';
import {
  MODEL_ID_COLLECTION_KEYS,
  SUPPORT_TYPES,
  contactEndpointsFor,
  getSupportTypeDescriptor,
  parseKnotHostId,
  typeIdForCollection,
  type SupportCollectionKey,
} from '@/supports/supportTypeRegistry';
import type { Segment, SupportState, Vec3 } from '@/supports/types';
import { toLocalPoint } from '@/utils/coordinateTransform';
import type { ClientAdjacencyMap, SupportPainterBufferGeometry } from '../brushes/meshAdjacency';
import { getTriangleCount, getTriangleVertices, mmPerMeshUnit, resolvePainterGeometry } from '../core/geometryUtils';
import type { OverlayTreeManager } from '../core/OverlayTreeManager';
import type { BaryCoord } from '../core/types';
import type { SupportReplaceSnapshot } from './roiSupportSync';

const SEAM_TOLERANCE_MM = 0.15;

export interface ReconcileSupportGraphInput {
  mesh: THREE.Mesh;
  treeManager: OverlayTreeManager;
  adjacencyMap: ClientAdjacencyMap;
  mergeRemap: ReadonlyMap<string, string>;
  purgedRegionIds: ReadonlySet<string>;
  /** Maps original victim regionId -> { survivingChildIds, preStrokeFaceIds }. */
  survivingVictims: ReadonlyMap<string, { childIds: ReadonlySet<string>; preStrokeFaceIds: ReadonlySet<number> }>;
}

/** Counts total support entities tagged with `roiId` across all model-owned collections. */
export function countLinkedSupportsForRoi(state: SupportState, roiId: string): number {
  const byCollection = getSupportsForRoi(state, roiId);
  let total = 0;
  for (let i = 0; i < MODEL_ID_COLLECTION_KEYS.length; i++) {
    total += byCollection[MODEL_ID_COLLECTION_KEYS[i]].length;
  }
  return total;
}

function hasAnyAffectedSupports(
  state: SupportState,
  mergeRemap: ReadonlyMap<string, string>,
  purgedRegionIds: ReadonlySet<string>,
  survivingVictims: ReadonlyMap<string, unknown>,
): boolean {
  for (let i = 0; i < MODEL_ID_COLLECTION_KEYS.length; i++) {
    const record = state[MODEL_ID_COLLECTION_KEYS[i]] as Record<string, { roiId?: string }> | undefined;
    if (!record) continue;
    for (const id in record) {
      const roiId = record[id]?.roiId;
      if (!roiId) continue;
      if (mergeRemap.has(roiId) || purgedRegionIds.has(roiId) || survivingVictims.has(roiId)) return true;
    }
  }
  return false;
}

function buildSegmentOwnerIndex(state: SupportState): Map<string, EntityRef> {
  const owners = new Map<string, EntityRef>();
  for (let i = 0; i < SUPPORT_TYPES.length; i++) {
    const desc = SUPPORT_TYPES[i];
    if (!desc.hasSegments) continue;
    const collection = desc.location.key;
    const record = state[collection] as Record<string, { id: string; segments?: Segment[] }>;
    for (const id in record) {
      const segs = record[id]?.segments;
      if (!segs) continue;
      for (let s = 0; s < segs.length; s++) owners.set(segs[s].id, { collection, id });
    }
  }
  return owners;
}

function resolveKnotHostEntity(
  state: SupportState,
  segmentOwners: ReadonlyMap<string, EntityRef>,
  knotId: string,
): EntityRef | null {
  const knot = state.knots[knotId];
  if (!knot) return null;
  const fromSeg = segmentOwners.get(knot.parentShaftId);
  if (fromSeg) return fromSeg;
  const parsed = parseKnotHostId(knot.parentShaftId);
  if (parsed) {
    const collection = getSupportTypeDescriptor(parsed.typeId).location.key;
    if (state[collection][parsed.entityId]) return { collection, id: parsed.entityId };
  }
  for (let i = 0; i < SUPPORT_TYPES.length; i++) {
    const collection = SUPPORT_TYPES[i].location.key;
    if (state[collection][knot.parentShaftId]) return { collection, id: knot.parentShaftId };
  }
  return null;
}

function computeClampedBary(pt: THREE.Vector3, vA: THREE.Vector3, vB: THREE.Vector3, vC: THREE.Vector3): BaryCoord {
  const bary = new THREE.Vector3();
  THREE.Triangle.getBarycoord(pt, vA, vB, vC, bary);
  if (!Number.isFinite(bary.x) || !Number.isFinite(bary.y) || !Number.isFinite(bary.z)) return [1 / 3, 1 / 3, 1 / 3];
  const u = Math.max(0, bary.x), v = Math.max(0, bary.y), w = Math.max(0, bary.z);
  const sum = u + v + w;
  return sum > 1e-8 ? [u / sum, v / sum, w / sum] : [1 / 3, 1 / 3, 1 / 3];
}

function resolveTipRoiOnMesh(
  tipWorld: Vec3,
  mesh: THREE.Mesh,
  treeManager: OverlayTreeManager,
  adjacencyMap: ClientAdjacencyMap,
  validChildIds: ReadonlySet<string>,
  fallbackFaces: ReadonlySet<number>,
): string | null {
  const geom = resolvePainterGeometry(mesh) as SupportPainterBufferGeometry | undefined;
  if (!geom) return null;
  const tipLocal = toLocalPoint(new THREE.Vector3(tipWorld.x, tipWorld.y, tipWorld.z), mesh.matrixWorld);
  const vA = new THREE.Vector3(), vB = new THREE.Vector3(), vC = new THREE.Vector3();
  const tri = new THREE.Triangle(), closest = new THREE.Vector3();
  let hitFaceId = -1;
  let hitPoint = new THREE.Vector3();

  if (geom.boundsTree) {
    const target = { point: new THREE.Vector3(), distance: Infinity, faceIndex: -1 };
    const hit = geom.boundsTree.closestPointToPoint(tipLocal, target);
    if (hit && target.faceIndex >= 0) {
      hitFaceId = target.faceIndex;
      hitPoint = target.point;
    }
  } else {
    let bestDistSq = Infinity;
    const scanFace = (f: number) => {
      if (!getTriangleVertices(geom, f, vA, vB, vC)) return;
      tri.set(vA, vB, vC);
      tri.closestPointToPoint(tipLocal, closest);
      const dSq = closest.distanceToSquared(tipLocal);
      if (dSq < bestDistSq) { bestDistSq = dSq; hitFaceId = f; hitPoint.copy(closest); }
    };
    const triCount = getTriangleCount(geom);
    if (triCount <= 2048) {
      for (let f = 0; f < triCount; f++) scanFace(f);
    } else {
      const visited = new Set<number>();
      for (const f of fallbackFaces) {
        if (!visited.has(f)) { visited.add(f); scanFace(f); }
        const nbs = adjacencyMap.faceToFaces[f];
        if (!nbs) continue;
        for (let i = 0; i < nbs.length; i++) {
          if (!visited.has(nbs[i])) { visited.add(nbs[i]); scanFace(nbs[i]); }
        }
      }
    }
  }

  if (hitFaceId < 0 || !getTriangleVertices(geom, hitFaceId, vA, vB, vC)) return null;
  const directRoi = treeManager.pickLeafRegion(hitFaceId, computeClampedBary(hitPoint, vA, vB, vC));
  if (directRoi && validChildIds.has(directRoi)) return directRoi;

  // 0.15 mm 1-ring neighbor fallback for tips sitting directly on a macro triangle edge
  const tolLocal = SEAM_TOLERANCE_MM / Math.max(1e-6, mmPerMeshUnit(mesh));
  const tolSq = tolLocal * tolLocal;
  const neighbors = adjacencyMap.faceToFaces[hitFaceId];
  if (!neighbors || neighbors.length === 0) return null;

  let bestNbDistSq = Infinity;
  let bestNbRoi: string | null = null;
  for (let i = 0; i < neighbors.length; i++) {
    const nb = neighbors[i];
    if (!getTriangleVertices(geom, nb, vA, vB, vC)) continue;
    tri.set(vA, vB, vC);
    tri.closestPointToPoint(tipLocal, closest);
    const dSq = closest.distanceToSquared(tipLocal);
    if (dSq > tolSq || dSq >= bestNbDistSq) continue;
    const nbRoi = treeManager.pickLeafRegion(nb, computeClampedBary(closest, vA, vB, vC));
    if (nbRoi && validChildIds.has(nbRoi)) {
      bestNbDistSq = dSq;
      bestNbRoi = nbRoi;
    }
  }
  return bestNbRoi;
}

function extractEntityContactTips(collection: SupportCollectionKey, entity: Record<string, unknown>): Vec3[] {
  const typeId = typeIdForCollection(collection);
  const endpoints = contactEndpointsFor(typeId);
  const tips: Vec3[] = [];
  // Prefer upper contact first when a two-ended support (twig/stick) has both endpoints.
  for (let i = endpoints.length - 1; i >= 0; i--) {
    const pos = (entity[endpoints[i].field] as { pos?: Vec3 } | undefined)?.pos;
    if (pos) tips.push(pos);
  }
  if (tips.length === 0 && (collection === 'trunks' || collection === 'branches')) {
    const segs = entity.segments as Segment[] | undefined;
    const topPos = segs && segs.length > 0 ? segs[segs.length - 1]?.topJoint?.pos : undefined;
    if (topPos) tips.push(topPos);
  }
  return tips;
}

const refKey = (collection: SupportCollectionKey, id: string) => `${collection}:${id}`;

/**
 * Reconciles support entity `roiId` tags and deletes orphaned tip-erased supports
 * after a paint/erase stroke. Captures a support snapshot lazily only when affected.
 */
export function reconcileSupportGraphForTopology(
  input: ReconcileSupportGraphInput,
): SupportReplaceSnapshot | undefined {
  const { mesh, treeManager, adjacencyMap, mergeRemap, purgedRegionIds, survivingVictims } = input;
  const initialSnap = getSnapshot();
  if (!hasAnyAffectedSupports(initialSnap, mergeRemap, purgedRegionIds, survivingVictims)) return undefined;

  const beforeSupports = cloneSupportState(initialSnap);
  let mutated = false;

  if (mergeRemap.size > 0 && reassignSupportEntitiesRoi(mergeRemap) > 0) mutated = true;
  if (purgedRegionIds.size > 0 && deleteSupportsForRoi(purgedRegionIds) > 0) mutated = true;

  if (survivingVictims.size > 0) {
    mesh.updateMatrixWorld(true);
    const snap = getSnapshot();
    const segmentOwners = buildSegmentOwnerIndex(snap);
    const resolvedByKey = new Map<string, string | undefined>();
    const erasedByKey = new Map<string, EntityRef>();

    // 1. Evaluate all tip-bearing primary contact entities carrying a victim roiId
    for (let i = 0; i < MODEL_ID_COLLECTION_KEYS.length; i++) {
      const collection = MODEL_ID_COLLECTION_KEYS[i];
      if (collection === 'roots' || collection === 'braces' || collection === 'kickstands') continue;
      const record = snap[collection] as unknown as Record<string, Record<string, unknown>>;
      for (const id in record) {
        const entity = record[id];
        const roiId = typeof entity?.roiId === 'string' ? entity.roiId : undefined;
        if (!roiId) continue;
        const victim = survivingVictims.get(roiId);
        if (!victim) continue;

        const tips = extractEntityContactTips(collection, entity);
        let matchedRoi: string | null = null;
        for (let t = 0; t < tips.length; t++) {
          matchedRoi = resolveTipRoiOnMesh(tips[t], mesh, treeManager, adjacencyMap, victim.childIds, victim.preStrokeFaceIds);
          if (matchedRoi) break;
        }
        const key = refKey(collection, id);
        if (matchedRoi) resolvedByKey.set(key, matchedRoi);
        else erasedByKey.set(key, { collection, id });
      }
    }

    // 2. Surviving-branch/leaf host guard: rescue any tip-erased host (e.g. trunk) carrying a surviving dependent
    const rescueHostChain = (startKnotId: string, childRoi: string | undefined) => {
      const visited = new Set<string>();
      let host = resolveKnotHostEntity(snap, segmentOwners, startKnotId);
      while (host) {
        const hKey = refKey(host.collection, host.id);
        if (visited.has(hKey)) break;
        visited.add(hKey);
        if (erasedByKey.has(hKey)) {
          erasedByKey.delete(hKey);
          resolvedByKey.set(hKey, childRoi);
        }
        const hostEntity = snap[host.collection][host.id] as { parentKnotId?: string } | undefined;
        host = hostEntity?.parentKnotId ? resolveKnotHostEntity(snap, segmentOwners, hostEntity.parentKnotId) : null;
      }
    };

    for (const col of ['branches', 'leaves'] as const) {
      const record = snap[col] as Record<string, { id: string; parentKnotId?: string; roiId?: string }>;
      for (const id in record) {
        const key = refKey(col, id);
        if (erasedByKey.has(key)) continue;
        const entity = record[id];
        if (!entity.parentKnotId) continue;
        const depRoi = resolvedByKey.has(key) ? resolvedByKey.get(key) : entity.roiId;
        rescueHostChain(entity.parentKnotId, depRoi);
      }
    }

    // 3. Cascade-delete genuinely tip-erased entities
    if (erasedByKey.size > 0) {
      removeSupportEntities(Array.from(erasedByKey.values()));
      mutated = true;
    }

    // 4. Propagate resolved ROIs to surviving entities, kickstands, owned roots, and braces
    const postSnap = getSnapshot();
    const postSegmentOwners = buildSegmentOwnerIndex(postSnap);
    const updatesByKey = new Map<string, { collection: SupportCollectionKey; id: string; roiId: string | undefined }>();

    const getEffectiveRoi = (collection: SupportCollectionKey, id: string): string | undefined => {
      const key = refKey(collection, id);
      if (updatesByKey.has(key)) return updatesByKey.get(key)!.roiId;
      if (resolvedByKey.has(key)) return resolvedByKey.get(key);
      const ent = postSnap[collection][id] as { roiId?: string } | undefined;
      return typeof ent?.roiId === 'string' ? ent.roiId : undefined;
    };

    for (const [key, nextRoi] of resolvedByKey.entries()) {
      const sep = key.indexOf(':');
      const collection = key.slice(0, sep) as SupportCollectionKey;
      const id = key.slice(sep + 1);
      if (postSnap[collection][id]) updatesByKey.set(key, { collection, id, roiId: nextRoi });
    }

    for (const id in postSnap.kickstands) {
      const ks = postSnap.kickstands[id];
      if (!ks.roiId || !survivingVictims.has(ks.roiId)) continue;
      const host = resolveKnotHostEntity(postSnap, postSegmentOwners, ks.hostKnotId);
      const nextRoi = host ? getEffectiveRoi(host.collection, host.id) : undefined;
      updatesByKey.set(refKey('kickstands', id), { collection: 'kickstands', id, roiId: nextRoi });
    }

    for (const ownerCol of ['trunks', 'kickstands'] as const) {
      const record = postSnap[ownerCol] as Record<string, { rootId?: string; roiId?: string }>;
      for (const id in record) {
        const rootId = record[id].rootId;
        if (!rootId || !postSnap.roots[rootId]) continue;
        const ownerRoi = getEffectiveRoi(ownerCol, id);
        const rootRoi = postSnap.roots[rootId].roiId;
        if (rootRoi !== ownerRoi && (rootRoi && survivingVictims.has(rootRoi) || updatesByKey.has(refKey(ownerCol, id)))) {
          updatesByKey.set(refKey('roots', rootId), { collection: 'roots', id: rootId, roiId: ownerRoi });
        }
      }
    }

    for (const id in postSnap.braces) {
      const brace = postSnap.braces[id];
      if (!brace.roiId || !survivingVictims.has(brace.roiId)) continue;
      const hostA = resolveKnotHostEntity(postSnap, postSegmentOwners, brace.startKnotId);
      const hostB = resolveKnotHostEntity(postSnap, postSegmentOwners, brace.endKnotId);
      const roiA = hostA ? getEffectiveRoi(hostA.collection, hostA.id) : undefined;
      const roiB = hostB ? getEffectiveRoi(hostB.collection, hostB.id) : undefined;
      const nextRoi = roiA && roiB && roiA === roiB ? roiA : undefined;
      updatesByKey.set(refKey('braces', id), { collection: 'braces', id, roiId: nextRoi });
    }

    if (updatesByKey.size > 0 && reassignSupportEntityIdsRoi(Array.from(updatesByKey.values())) > 0) {
      mutated = true;
    }
  }

  return mutated ? { before: beforeSupports, after: cloneSupportState(getSnapshot()) } : undefined;
}
