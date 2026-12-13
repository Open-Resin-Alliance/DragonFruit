import * as THREE from 'three';
import { getTriangleCount, getTriangleVertices } from './geometryUtils';
import {
  MAX_TREE_DEPTH,
  pickLeafRegionInNode,
  propagateConformingSplits,
  subdivideFaceByPlane,
  subdivideFaceBySphere,
  subdivideFaceByWorldClassifier,
  type WorldBrushClassifier,
} from './overlayTreeSubdivision';
import {
  cloneOverlayTreeNode,
  collapseHomogeneousSubtrees,
  extractLeafTriangles,
  hasLockedLeaf,
  hasPaintedLeaf,
  isPlainRecord,
  overlayTreeNodesEqual,
  overwriteUnlockedLeaves,
  validateOverlayTreeNode,
} from './overlayTreeUtils';
import type {
  BaryCoord,
  EdgeAdjacencyLookup,
  OverlayFaceDelta,
  OverlayTree,
  OverlayTreeNode,
  OverlayTreeSerializedV2,
  SubTriangleLeaf,
} from './types';

/**
 * Per-model barycentric subdivision tree manager for surface support painting.
 * Subdivides touched macro-triangles logically without mutating the base `BufferGeometry`.
 */
export class OverlayTreeManager {
  private tree: OverlayTree = { trees: new Map() };
  private totalTriangleCount = 0;
  private onChangeListeners = new Set<() => void>();
  private deltaBefore: Map<number, OverlayTreeNode | null> | null = null;
  private dirtyFaces = new Set<number>();
  private fullRebuildNeeded = false;

  public markDirtyFace(faceId: number): void {
    if (!this.fullRebuildNeeded) this.dirtyFaces.add(faceId);
  }

  public markFullRebuild(): void {
    this.fullRebuildNeeded = true;
    this.dirtyFaces.clear();
  }

  public hasDirtyChanges(): boolean {
    return this.fullRebuildNeeded || this.dirtyFaces.size > 0;
  }

  public consumeDirtyFaces(): { fullRebuild: boolean; faces: Set<number> } {
    const fullRebuild = this.fullRebuildNeeded;
    const faces = this.dirtyFaces;
    this.fullRebuildNeeded = false;
    this.dirtyFaces = new Set<number>();
    return { fullRebuild, faces };
  }

  public beginDeltaCapture(): void { this.deltaBefore = new Map(); }
  public discardDeltaCapture(): void { this.deltaBefore = null; }

  public endDeltaCapture(): OverlayFaceDelta[] {
    if (!this.deltaBefore) return [];
    const deltas: OverlayFaceDelta[] = [];
    for (const [faceId, before] of this.deltaBefore.entries()) {
      const after = cloneOverlayTreeNode(this.tree.trees.get(faceId) ?? null);
      if (!overlayTreeNodesEqual(before, after)) deltas.push({ faceId, before, after });
    }
    this.deltaBefore = null;
    return deltas;
  }

  private recordBeforeFace = (faceId: number): void => {
    this.markDirtyFace(faceId);
    if (this.deltaBefore && !this.deltaBefore.has(faceId)) {
      this.deltaBefore.set(faceId, cloneOverlayTreeNode(this.tree.trees.get(faceId) ?? null));
    }
  };

  public subscribe(listener: () => void): () => void {
    this.onChangeListeners.add(listener);
    return () => {
      this.onChangeListeners.delete(listener);
    };
  }

  public notify(): void {
    this.onChangeListeners.forEach((listener) => listener());
  }

  public dispose(): void {
    this.onChangeListeners.clear();
  }

  public setTriangleCount(count: number): void {
    this.totalTriangleCount = Math.max(0, Math.floor(count));
  }

  public getTriangleCount(): number {
    return this.totalTriangleCount;
  }

  public getTree(): OverlayTree {
    return this.tree;
  }

  public getFaceCount(): number {
    return this.tree.trees.size;
  }

  public getFaceNode(faceId: number): OverlayTreeNode | undefined {
    return this.tree.trees.get(faceId);
  }

  public clearAll(): void {
    this.tree.trees.clear();
    this.markFullRebuild();
  }

  public loadTree(tree: OverlayTree): void {
    this.tree = tree;
    this.markFullRebuild();
  }

