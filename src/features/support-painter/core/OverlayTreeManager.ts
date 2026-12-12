import * as THREE from 'three';
import { getTriangleCount, getTriangleVertices } from './geometryUtils';
import {
  extractLeafTriangles,
  hasPaintedLeaf,
  pickLeafRegionInNode,
  propagateConformingSplits,
  subdivideFaceByPlane,
  subdivideFaceBySphere,
} from './overlayTreeSubdivision';
import type {
  BaryCoord,
  EdgeAdjacencyLookup,
  OverlayTree,
  OverlayTreeNode,
  OverlayTreeSerializedV2,
  SubTriangleLeaf,
} from './types';

const MAX_DESERIALIZE_DEPTH = 16;
const MAX_REGION_ID_LENGTH = 256;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateOverlayTreeNode(raw: unknown, depth: number): OverlayTreeNode | null {
  if (depth > MAX_DESERIALIZE_DEPTH || !isPlainRecord(raw)) return null;

  const node: OverlayTreeNode = {};

  if (raw.regionId !== undefined) {
    if (typeof raw.regionId !== 'string' || raw.regionId.length > MAX_REGION_ID_LENGTH) return null;
    node.regionId = raw.regionId;
  }

  if (raw.splitEdge !== undefined) {
    if (raw.splitEdge !== 0 && raw.splitEdge !== 1 && raw.splitEdge !== 2) return null;
    node.splitEdge = raw.splitEdge;
  }

  if (raw.splitRatio !== undefined) {
    if (typeof raw.splitRatio !== 'number' || !Number.isFinite(raw.splitRatio) || raw.splitRatio <= 0 || raw.splitRatio >= 1) {
      return null;
    }
    node.splitRatio = raw.splitRatio;
  }

  if (raw.splitType !== undefined) {
    if (raw.splitType !== 0 && raw.splitType !== 1 && raw.splitType !== 2 && raw.splitType !== 3) {
      return null;
    }
    node.splitType = raw.splitType;
  }

  if (raw.splitEdges !== undefined) {
    if (
      !Array.isArray(raw.splitEdges) ||
      raw.splitEdges.length !== 3 ||
      typeof raw.splitEdges[0] !== 'boolean' ||
      typeof raw.splitEdges[1] !== 'boolean' ||
      typeof raw.splitEdges[2] !== 'boolean'
    ) {
      return null;
    }
    node.splitEdges = [raw.splitEdges[0], raw.splitEdges[1], raw.splitEdges[2]];
  }

  const hasChildren = raw.children !== undefined;
  const hasLeft = raw.leftChild !== undefined;
  const hasRight = raw.rightChild !== undefined;

  if (hasChildren && (hasLeft || hasRight)) return null;
  if (hasLeft !== hasRight) return null;

  if (hasChildren) {
    if (!Array.isArray(raw.children) || raw.children.length < 2 || raw.children.length > 4) {
      return null;
    }
    if (
      (node.splitType === 1 && raw.children.length !== 2) ||
      (node.splitType === 2 && raw.children.length !== 3) ||
      (node.splitType === 3 && raw.children.length !== 4)
    ) {
      return null;
    }
    const validatedChildren: OverlayTreeNode[] = [];
    for (let i = 0; i < raw.children.length; i++) {
      const child = validateOverlayTreeNode(raw.children[i], depth + 1);
      if (!child) return null;
      validatedChildren.push(child);
    }
    node.children = validatedChildren;
  }

  if (hasLeft && hasRight) {
    const left = validateOverlayTreeNode(raw.leftChild, depth + 1);
    const right = validateOverlayTreeNode(raw.rightChild, depth + 1);
    if (!left || !right) return null;
    node.leftChild = left;
    node.rightChild = right;
  }

  return node;
}

/**
 * Per-model barycentric subdivision tree manager for surface support painting.
 * Subdivides touched macro-triangles logically without mutating the base `BufferGeometry`.
 */
