import * as THREE from 'three';
import { v4 as uuidv4 } from 'uuid';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import type {
    Joint,
    Roots,
    Segment,
    SupportState,
    Trunk,
    Vec3,
} from '../../types';
import type { AutoSupportBracingSettings, SizingBand } from '../settings';
import { getJointDiameter } from '../../constants';
import { SUPPORT_TYPES, type SupportCollectionKey } from '../../supportTypeRegistry';
import { draftAddEntity, draftAddPrimitive, draftRemoveEntity, draftRemovePrimitive, bumpDraftVersion } from '../supportDraft';
import { getOrCreateSDFCache } from '../../PlacementLogic/Pathfinding/SDFCachePool';
import { getFinalSocketPosition } from '../../SupportPrimitives/ContactCone/contactConeUtils';
import {
    collectLatticeFootprintSamples,
    generateLatticeScaffold,
    normalizeLatticeParams,
} from './generate';
import type { LatticeScaffold, LatticeStructureMode } from './types';

export interface LatticeScaffoldRequest {
    modelId: string;
    mode: LatticeStructureMode;
    islands: readonly DetectedIsland[];
    band: SizingBand;
    bracing: AutoSupportBracingSettings;
    latticeSpacingMm: number;
    mesh?: THREE.Mesh;
}

export function createLatticeScaffoldForModel(request: LatticeScaffoldRequest): LatticeScaffold | null {
    const { modelId, mode, islands, band, bracing, latticeSpacingMm, mesh } = request;
    const samples = collectLatticeFootprintSamples(islands);
    if (samples.length === 0) return null;

    const params = normalizeLatticeParams({
        spacingXYMm: Math.min(12, Math.max(2, latticeSpacingMm)),
        spacingZMm: Math.min(20, Math.max(2.5, bracing.patternIntervalMm)),
        pillarBottomDiameterMm: Math.max(0.8, band.shaftDiameterMm),
        rootDiameterMm: Math.max(1.2, band.rootDiameterMm),
        rootDiskHeightMm: Math.max(0.1, band.rootDiskHeightMm),
        rootConeHeightMm: Math.max(0.1, band.rootConeHeightMm),
        tipLengthMm: Math.max(0.5, band.tipLengthMm),
        // The scaffold is the dense lower band. The straight contact columns
        // continue above it to the model; this fraction has to leave enough
        // bottom height for the shared bracer's 45-degree brace rise.
        heightFraction: mode === 'hybrid' ? 0.82 : 0.95,
    });

    const sdf = mesh ? getOrCreateSDFCache(mesh) : null;
    const clearance = Math.max(0.25, Math.min(1.5, params.pillarBottomDiameterMm * 0.6 + 0.12));
    return generateLatticeScaffold({
        id: `lattice-${modelId}`,
        modelId,
        mode,
        params,
        samples,
        ...(sdf ? {
            columnBlocked: (x: number, y: number, z0: number, z1: number) =>
                sdf.segmentBlocked(x, y, z0 + 0.25, x, y, z1, clearance),
        } : {}),
    });
}

interface ContactSnapshot {
    cone: NonNullable<Trunk['contactCone']>;
    sourceId: string;
}

function collectModelContacts(draft: SupportState, modelId: string): ContactSnapshot[] {
    const contacts: ContactSnapshot[] = [];
    const push = (cone: unknown, sourceId: string) => {
        if (!cone || typeof cone !== 'object') return;
        contacts.push({ cone: cone as ContactSnapshot['cone'], sourceId });
    };
    for (const trunk of Object.values(draft.trunks ?? {})) {
        if (trunk.modelId === modelId) push(trunk.contactCone, trunk.id);
    }
    for (const branch of Object.values(draft.branches ?? {})) {
        if (branch.modelId === modelId) push(branch.contactCone, branch.id);
    }
    for (const leaf of Object.values(draft.leaves ?? {})) {
        if (leaf.modelId === modelId) push(leaf.contactCone, leaf.id);
    }
    for (const stump of Object.values(draft.stumps ?? {})) {
        if (stump.modelId === modelId) push(stump.contactCone, stump.id);
    }
    return contacts;
}