  public getRegionsForFace(faceId: number): string[] {
    const root = this.tree.trees.get(faceId);
    if (!root) return [];

    const regions = new Set<string>();
    const visit = (n: OverlayTreeNode) => {
      if (n.children && n.children.length > 0) {
        for (let i = 0; i < n.children.length; i++) visit(n.children[i]);
      } else if (n.leftChild || n.rightChild) {
        if (n.leftChild) visit(n.leftChild);
        if (n.rightChild) visit(n.rightChild);
      } else if (n.regionId && n.regionId !== 'erase') {
        regions.add(n.regionId);
      }
    };

    visit(root);
    return Array.from(regions);
  }

  public getLeafTriangles(
    faceId: number,
    adjacencyMap?: EdgeAdjacencyLookup,
    getSlotForRegion?: (regionId?: string) => number | string | undefined,
  ): SubTriangleLeaf[] {
    return extractLeafTriangles(faceId, this.tree.trees, adjacencyMap, getSlotForRegion);
  }

  private prepareRootForSubdivision(faceId: number, isErase: boolean): OverlayTreeNode | null {
    const existing = this.tree.trees.get(faceId);
    if (isErase && !existing) return null;
    this.recordBeforeFace(faceId);
    if (existing && !hasPaintedLeaf(existing)) return {};
    return existing ? collapseHomogeneousSubtrees(existing) : {};
  }

  private finalizeSubdividedRoot(faceId: number, root: OverlayTreeNode, touchedFaces: Set<number>): void {
    collapseHomogeneousSubtrees(root);
    if (hasPaintedLeaf(root)) {
      this.tree.trees.set(faceId, root);
      touchedFaces.add(faceId);
    } else {
      this.tree.trees.delete(faceId);
      this.markDirtyFace(faceId);
    }
  }

  public subdivideAndPaintWorldClassifier(
    faceIds: Iterable<number>,
    classifier: WorldBrushClassifier,
    geometry: THREE.BufferGeometry,
    matrixWorld: THREE.Matrix4,
    regionId: string,
    adjacencyMap?: EdgeAdjacencyLookup,
    maxDepth: number = MAX_TREE_DEPTH,
    lockedRegionIds?: ReadonlySet<string>,
  ): Set<number> {
    const triCount = getTriangleCount(geometry);
    const touchedFaces = new Set<number>();
    if (triCount === 0) return touchedFaces;
    const vA = new THREE.Vector3(), vB = new THREE.Vector3(), vC = new THREE.Vector3();
    const isErase = regionId === 'erase';

    for (const faceId of faceIds) {
      if (faceId < 0 || faceId >= triCount) continue;
      if (!getTriangleVertices(geometry, faceId, vA, vB, vC)) continue;
      const root = this.prepareRootForSubdivision(faceId, isErase);
      if (!root) continue;
      vA.applyMatrix4(matrixWorld);
      vB.applyMatrix4(matrixWorld);
      vC.applyMatrix4(matrixWorld);
      subdivideFaceByWorldClassifier(root, vA, vB, vC, classifier, regionId, maxDepth, lockedRegionIds);
      this.finalizeSubdividedRoot(faceId, root, touchedFaces);
    }
    if (adjacencyMap && touchedFaces.size > 0) {
      propagateConformingSplits(this.tree.trees, touchedFaces, adjacencyMap, maxDepth + 2, this.recordBeforeFace);
    }
    return touchedFaces;
  }

  public subdivideAndPaintSphere(
    faceIds: number[],
    center: THREE.Vector3,
    radius: number,
    geometry: THREE.BufferGeometry,
    regionId: string,
    adjacencyMap?: EdgeAdjacencyLookup,
    maxDepth: number = MAX_TREE_DEPTH,
    lockedRegionIds?: ReadonlySet<string>,
  ): void {
    const triCount = getTriangleCount(geometry);
    if (triCount === 0 || faceIds.length === 0) return;
    const vA = new THREE.Vector3(), vB = new THREE.Vector3(), vC = new THREE.Vector3();
    const isErase = regionId === 'erase';
    const touchedFaces = new Set<number>();

    for (let i = 0; i < faceIds.length; i++) {
      const faceId = faceIds[i];
      if (faceId < 0 || faceId >= triCount) continue;
      if (!getTriangleVertices(geometry, faceId, vA, vB, vC)) continue;
      const root = this.prepareRootForSubdivision(faceId, isErase);
      if (!root) continue;
      subdivideFaceBySphere(root, vA, vB, vC, center, radius, regionId, maxDepth, lockedRegionIds);
      this.finalizeSubdividedRoot(faceId, root, touchedFaces);
    }
    if (adjacencyMap && touchedFaces.size > 0) {
      propagateConformingSplits(this.tree.trees, touchedFaces, adjacencyMap, maxDepth + 2, this.recordBeforeFace);
    }
  }