export class OverlayTreeManager {
  private tree: OverlayTree = { trees: new Map() };
  private totalTriangleCount = 0;
  private onChangeListeners = new Set<() => void>();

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
  }

  public loadTree(tree: OverlayTree): void {
    this.tree = tree;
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

  public subdivideAndPaintSphere(
    faceIds: number[],
    center: THREE.Vector3,
    radius: number,
    geometry: THREE.BufferGeometry,
    regionId: string,
    adjacencyMap?: EdgeAdjacencyLookup,
    maxDepth: number = 5,
  ): void {
    const triCount = getTriangleCount(geometry);
    if (triCount === 0 || faceIds.length === 0) return;

    const vA = new THREE.Vector3();
    const vB = new THREE.Vector3();
    const vC = new THREE.Vector3();
    const isErase = regionId === 'erase';
    const touchedFaces = new Set<number>();

    for (let i = 0; i < faceIds.length; i++) {
      const faceId = faceIds[i];
      if (faceId < 0 || faceId >= triCount) continue;
      if (!getTriangleVertices(geometry, faceId, vA, vB, vC)) continue;

      const existing = this.tree.trees.get(faceId);
      if (isErase && !existing) continue;

      const root: OverlayTreeNode = existing ?? {};
      subdivideFaceBySphere(root, vA, vB, vC, center, radius, regionId, maxDepth);

      if (hasPaintedLeaf(root)) {
        this.tree.trees.set(faceId, root);
        touchedFaces.add(faceId);
      } else {
        this.tree.trees.delete(faceId);
      }
    }

    if (adjacencyMap && touchedFaces.size > 0) {
      propagateConformingSplits(this.tree.trees, touchedFaces, adjacencyMap, maxDepth + 2);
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
  ): void {
    const triCount = getTriangleCount(geometry);
    if (triCount === 0 || faceIds.length === 0) return;

    const vA = new THREE.Vector3();
    const vB = new THREE.Vector3();
    const vC = new THREE.Vector3();
    const isErase = regionId === 'erase';
    const touchedFaces = new Set<number>();

    for (let i = 0; i < faceIds.length; i++) {
      const faceId = faceIds[i];
      if (faceId < 0 || faceId >= triCount) continue;
      if (!getTriangleVertices(geometry, faceId, vA, vB, vC)) continue;

      const existing = this.tree.trees.get(faceId);
      if (isErase && !existing) continue;

      const root: OverlayTreeNode = existing ?? {};
      subdivideFaceByPlane(root, vA, vB, vC, planePoint, planeNormal, regionId, maxDepth);

      if (hasPaintedLeaf(root)) {
        this.tree.trees.set(faceId, root);
        touchedFaces.add(faceId);
      } else {
        this.tree.trees.delete(faceId);
      }
    }

    if (adjacencyMap && touchedFaces.size > 0) {
      propagateConformingSplits(this.tree.trees, touchedFaces, adjacencyMap, maxDepth + 2);
    }
  }

  public splitNode(
    _faceId: number,
    node: OverlayTreeNode,
    splitEdge: 0 | 1 | 2,
    splitRatio: number,
  ): void {
    if (node.leftChild || node.rightChild || (node.children && node.children.length > 0)) {
      throw new Error('Cannot split a node that is already subdivided');
    }

    const inheritedRegion = node.regionId;
    node.regionId = undefined;
    node.splitEdge = splitEdge;
    node.splitRatio = splitRatio;
    node.splitType = 1;
    node.leftChild = { regionId: inheritedRegion };
    node.rightChild = { regionId: inheritedRegion };
  }

  public paintMacroFace(faceId: number, regionId: string): void {
    if (regionId === 'erase') {
      this.clearFace(faceId);
      return;
    }
    this.tree.trees.set(faceId, { regionId });
  }

  public paintMacroFacesBatch(faceIds: Iterable<number>, regionId: string): void {
    if (regionId === 'erase') {
      for (const faceId of faceIds) this.tree.trees.delete(faceId);
      return;
    }
    for (const faceId of faceIds) this.tree.trees.set(faceId, { regionId });
  }

  public clearFace(faceId: number): void {
    this.tree.trees.delete(faceId);
  }

  public reassignRegion(oldRegionId: string, newRegionId: string): void {
    const visit = (node: OverlayTreeNode) => {
      if (node.regionId === oldRegionId) node.regionId = newRegionId;
      if (node.children) {
        for (let i = 0; i < node.children.length; i++) visit(node.children[i]);
      } else if (node.leftChild || node.rightChild) {
        if (node.leftChild) visit(node.leftChild);
        if (node.rightChild) visit(node.rightChild);
      }
    };
    this.tree.trees.forEach((root) => visit(root));
  }

  public clearRegion(regionId: string): void {
    const facesToDelete: number[] = [];
    const stripRegion = (n: OverlayTreeNode) => {
      if (n.regionId === regionId) n.regionId = undefined;
      if (n.children) {
        for (let i = 0; i < n.children.length; i++) stripRegion(n.children[i]);
      } else if (n.leftChild || n.rightChild) {
        if (n.leftChild) stripRegion(n.leftChild);
        if (n.rightChild) stripRegion(n.rightChild);
      }
    };

    this.tree.trees.forEach((root, faceId) => {
      stripRegion(root);
      if (!hasPaintedLeaf(root)) facesToDelete.push(faceId);
    });
    for (const faceId of facesToDelete) this.tree.trees.delete(faceId);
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
    return true;
  }
}
