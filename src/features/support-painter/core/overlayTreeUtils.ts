import { getChildTriangleSpecs, ROOT_A, ROOT_B, ROOT_C } from './overlayTreeSubdivision';
import type { BaryCoord, OverlayTreeNode } from './types';

export {
  computeMacroFaceEdgeMask,
  emitFaceLeavesScalar,
  extractLeafPositions,
  extractLeafTriangles,
  pickLeafRegionScalar,
  type ScalarLeafVisitor,
} from './overlayTreeLeafEmitter';

export interface RawOverlayLeaf {
  node: OverlayTreeNode;
  a: BaryCoord;
  b: BaryCoord;
  c: BaryCoord;
}

const MAX_DESERIALIZE_DEPTH = 16;
const MAX_REGION_ID_LENGTH = 256;

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validates a deserialized v2 `OverlayTreeNode` subtree within depth and schema bounds. */
export function validateOverlayTreeNode(raw: unknown, depth: number): OverlayTreeNode | null {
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
    if (raw.splitType !== 0 && raw.splitType !== 1 && raw.splitType !== 2 && raw.splitType !== 3) return null;
    node.splitType = raw.splitType;
  }
  if (raw.splitEdges !== undefined) {
    if (
      !Array.isArray(raw.splitEdges) || raw.splitEdges.length !== 3 ||
      typeof raw.splitEdges[0] !== 'boolean' || typeof raw.splitEdges[1] !== 'boolean' || typeof raw.splitEdges[2] !== 'boolean'
    ) return null;
    node.splitEdges = [raw.splitEdges[0], raw.splitEdges[1], raw.splitEdges[2]];
  }

  const hasChildren = raw.children !== undefined;
  const hasLeft = raw.leftChild !== undefined;
  const hasRight = raw.rightChild !== undefined;
  if (hasChildren && (hasLeft || hasRight)) return null;
  if (hasLeft !== hasRight) return null;

  if (hasChildren) {
    if (!Array.isArray(raw.children) || raw.children.length < 2 || raw.children.length > 4) return null;
    if (
      (node.splitType === 1 && raw.children.length !== 2) ||
      (node.splitType === 2 && raw.children.length !== 3) ||
      (node.splitType === 3 && raw.children.length !== 4)
    ) return null;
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

/** Deep-clones an `OverlayTreeNode` subtree (or returns `null` for nullish input). */
export function cloneOverlayTreeNode(
  node: OverlayTreeNode | null | undefined,
): OverlayTreeNode | null {
  if (!node) return null;
  const copy: OverlayTreeNode = {};
  if (node.splitEdge !== undefined) copy.splitEdge = node.splitEdge;
  if (node.splitRatio !== undefined) copy.splitRatio = node.splitRatio;
  if (node.splitType !== undefined) copy.splitType = node.splitType;
  if (node.splitEdges !== undefined) {
    copy.splitEdges = [node.splitEdges[0], node.splitEdges[1], node.splitEdges[2]];
  }
  if (node.regionId !== undefined) copy.regionId = node.regionId;
  if (node.children !== undefined) {
    copy.children = node.children.map((child) => cloneOverlayTreeNode(child)!);
  }
  if (node.leftChild !== undefined) copy.leftChild = cloneOverlayTreeNode(node.leftChild)!;
  if (node.rightChild !== undefined) copy.rightChild = cloneOverlayTreeNode(node.rightChild)!;
  return copy;
}

/**
 * Deep-clones an `OverlayTreeNode` while replacing leaf `regionId` values mapped
 * by original leaf object identity in `leafRegionMap`. Never mutates `node`.
 */
export function cloneOverlayTreeNodeWithLeafMap(
  node: OverlayTreeNode,
  leafRegionMap: ReadonlyMap<OverlayTreeNode, string | undefined>,
): OverlayTreeNode {
  const copy: OverlayTreeNode = {};
  if (node.splitEdge !== undefined) copy.splitEdge = node.splitEdge;
  if (node.splitRatio !== undefined) copy.splitRatio = node.splitRatio;
  if (node.splitType !== undefined) copy.splitType = node.splitType;
  if (node.splitEdges !== undefined) {
    copy.splitEdges = [node.splitEdges[0], node.splitEdges[1], node.splitEdges[2]];
  }
  if (leafRegionMap.has(node)) {
    const nextId = leafRegionMap.get(node);
    if (nextId !== undefined) copy.regionId = nextId;
  } else if (node.regionId !== undefined) {
    copy.regionId = node.regionId;
  }
  if (node.children !== undefined) {
    copy.children = node.children.map((child) => cloneOverlayTreeNodeWithLeafMap(child, leafRegionMap));
  }
  if (node.leftChild !== undefined) {
    copy.leftChild = cloneOverlayTreeNodeWithLeafMap(node.leftChild, leafRegionMap);
  }
  if (node.rightChild !== undefined) {
    copy.rightChild = cloneOverlayTreeNodeWithLeafMap(node.rightChild, leafRegionMap);
  }
  return copy;
}

/** Structural deep equality check for two nullable `OverlayTreeNode` subtrees. */
export function overlayTreeNodesEqual(
  a: OverlayTreeNode | null | undefined,
  b: OverlayTreeNode | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (
    a.regionId !== b.regionId ||
    a.splitEdge !== b.splitEdge ||
    a.splitRatio !== b.splitRatio ||
    a.splitType !== b.splitType
  ) {
    return false;
  }
  const aEdges = a.splitEdges;
  const bEdges = b.splitEdges;
  if (Boolean(aEdges) !== Boolean(bEdges)) return false;
  if (aEdges && bEdges && (aEdges[0] !== bEdges[0] || aEdges[1] !== bEdges[1] || aEdges[2] !== bEdges[2])) {
    return false;
  }
  const aKids = a.children;
  const bKids = b.children;
  if (Boolean(aKids) !== Boolean(bKids)) return false;
  if (aKids && bKids) {
    if (aKids.length !== bKids.length) return false;
    for (let i = 0; i < aKids.length; i++) {
      if (!overlayTreeNodesEqual(aKids[i], bKids[i])) return false;
    }
  }
  return overlayTreeNodesEqual(a.leftChild, b.leftChild) && overlayTreeNodesEqual(a.rightChild, b.rightChild);
}

/** Returns `true` if any leaf under `node` carries a painted (non-erased) region ID. */
export function hasPaintedLeaf(node: OverlayTreeNode | undefined): boolean {
  if (!node) return false;
  if (node.children && node.children.length > 0) return node.children.some(hasPaintedLeaf);
  if (node.leftChild || node.rightChild) {
    return Boolean((node.leftChild && hasPaintedLeaf(node.leftChild)) || (node.rightChild && hasPaintedLeaf(node.rightChild)));
  }
  return Boolean(node.regionId && node.regionId !== 'erase');
}

function isLeafNode(node: OverlayTreeNode): boolean {
  return !(node.children && node.children.length > 0) && !node.leftChild && !node.rightChild;
}

function normalizedLeafRegion(node: OverlayTreeNode): string | undefined {
  return node.regionId && node.regionId !== 'erase' ? node.regionId : undefined;
}

/**
 * Bottom-up subtree simplification: collapses any internal node whose children are all
 * leaves sharing an identical painted/unpainted `regionId` back into a single leaf.
 */
export function collapseHomogeneousSubtrees(node: OverlayTreeNode): OverlayTreeNode {
  if (node.children && node.children.length > 0) {
    for (let i = 0; i < node.children.length; i++) collapseHomogeneousSubtrees(node.children[i]);
    if (node.children.every(isLeafNode)) {
      const first = normalizedLeafRegion(node.children[0]);
      if (node.children.every((child) => normalizedLeafRegion(child) === first)) {
        node.regionId = first;
        delete node.children;
        delete node.splitType;
        delete node.splitEdge;
        delete node.splitEdges;
        delete node.splitRatio;
      }
    }
    return node;
  }
  if (node.leftChild && node.rightChild) {
    collapseHomogeneousSubtrees(node.leftChild);
    collapseHomogeneousSubtrees(node.rightChild);
    if (isLeafNode(node.leftChild) && isLeafNode(node.rightChild)) {
      const leftReg = normalizedLeafRegion(node.leftChild);
      if (leftReg === normalizedLeafRegion(node.rightChild)) {
        node.regionId = leftReg;
        delete node.leftChild;
        delete node.rightChild;
        delete node.splitType;
        delete node.splitEdge;
        delete node.splitEdges;
        delete node.splitRatio;
      }
    }
  }
  return node;
}

/** Counts total leaf nodes under `node`. */
export function countOverlayLeaves(node: OverlayTreeNode): number {
  if (node.children && node.children.length > 0) {
    let total = 0;
    for (let i = 0; i < node.children.length; i++) total += countOverlayLeaves(node.children[i]);
    return total;
  }
  if (node.leftChild || node.rightChild) {
    return (node.leftChild ? countOverlayLeaves(node.leftChild) : 0) + (node.rightChild ? countOverlayLeaves(node.rightChild) : 0);
  }
  return 1;
}

/** Returns `true` if any leaf under `node` carries a region ID present in `lockedRegionIds`. */
export function hasLockedLeaf(
  node: OverlayTreeNode,
  lockedRegionIds?: ReadonlySet<string>,
): boolean {
  if (!lockedRegionIds || lockedRegionIds.size === 0) return false;
  if (node.children && node.children.length > 0) {
    for (let i = 0; i < node.children.length; i++) {
      if (hasLockedLeaf(node.children[i], lockedRegionIds)) return true;
    }
    return false;
  }
  if (node.leftChild || node.rightChild) {
    return Boolean(
      (node.leftChild && hasLockedLeaf(node.leftChild, lockedRegionIds)) ||
      (node.rightChild && hasLockedLeaf(node.rightChild, lockedRegionIds)),
    );
  }
  return Boolean(node.regionId && lockedRegionIds.has(node.regionId));
}

/** Overwrites `regionId` on every unlocked leaf under `node` while leaving locked leaves untouched. */
export function overwriteUnlockedLeaves(
  node: OverlayTreeNode,
  nextRegionId: string | undefined,
  lockedRegionIds?: ReadonlySet<string>,
): void {
  if (node.children && node.children.length > 0) {
    for (let i = 0; i < node.children.length; i++) {
      overwriteUnlockedLeaves(node.children[i], nextRegionId, lockedRegionIds);
    }
    return;
  }
  if (node.leftChild || node.rightChild) {
    if (node.leftChild) overwriteUnlockedLeaves(node.leftChild, nextRegionId, lockedRegionIds);
    if (node.rightChild) overwriteUnlockedLeaves(node.rightChild, nextRegionId, lockedRegionIds);
    return;
  }
  if (node.regionId && lockedRegionIds?.has(node.regionId)) return;
  node.regionId = nextRegionId;
}

/** Extracts raw leaf references and macro-barycentric coordinates without boundary-edge probing. */
export function collectRawLeaves(
  root: OverlayTreeNode,
  targetRegions?: ReadonlySet<string>,
): RawOverlayLeaf[] {
  const out: RawOverlayLeaf[] = [];
  const visit = (n: OverlayTreeNode, a: BaryCoord, b: BaryCoord, c: BaryCoord): void => {
    const children = getChildTriangleSpecs(n, a, b, c);
    if (children.length > 0) {
      for (let i = 0; i < children.length; i++) {
        visit(children[i].node, children[i].a, children[i].b, children[i].c);
      }
      return;
    }
    if (!n.regionId || n.regionId === 'erase') return;
    if (targetRegions && !targetRegions.has(n.regionId)) return;
    out.push({ node: n, a, b, c });
  };
  visit(root, ROOT_A, ROOT_B, ROOT_C);
  return out;
}