  public subdivideAndPaintPlane(
    faceIds: number[],
    planePoint: THREE.Vector3,
    planeNormal: THREE.Vector3,
    geometry: THREE.BufferGeometry,
    regionId: string,
    adjacencyMap?: EdgeAdjacencyLookup,
    maxDepth: number = 5,
    lockedRegionIds?: ReadonlySet<string>,
  ): void {
    const triCount = getTriangleCount(geometry);
    if (triCount === 0 || faceIds.length === 0) return;
    const vA = new THREE.Vector3(), vB = new THREE.Vector3(), vC = new THREE.Vector3();
    const isErase = regionId === 'erase';
    const touchedFaces = new Set<number>();

    for (let i = 0; i < faceIds.length; i++) {
      const faceId = faceIds[i];
      if (faceId < 0 || faceId >= triCount) continue;
      if (!getTriangleVertices(geometry, faceId, vA, vB, vC)) continue;
      const root = this.prepareRootForSubdivision(faceId, isErase);
      if (!root) continue;
      subdivideFaceByPlane(root, vA, vB, vC, planePoint, planeNormal, regionId, maxDepth, lockedRegionIds);
      this.finalizeSubdividedRoot(faceId, root, touchedFaces);
    }
    if (adjacencyMap && touchedFaces.size > 0) {
      propagateConformingSplits(this.tree.trees, touchedFaces, adjacencyMap, maxDepth + 2, this.recordBeforeFace);
    }
  }

  public splitNode(
    faceId: number,
    node: OverlayTreeNode,
    splitEdge: 0 | 1 | 2,
    splitRatio: number,
  ): void {
    if (node.leftChild || node.rightChild || (node.children && node.children.length > 0)) {
      throw new Error('Cannot split a node that is already subdivided');
    }

    this.markDirtyFace(faceId);
    const inheritedRegion = node.regionId;
    node.regionId = undefined;
    node.splitEdge = splitEdge;
    node.splitRatio = splitRatio;
    node.splitType = 1;
    node.leftChild = { regionId: inheritedRegion };
    node.rightChild = { regionId: inheritedRegion };
  }

  public paintMacroFace(faceId: number, regionId: string, lockedRegionIds?: ReadonlySet<string>): void {
    const existing = this.tree.trees.get(faceId);
    if (regionId === 'erase') {
      if (!existing) return;
      this.recordBeforeFace(faceId);
      if (lockedRegionIds && lockedRegionIds.size > 0 && hasLockedLeaf(existing, lockedRegionIds)) {
        overwriteUnlockedLeaves(existing, undefined, lockedRegionIds);
        if (!hasPaintedLeaf(existing)) this.tree.trees.delete(faceId);
        return;
      }
      this.tree.trees.delete(faceId);
      return;
    }
    if (existing && lockedRegionIds && lockedRegionIds.size > 0 && hasLockedLeaf(existing, lockedRegionIds)) {
      this.recordBeforeFace(faceId);
      overwriteUnlockedLeaves(existing, regionId, lockedRegionIds);
      return;
    }
    this.recordBeforeFace(faceId);
    this.tree.trees.set(faceId, { regionId });
  }

  public paintMacroFacesBatch(faceIds: Iterable<number>, regionId: string, lockedRegionIds?: ReadonlySet<string>): void {
    for (const faceId of faceIds) this.paintMacroFace(faceId, regionId, lockedRegionIds);
  }

  public clearFace(faceId: number): void {
    if (!this.tree.trees.has(faceId)) return;
    this.recordBeforeFace(faceId);
    this.tree.trees.delete(faceId);
  }