function rootIdFor(modelId: string, i: number, j: number): string {
    return `lattice-${modelId}-root-${i}-${j}`;
}

function trunkIdFor(modelId: string, i: number, j: number): string {
    return `lattice-${modelId}-post-${i}-${j}`;
}

function createBottomLatticeEntities(
    draft: SupportState,
    scaffold: LatticeScaffold,
    modelId: string,
    contactPositions: readonly { x: number; y: number }[],
): SupportState {
    const params = scaffold.params;
    const duplicateRadius = Math.max(0.45, params.pillarBottomDiameterMm * 0.75);
    let next = draft;

    for (const column of scaffold.columns) {
        // A straight contact column already owns this spot when a model
        // contact sits here; do not stack a second post on the same XY.
        if (contactPositions.some((contact) =>
            Math.hypot(contact.x - column.x, contact.y - column.y) < duplicateRadius)) {
            continue;
        }
        const rootId = rootIdFor(modelId, column.i, column.j);
        const root: Roots = {
            id: rootId,
            modelId,
            generatedBy: 'autoSupport',
            transform: {
                pos: { x: column.x, y: column.y, z: 0 },
                rot: { x: 0, y: 0, z: 0, w: 1 },
            },
            diameter: params.rootDiameterMm,
            diskHeight: params.rootDiskHeightMm,
            coneHeight: params.rootConeHeightMm,
        };
        next = draftAddPrimitive(next, 'roots', root);

        const trunkId = trunkIdFor(modelId, column.i, column.j);
        const diameter = params.pillarBottomDiameterMm;
        const joint: Joint = {
            id: `${trunkId}-j1`,
            pos: { x: column.x, y: column.y, z: column.topZ },
            diameter: getJointDiameter(diameter),
        };
        const segment: Segment = {
            id: `${trunkId}-s1`,
            diameter,
            topJoint: joint,
        };
        const trunk: Trunk = {
            id: trunkId,
            typeId: 'trunk',
            modelId,
            generatedBy: 'autoSupport',
            rootId,
            baseDiameterMm: diameter,
            segments: [segment],
        };
        next = draftAddEntity(next, 'trunk', trunk);
    }

    return next;
}

function removeOrganicModelSupports(
    draft: SupportState,
    modelId: string,
): SupportState {
    let next = draft;
    const removedSegmentIds = new Set<string>();
    for (const descriptor of SUPPORT_TYPES) {
        const collection = next[descriptor.location.key as SupportCollectionKey] as
            Record<string, { id: string; modelId?: string; segments?: Segment[] }> | undefined;
        if (!collection) continue;
        for (const entity of Object.values(collection)) {
            if (entity.modelId !== modelId) continue;
            for (const segment of entity.segments ?? []) removedSegmentIds.add(segment.id);
            next = draftRemoveEntity(next, descriptor.id, entity.id);
        }
    }
    for (const root of Object.values(next.roots ?? {})) {
        if (root.modelId === modelId) next = draftRemovePrimitive(next, 'roots', root.id);
    }
    for (const knot of Object.values(next.knots ?? {})) {
        if (removedSegmentIds.has(knot.parentShaftId)) {
            next = draftRemovePrimitive(next, 'knots', knot.id);
        }
    }
    return next;
}

/**
 * A contact support is a straight, plate-rooted trunk directly below the
 * contact socket. It does not fan: the cone at its top absorbs the local
 * surface direction.
 */