  public applyFaceNodeBatch(entries: Iterable<{ faceId: number; node: OverlayTreeNode | null }>): void {
    for (const { faceId, node } of entries) {
      this.recordBeforeFace(faceId);
      const keep = node !== null && (hasPaintedLeaf(node) || Boolean(node.children?.length || node.leftChild || node.rightChild));
      if (keep) this.tree.trees.set(faceId, node);
      else this.tree.trees.delete(faceId);
    }
  }

  public reassignRegion(oldRegionId: string, newRegionId: string): void {
    const visit = (node: OverlayTreeNode): boolean => {
      let changed = false;
      if (node.regionId === oldRegionId) { node.regionId = newRegionId; changed = true; }
      if (node.children) {
        for (let i = 0; i < node.children.length; i++) if (visit(node.children[i])) changed = true;
      } else if (node.leftChild || node.rightChild) {
        if (node.leftChild && visit(node.leftChild)) changed = true;
        if (node.rightChild && visit(node.rightChild)) changed = true;
      }
      return changed;
    };
    this.tree.trees.forEach((root, faceId) => {
      if (visit(root)) this.markDirtyFace(faceId);
    });
  }

  public clearRegion(regionId: string): void {
    const facesToDelete: number[] = [];
    const stripRegion = (n: OverlayTreeNode): boolean => {
      let changed = false;
      if (n.regionId === regionId) { n.regionId = undefined; changed = true; }
      if (n.children) {
        for (let i = 0; i < n.children.length; i++) if (stripRegion(n.children[i])) changed = true;
      } else if (n.leftChild || n.rightChild) {
        if (n.leftChild && stripRegion(n.leftChild)) changed = true;
        if (n.rightChild && stripRegion(n.rightChild)) changed = true;
      }
      return changed;
    };

    this.tree.trees.forEach((root, faceId) => {
      const mutated = stripRegion(root);
      if (mutated) this.markDirtyFace(faceId);
      if (!hasPaintedLeaf(root)) facesToDelete.push(faceId);
      else if (mutated) collapseHomogeneousSubtrees(root);
    });
    for (const faceId of facesToDelete) {
      this.tree.trees.delete(faceId);
      this.markDirtyFace(faceId);
    }
  }

  public pickLeafRegion(faceId: number, barycentric: BaryCoord | THREE.Vector3): string | null {
    const root = this.tree.trees.get(faceId);
    return root ? pickLeafRegionInNode(root, barycentric) : null;
  }

  public serialize(totalTriangleCount: number = this.totalTriangleCount): string {
    const nodes: Array<{ faceId: number; node: OverlayTreeNode }> = [];
    this.tree.trees.forEach((node, faceId) => {
      nodes.push({ faceId, node });
    });

    const payload: OverlayTreeSerializedV2 = {
      version: 2,
      totalTriangleCount: Math.max(0, Math.floor(totalTriangleCount)),
      nodes,
    };
    return JSON.stringify(payload);
  }

  /**
   * Schema-validated v2 JSON deserializer.
   * Rejects malformed payloads without throwing or corrupting existing state; returns `true` on success.
   */
  public deserialize(raw: string): boolean {
    if (typeof raw !== 'string' || raw.trim().length === 0) return false;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return false;
    }

    if (!isPlainRecord(parsed) || parsed.version !== 2) return false;
    if (
      typeof parsed.totalTriangleCount !== 'number' ||
      !Number.isInteger(parsed.totalTriangleCount) ||
      parsed.totalTriangleCount < 0
    ) {
      return false;
    }
    if (!Array.isArray(parsed.nodes)) return false;

    const totalCount = parsed.totalTriangleCount;
    const nextTrees = new Map<number, OverlayTreeNode>();

    for (let i = 0; i < parsed.nodes.length; i++) {
      const entry = parsed.nodes[i];
      if (!isPlainRecord(entry)) return false;

      const faceId = entry.faceId;
      if (typeof faceId !== 'number' || !Number.isInteger(faceId) || faceId < 0) return false;
      if (totalCount > 0 && faceId >= totalCount) return false;

      const validatedNode = validateOverlayTreeNode(entry.node, 0);
      if (!validatedNode) return false;

      nextTrees.set(faceId, validatedNode);
    }

    this.totalTriangleCount = totalCount;
    this.tree = { trees: nextTrees };
    this.markFullRebuild();
    return true;
  }
}