function addVerticalContactTrunk(
    draft: SupportState,
    modelId: string,
    sourceCone: NonNullable<Trunk['contactCone']>,
    socket: Vec3,
    band: SizingBand,
): SupportState | null {
    const shaftDiameter = Math.max(0.55, band.shaftDiameterMm);
    const rootDiskHeight = Math.max(0.1, band.rootDiskHeightMm);
    const rootConeHeight = Math.max(0.1, band.rootConeHeightMm);
    const rootTopZ = rootDiskHeight + rootConeHeight;
    if (socket.z <= rootTopZ + 0.05) return null;

    let next = draft;
    const rootId = uuidv4();
    const root: Roots = {
        id: rootId,
        modelId,
        generatedBy: 'autoSupport',
        transform: {
            pos: { x: socket.x, y: socket.y, z: 0 },
            rot: { x: 0, y: 0, z: 0, w: 1 },
        },
        diameter: Math.max(0.9, band.rootDiameterMm),
        diskHeight: rootDiskHeight,
        coneHeight: rootConeHeight,
    };
    next = draftAddPrimitive(next, 'roots', root);

    const joint: Joint = {
        id: uuidv4(),
        pos: socket,
        diameter: getJointDiameter(shaftDiameter),
    };
    const segment: Segment = {
        id: uuidv4(),
        diameter: shaftDiameter,
        topJoint: joint,
    };
    const contactCone = {
        ...sourceCone,
        id: uuidv4(),
        socketJointId: joint.id,
    };
    const trunk: Trunk = {
        id: uuidv4(),
        typeId: 'trunk',
        modelId,
        generatedBy: 'autoSupport',
        rootId,
        baseDiameterMm: shaftDiameter,
        segments: [segment],
        contactCone,
    };
    return draftAddEntity(next, 'trunk', trunk);
}

export interface LatticeAttachmentResult {
    draft: SupportState;
    scaffold: LatticeScaffold | null;
    convertedContacts: number;
    fallbackContacts: number;
    skippedReason?: 'no-contacts' | 'unsupported-graph' | 'no-scaffold';
}

/**
 * Replace a model's organic tree supports with:
 *  - straight, un-fanned contact trunks rooted directly under each socket;
 *  - a sparse floor-lattice of short grid posts (the dense lower band);
 * leaving regular auto-bracing to connect the posts/trunks below the lattice
 * ceiling into the diagonal lattice. All entities are ordinary roots, trunks
 * and braces.
 */
export function attachModelSupportsToLattice(
    draft: SupportState,
    scaffold: LatticeScaffold | null,
    modelId: string,
    band: SizingBand,
): LatticeAttachmentResult {
    if (!scaffold) {
        return { draft, scaffold: null, convertedContacts: 0, fallbackContacts: 0, skippedReason: 'no-scaffold' };
    }
    const contacts = collectModelContacts(draft, modelId);
    if (contacts.length === 0) {
        return { draft, scaffold: null, convertedContacts: 0, fallbackContacts: 0, skippedReason: 'no-contacts' };
    }
    // Cavity bridges are not plate-rooted to the lattice; keep that organic
    // graph intact rather than dropping interior support.
    const hasInteriorGraph = Object.values(draft.sticks ?? {}).some((entity) => entity.modelId === modelId)
        || Object.values(draft.twigs ?? {}).some((entity) => entity.modelId === modelId);
    if (hasInteriorGraph) {
        return { draft, scaffold: null, convertedContacts: 0, fallbackContacts: contacts.length, skippedReason: 'unsupported-graph' };
    }

    let next = removeOrganicModelSupports(draft, modelId);
    const sockets = contacts.map((contact) => getFinalSocketPosition(contact.cone));
    next = createBottomLatticeEntities(next, scaffold, modelId, sockets);

    let converted = 0;
    let fallback = 0;
    for (const contact of contacts) {
        const socket = getFinalSocketPosition(contact.cone);
        const withTrunk = addVerticalContactTrunk(next, modelId, contact.cone, socket, band);
        if (withTrunk === null) {
            fallback += 1;
        } else {
            next = withTrunk;
            converted += 1;
        }
    }

    bumpDraftVersion(next);
    return {
        draft: next,
        scaffold,
        convertedContacts: converted,
        fallbackContacts: fallback,
    };
}
