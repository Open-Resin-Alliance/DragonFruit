/**
 * Exports JS-vs-native parity fixtures for the persistent native placement
 * session (plan step 7).
 *
 * Run from the repo root:
 *   npx tsx --import ./scripts/test-unit/register.mjs scripts/export-placement-session-fixture.ts
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import * as THREE from 'three';

import { accelerateGeometry, initializeBVH } from '@/utils/bvh';
import { getSettings, setSettings } from '@/supports/Settings/state';
import { createDefaultSettings } from '@/supports/Settings/types';
import type { SupportSettings } from '@/supports/Settings/types';
import { createEmptySupportCollections } from '@/supports/supportTypeRegistry';
import {
    createDefaultAutoSupportSettings,
    normalizeAutoSupportSettings,
    resolveEffectiveAutoNormalSynthesis,
} from '@/supports/autoSupport/settings';
import type { AutoSupportSettings, SizingBand } from '@/supports/autoSupport/settings';
import { activeSizingBand } from '@/supports/autoSupport/parameterSizing';
import { setSupportBlockedTriangles } from '@/supports/autoSupport/supportBlockers';
import { createOwnedDraft } from '@/supports/autoSupport/supportDraft';
import {
    collectFanShaftPoints,
    fanLeafToHost,
    mergeNearbyTrunkRoots,
    type FanLeafResult,
    type FanShaftPoint,
} from '@/supports/autoSupport/autoPlace';
import {
    buildDraftSnapshotDto,
    type PlacementSessionDraft,
    type PlacementSessionDeltaOp,
    type PlacementSessionFanPlaceJob,
    type PlacementSessionRootMergeOptions,
    type PlacementSessionSettings,
} from '@/supports/autoSupport/nativePlacementSession';
import { PlacedTipSpatialIndex, seedTipIndexFromSupportState } from '@/supports/autoSupport/placedTipSpatialIndex';
import type { ContactCone } from '@/supports/SupportPrimitives/ContactCone/types';
import type { Knot, Leaf, Roots, SupportOrigin, SupportState, Trunk, Vec3 } from '@/supports/types';

const FIXTURE_DIR = resolve('rust/dragonfruit-auto-support/tests/fixtures');

function emptyState(): SupportState {
    return {
        ...createEmptySupportCollections(),
        selectedId: null,
        hoveredId: null,
    } as SupportState;
}

function cone(id: string, x: number, y: number, z: number, normal: Vec3 = { x: 0, y: 0, z: -1 }): ContactCone {
    return {
        id,
        pos: { x, y, z },
        normal,
        surfaceNormal: normal,
        profile: {
            type: 'disk',
            contactDiameterMm: 0.28,
            bodyDiameterMm: 1,
            lengthMm: 2,
            penetrationMm: 0,
            diskThicknessMm: 0.1,
            maxStandoffMm: 1.5,
            standoffAngleThreshold: Math.PI / 4,
        },
    };
}

function addRootAndTrunk(
    state: SupportState,
    id: string,
    modelId: string,
    x: number,
    y: number,
    bottomZ: number,
    topZ: number,
    tipZ: number,
    diameter = 1,
): void {
    const rootId = `r-${id}`;
    state.roots[rootId] = {
        id: rootId,
        modelId,
        transform: { pos: { x, y, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
        diameter: 2,
        diskHeight: 0.5,
        coneHeight: 1,
    } as Roots;
    state.trunks[id] = {
        id,
        typeId: 'trunk',
        modelId,
        origin: 'standalone',
        rootId,
        segments: [{
            id: `seg-${id}`,
            diameter,
            bottomJoint: { id: `jb-${id}`, pos: { x, y, z: bottomZ }, diameter: diameter + 0.1 },
            topJoint: { id: `jt-${id}`, pos: { x, y, z: topZ }, diameter: diameter + 0.1 },
        }],
        contactCone: cone(`cc-${id}`, x, y, tipZ),
    } as Trunk;
}

function makeBoxMesh(
    sizeX: number,
    sizeY: number,
    sizeZ: number,
    translate: [number, number, number],
): THREE.Mesh {
    initializeBVH();
    const geometry = new THREE.BoxGeometry(sizeX, sizeY, sizeZ).toNonIndexed();
    geometry.translate(translate[0], translate[1], translate[2]);
    geometry.computeVertexNormals();
    accelerateGeometry(geometry);
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    return mesh;
}

function makeCombinedBoxMesh(
    boxes: Array<{ size: [number, number, number]; translate: [number, number, number] }>,
): THREE.Mesh {
    initializeBVH();
    const parts = boxes.map(({ size, translate }) => {
        const geo = new THREE.BoxGeometry(size[0], size[1], size[2]).toNonIndexed();
        geo.translate(translate[0], translate[1], translate[2]);
        return geo;
    });
    let total = 0;
    for (const part of parts) total += part.getAttribute('position').count * 3;
    const positions = new Float32Array(total);
    let offset = 0;
    for (const part of parts) {
        const arr = part.getAttribute('position').array as Float32Array;
        positions.set(arr, offset);
        offset += arr.length;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.computeVertexNormals();
    accelerateGeometry(geometry);
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    return mesh;
}

function worldTriangleSoup(mesh: THREE.Mesh): number[] {
    mesh.updateMatrixWorld(true);
    const geometry = mesh.geometry;
    const pos = geometry.getAttribute('position');
    const index = geometry.getIndex();
    const out: number[] = [];
    const v = new THREE.Vector3();
    const push = (i: number) => {
        v.fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld);
        out.push(Math.fround(v.x), Math.fround(v.y), Math.fround(v.z));
    };
    if (index) {
        for (let i = 0; i < index.count; i++) push(index.getX(i));
    } else {
        for (let i = 0; i < pos.count; i++) push(i);
    }
    return out;
}

function resolveSessionSettings(autoSettings: AutoSupportSettings): PlacementSessionSettings {
    const appSettings: SupportSettings = getSettings();
    const effective = resolveEffectiveAutoNormalSynthesis(autoSettings, {
        enabled: appSettings.devToolsEnabled,
        leafRimSlackDeg: appSettings.devTools?.leafRimSlackDeg,
    });
    const band = activeSizingBand(autoSettings);
    const gridEnabled = Boolean(appSettings.grid?.enabled);
    const minBranch = appSettings.grid?.minBranchAngleDeg ?? 60;
    const maxMemberAngle = gridEnabled
        ? Math.max(0, Math.min(90, 90 - minBranch))
        : 45;
    const devTools = appSettings.devToolsEnabled === true ? appSettings.devTools : undefined;
    return {
        shaftDiameterMm: band.shaftDiameterMm,
        tipContactDiameterMm: band.tipContactDiameterMm,
        tipBodyDiameterMm: appSettings.tip.bodyDiameterMm,
        tipLengthMm: band.tipLengthMm,
        tipPenetrationMm: band.tipPenetrationMm,
        rootsDiameterMm: band.rootDiameterMm,
        rootsDiskHeightMm: band.rootDiskHeightMm,
        rootsConeHeightMm: band.rootConeHeightMm,
        tipConeAngleMode: appSettings.tip.coneAngleMode ?? 'normal',
        tipAdaptiveConeAngleOffsetDeg: appSettings.tip.adaptiveConeAngleOffsetDeg ?? 30,
        memberHostShaftRatio: autoSettings.memberHostShaftRatio,
        normalSynthesisMode: effective.mode,
        leafCapOrbit: effective.leafCapOrbit,
        leafRimSlackDeg: effective.leafRimSlackDeg,
        edgeSafeguards: effective.edgeSafeguards,
        gridEnabled,
        gridMinBranchAngleDeg: minBranch,
        maxMemberAngleFromVerticalDeg: maxMemberAngle,
        ...(devTools
            ? {
                normalSampleRadiusScale: devTools.normalSampleRadiusScale,
                normalFlatThresholdDeg: devTools.normalFlatThresholdDeg,
                normalCreaseThresholdDeg: devTools.normalCreaseThresholdDeg,
                normalDeadbandScale: devTools.normalDeadbandScale,
            }
            : {}),
        blockedTriangleIndices: [],
    };
}

function bandDto(band: SizingBand) {
    return {
        shaftDiameterMm: band.shaftDiameterMm,
        tipContactDiameterMm: band.tipContactDiameterMm,
        tipLengthMm: band.tipLengthMm,
        tipPenetrationMm: band.tipPenetrationMm,
        rootDiameterMm: band.rootDiameterMm,
    };
}

// ---------------------------------------------------------------------------
// Instrumented owned draft: records the JS mutation log with full entities,
// including add→remove rollback pairs, so expected delta ops can be compared.
// ---------------------------------------------------------------------------

interface RawOp {
    kind: string;
    collectionKey: string;
    id: string;
    typeId?: string;
    entity?: unknown;
}

const TYPE_ID_BY_COLLECTION: Record<string, string> = {
    leaves: 'leaf',
    branches: 'branch',
    trunks: 'trunk',
    sticks: 'stick',
    twigs: 'twig',
    braces: 'brace',
    kickstands: 'kickstand',
};
const PRIMITIVE_KEYS = new Set(['roots', 'knots']);
const COLLECTION_KEYS = new Set([
    'roots', 'knots', 'leaves', 'branches', 'trunks', 'sticks', 'twigs', 'braces', 'kickstands',
]);

function deepClone<T>(value: T): T {
    return value === undefined ? value : JSON.parse(JSON.stringify(value)) as T;
}

function createInstrumentedDraft(state: SupportState): { draft: SupportState; ops: RawOp[] } {
    const owned = createOwnedDraft(state) as unknown as Record<string | symbol, any>;
    const logSymbol = Object.getOwnPropertySymbols(owned)
        .find((symbol) => Array.isArray(owned[symbol]));
    const ops: RawOp[] = [];
    if (logSymbol) {
        const log = owned[logSymbol] as Array<Record<string, any>>;
        const originalPush = log.push.bind(log);
        Object.defineProperty(log, 'push', {
            configurable: true,
            value: (entry: Record<string, any>) => {
                const collectionKey = entry.collectionKey as string | undefined;
                const id = entry.id as string | undefined;
                if (collectionKey && id) {
                    if (entry.kind === 'addEntity' || entry.kind === 'replaceEntity') {
                        const entity = owned[collectionKey]?.[id];
                        ops.push({
                            kind: entry.kind,
                            collectionKey,
                            id,
                            typeId: TYPE_ID_BY_COLLECTION[collectionKey],
                            entity: deepClone(entity),
                        });
                    } else if (entry.kind === 'addPrimitive' || entry.kind === 'replacePrimitive') {
                        const entity = owned[collectionKey]?.[id];
                        ops.push({
                            kind: entry.kind,
                            collectionKey,
                            id,
                            entity: deepClone(entity),
                        });
                    } else if (entry.kind === 'removeEntity') {
                        ops.push({
                            kind: 'removeEntity',
                            collectionKey,
                            id,
                            typeId: TYPE_ID_BY_COLLECTION[collectionKey],
                        });
                    } else if (entry.kind === 'removePrimitive') {
                        ops.push({ kind: 'removePrimitive', collectionKey, id });
                    }
                }
                return originalPush(entry);
            },
        });
    }
    return { draft: owned as unknown as SupportState, ops };
}

// ---------------------------------------------------------------------------
// Normalization: replace random UUID ids with stable labels, strip builder
// settingsCodeHex, and round numbers to 9 decimals.
// ---------------------------------------------------------------------------

function roundNumber(value: number): number {
    if (!Number.isFinite(value)) return value;
    return Math.round(value * 1e9) / 1e9;
}

function roundDeep<T>(value: T): T {
    if (Array.isArray(value)) return value.map((entry) => roundDeep(entry)) as unknown as T;
    if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
            out[key] = roundDeep(entry);
        }
        return out as T;
    }
    if (typeof value === 'number') return roundNumber(value) as unknown as T;
    return value;
}

function normalizeEntity(entity: Record<string, unknown>, label: string): Record<string, unknown> {
    const out = deepClone(entity);
    const jointLabels = new Map<string, string>();
    const segments = Array.isArray(out.segments) ? out.segments as Array<Record<string, unknown>> : [];
    for (let i = 0; i < segments.length; i++) {
        const segment = segments[i];
        segment.id = `${label}:seg:${i}`;
        for (const field of ['bottomJoint', 'topJoint']) {
            const joint = segment[field] as Record<string, unknown> | undefined;
            if (joint && typeof joint.id === 'string') {
                if (!jointLabels.has(joint.id)) {
                    jointLabels.set(joint.id, `${label}:joint:${jointLabels.size}`);
                }
                joint.id = jointLabels.get(joint.id);
            }
        }
    }
    const contactCone = out.contactCone as Record<string, unknown> | undefined;
    if (contactCone && typeof contactCone === 'object') {
        if ('id' in contactCone) contactCone.id = `${label}:cone`;
        if (typeof contactCone.socketJointId === 'string') {
            contactCone.socketJointId = jointLabels.get(contactCone.socketJointId) ?? `${label}:socketJoint`;
        }
    }
    if ('id' in out) out.id = label;
    delete out.settingsCodeHex;
    return roundDeep(out);
}

interface NormalizationContext {
    entityLabelByRawId: Map<string, string>;
    nextOpIndex: number;
}

function normalizeDeltaOps(
    rawOps: RawOp[],
    ctx: NormalizationContext = { entityLabelByRawId: new Map(), nextOpIndex: 0 },
): { ops: PlacementSessionDeltaOp[]; ctx: NormalizationContext } {
    const ops: PlacementSessionDeltaOp[] = [];
    for (const raw of rawOps) {
        const opIndex = ctx.nextOpIndex++;
        if (raw.kind === 'addEntity' || raw.kind === 'replaceEntity') {
            const label = `op${opIndex}:${raw.typeId ?? raw.collectionKey}`;
            if (raw.kind === 'addEntity') ctx.entityLabelByRawId.set(raw.id, label);
            const entity = normalizeEntity(raw.entity as Record<string, unknown>, label);
            ops.push({
                kind: raw.kind,
                collectionKey: raw.collectionKey,
                id: label,
                typeId: raw.typeId,
                entity,
            });
        } else if (raw.kind === 'removeEntity') {
            ops.push({
                kind: raw.kind,
                collectionKey: raw.collectionKey,
                id: ctx.entityLabelByRawId.get(raw.id) ?? raw.id,
                typeId: raw.typeId,
            });
        } else if (raw.kind === 'addPrimitive' || raw.kind === 'replacePrimitive') {
            const entity = deepClone(raw.entity) as Record<string, unknown>;
            delete entity.settingsCodeHex;
            ops.push({
                kind: raw.kind,
                collectionKey: raw.collectionKey,
                id: raw.id,
                entity: roundDeep(entity),
            });
        } else {
            ops.push({
                kind: raw.kind,
                collectionKey: raw.collectionKey,
                id: raw.id,
            });
        }
    }
    return { ops, ctx };
}

function normalizeFanResult(
    result: FanLeafResult,
    ctx: NormalizationContext,
): Record<string, unknown> {
    if (result.ok) {
        return roundDeep({
            ok: true,
            kind: result.kind,
            hostTypeId: result.hostTypeId,
            hostId: result.hostId,
            entityId: ctx.entityLabelByRawId.get(result.entityId) ?? result.entityId,
            distMm: result.distMm,
            angleDeg: result.angleDeg,
        });
    }
    return roundDeep({
        ok: false,
        reason: result.reason,
        ...(result.nearestHostMm !== undefined ? { nearestHostMm: result.nearestHostMm } : {}),
        ...(result.nearestSteepMm !== undefined ? { nearestSteepMm: result.nearestSteepMm } : {}),
        ...(result.steepAngleDeg !== undefined ? { steepAngleDeg: result.steepAngleDeg } : {}),
    });
}

// ---------------------------------------------------------------------------
// Fan fixture cases
// ---------------------------------------------------------------------------

interface FanFixtureCase {
    name: string;
    mesh: string;
    settings: PlacementSessionSettings;
    draft: PlacementSessionDraft;
    job: PlacementSessionFanPlaceJob;
    version: number;
    expected: {
        results: Record<string, unknown>[];
        ops: PlacementSessionDeltaOp[];
    };
}

function baseHostState(hostId: string, x: number, y: number, bottomZ: number, topZ: number): SupportState {
    const state = emptyState();
    addRootAndTrunk(state, hostId, 'm', x, y, bottomZ, topZ, topZ + 0.5);
    return state;
}

function shaftPointsDto(points: FanShaftPoint[]) {
    return points.map((p) => ({
        hostTypeId: p.hostTypeId,
        hostId: p.hostId,
        ...(p.segmentId !== undefined ? { segmentId: p.segmentId } : {}),
        ...(p.t !== undefined ? { t: p.t } : {}),
        pos: [p.pos.x, p.pos.y, p.pos.z] as [number, number, number],
        diameter: p.diameter,
    }));
}

function makeFanCase(args: {
    name: string;
    meshKey: string;
    mesh: THREE.Mesh;
    draft: SupportState;
    target: Vec3;
    jobs?: number;
    knotIdPrefix: string;
    fanRadiusMm?: number;
    gridHostFanRadiusMm?: number;
    maxAngleDeg?: number;
    maxAttachments?: number;
    origin?: SupportOrigin;
    hostOrder?: 'steepest' | 'nearest';
    rescueSpanOverrideMm?: number | null;
    excludeHostIds?: string[];
    autoSettings?: AutoSupportSettings;
    shaftPointsMode?: 'explicit' | 'absent';
    tipOptions?: { tipIndex?: boolean; allowSupersede?: boolean };
    blockedTriangleIndices?: number[];
    prepare?: (state: SupportState) => { jsTipIndex?: PlacedTipSpatialIndex };
    jobsOverride?: Array<{
        target: Vec3;
        knotIdPrefix: string;
        shaftPointsMode?: 'explicit' | 'absent';
        tipOptions?: { tipIndex?: boolean; allowSupersede?: boolean };
    }>;
    postJob?: (state: SupportState, step: number) => void;
}): FanFixtureCase {
    const autoSettings = normalizeAutoSupportSettings(args.autoSettings ?? createDefaultAutoSupportSettings());
    const band = activeSizingBand(autoSettings);
    const effective = resolveEffectiveAutoNormalSynthesis(autoSettings, {
        enabled: getSettings().devToolsEnabled,
        leafRimSlackDeg: getSettings().devTools?.leafRimSlackDeg,
    });
    const baseSettings = resolveSessionSettings(autoSettings);
    if (args.blockedTriangleIndices) {
        baseSettings.blockedTriangleIndices = [...args.blockedTriangleIndices];
    }
    const gridHostIds: string[] = [];
    const fanRadiusMm = args.fanRadiusMm ?? 6;
    const gridHostFanRadiusMm = args.gridHostFanRadiusMm ?? 6;
    const maxAngleDeg = args.maxAngleDeg ?? 45;
    const maxAttachments = args.maxAttachments ?? 6;
    const hostOrder = args.hostOrder ?? 'steepest';

    // Work on a mutable copy that mirrors the fixture's starting snapshot.
    const startState = structuredClone(args.draft);
    const freshDraft = buildDraftSnapshotDto(startState, 'm');
    const { draft: working, ops } = createInstrumentedDraft(startState);
    const prepared = args.prepare ? args.prepare(working) : {};
    const jsTipIndex = prepared.jsTipIndex;

    const jobPlans = args.jobsOverride ?? [{
        target: args.target,
        knotIdPrefix: args.knotIdPrefix,
        shaftPointsMode: args.shaftPointsMode ?? 'explicit',
        tipOptions: args.tipOptions,
    }];
    const dtoJobs: PlacementSessionFanPlaceJob[] = [];
    const rawResults: Array<Record<string, unknown>> = [];
    let current = working;

    for (let step = 0; step < jobPlans.length; step++) {
        const plan = jobPlans[step];
        const pool = collectFanShaftPoints(
            current,
            { x: plan.target.x, y: plan.target.y },
            Math.max(fanRadiusMm, gridHostFanRadiusMm),
        );
        const useAbsent = plan.shaftPointsMode === 'absent';
        const tipOptions = plan.tipOptions ? {
            ...(jsTipIndex ? { tipIndex: jsTipIndex } : {}),
            ...(plan.tipOptions.allowSupersede !== undefined ? { allowSupersede: plan.tipOptions.allowSupersede } : {}),
        } : undefined;
        const result = fanLeafToHost(
            plan.target,
            'm',
            pool,
            new Set(gridHostIds),
            plan.knotIdPrefix,
            fanRadiusMm,
            gridHostFanRadiusMm,
            maxAngleDeg,
            maxAttachments,
            current,
            args.mesh,
            args.origin ?? 'overhang',
            hostOrder,
            args.rescueSpanOverrideMm === null || args.rescueSpanOverrideMm !== undefined
                ? (args.rescueSpanOverrideMm === null ? Number.POSITIVE_INFINITY : args.rescueSpanOverrideMm)
                : undefined,
            args.excludeHostIds ? new Set(args.excludeHostIds) : undefined,
            autoSettings,
            undefined,
            undefined,
            tipOptions,
        );
        if (result.ok) current = result.draft;
        args.postJob?.(current, step);
        rawResults.push(result as unknown as Record<string, unknown>);
        dtoJobs.push({
            modelId: 'm',
            target: [plan.target.x, plan.target.y, plan.target.z],
            ...(useAbsent ? {} : { shaftPoints: shaftPointsDto(pool) }),
            gridHostIds: [...gridHostIds],
            knotIdPrefix: plan.knotIdPrefix,
            fanRadiusMm,
            gridHostFanRadiusMm,
            maxAngleDeg,
            maxAttachments,
            origin: args.origin ?? 'overhang',
            hostOrder,
            ...(args.rescueSpanOverrideMm !== undefined ? { rescueSpanOverrideMm: args.rescueSpanOverrideMm } : {}),
            ...(args.excludeHostIds ? { excludeHostIds: [...args.excludeHostIds] } : {}),
            autoSettingsBand: bandDto(band),
            leafCapOrbit: effective.leafCapOrbit,
            leafRimSlackDeg: effective.leafRimSlackDeg,
            edgeSafeguards: effective.edgeSafeguards,
            normalSynthesisMode: effective.mode,
            memberHostShaftRatio: autoSettings.memberHostShaftRatio,
            ...(plan.tipOptions ? {
                tipOptions: {
                    tipIndex: Boolean(jsTipIndex),
                    ...(plan.tipOptions.allowSupersede !== undefined ? { allowSupersede: plan.tipOptions.allowSupersede } : {}),
                },
            } : {}),
        });
    }

    const normalized = normalizeDeltaOps(ops);
    const expectedResults = rawResults.map((res) => normalizeFanResult(
        res as unknown as FanLeafResult,
        normalized.ctx,
    ));
    return {
        name: args.name,
        mesh: args.meshKey,
        settings: baseSettings,
        draft: freshDraft,
        job: dtoJobs[0],
        ...(dtoJobs.length > 1 ? { jobs: dtoJobs } : {}),
        version: 0,
        expected: {
            results: expectedResults,
            ops: normalized.ops,
        },
    };
}

function buildFanFixture(): Record<string, unknown> {
    const appSettings = getSettings();
    const auto = normalizeAutoSupportSettings(createDefaultAutoSupportSettings());
    const boxMesh = makeBoxMesh(10, 10, 10, [0, 0, 15]); // underside z=10, sides x/y = ±5
    const floorMesh = makeBoxMesh(20, 20, 2, [0, 0, -5]); // top z=-4, clear of supports
    const stepMesh = makeCombinedBoxMesh([
        { size: [20, 20, 10], translate: [0, 0, 15] }, // underside z=10
        { size: [0.6, 0.1, 0.2], translate: [3.5, 0, 9.9] }, // underside z=9.8
    ]);
    const wallMesh = makeBoxMesh(2, 20, 20, [-1, 0, 5]); // face at x=0

    const cases: FanFixtureCase[] = [];

    // (a) clear short leaf on the box underside; shaft points collected by native draft.
    {
        const state = baseHostState('h-a', 3.2, 0, 7.0, 9.0);
        cases.push(makeFanCase({
            name: 'a_clear_short_leaf',
            meshKey: 'box',
            mesh: boxMesh,
            draft: state,
            target: { x: 3.5, y: 0, z: 10 },
            knotIdPrefix: 'fa',
            fanRadiusMm: 6,
            gridHostFanRadiusMm: 6,
            shaftPointsMode: 'absent',
        }));
    }

    // (b) long span routes to a hosted branch (mirrors autoLeafCapOrbit branch case).
    {
        const state = baseHostState('h-branch', 4.85, 0, 1.5, 3.5);
        cases.push(makeFanCase({
            name: 'b_long_branch_crossing_span',
            meshKey: 'box',
            mesh: boxMesh,
            draft: state,
            target: { x: 4.88, y: 0, z: 10 },
            knotIdPrefix: 'fb',
            fanRadiusMm: 8,
            gridHostFanRadiusMm: 8,
            maxAngleDeg: 45,
            maxAttachments: 6,
        }));
    }

    // (c) blocked contact: every mesh triangle painted as a support blocker.
    {
        const state = baseHostState('h-c', 3.2, 0, 1.5, 7.5);
        const triCount = boxMesh.geometry.getAttribute('position').count / 3;
        const allTris = Array.from({ length: triCount }, (_, i) => i);
        setSupportBlockedTriangles('m', allTris);
        try {
            cases.push(makeFanCase({
                name: 'c_blocked_contact_mask',
                meshKey: 'box',
                mesh: boxMesh,
                draft: state,
                target: { x: 3.5, y: 0, z: 10 },
                knotIdPrefix: 'fc',
                blockedTriangleIndices: allTris,
            }));
        } finally {
            setSupportBlockedTriangles('m', []);
        }
    }

    // (d) host at attachment capacity.
    {
        const state = baseHostState('h-d', 3.2, 0, 1.5, 7.5);
        state.knots['kd-existing'] = {
            id: 'kd-existing',
            parentShaftId: 'seg-h-d',
            t: 0.5,
            pos: { x: 3.2, y: 0, z: 4.5 },
            diameter: 1.1,
        } as Knot;
        state.leaves['ld-existing'] = {
            id: 'ld-existing',
            typeId: 'leaf',
            modelId: 'm',
            origin: 'overhang',
            parentKnotId: 'kd-existing',
            contactCone: cone('cd-existing', 3.2, 0, 6),
        } as Leaf;
        cases.push(makeFanCase({
            name: 'd_capacity_full_host',
            meshKey: 'box',
            mesh: boxMesh,
            draft: state,
            target: { x: 3.5, y: 0, z: 10 },
            knotIdPrefix: 'fd',
            maxAttachments: 1,
        }));
    }

    // (e1) sameZ refusal: host samples sit at/above the target height.
    {
        const state = baseHostState('h-ez', 3.2, 0, 9.9, 11.5);
        cases.push(makeFanCase({
            name: 'e1_same_z_refusal',
            meshKey: 'box',
            mesh: boxMesh,
            draft: state,
            target: { x: 3.5, y: 0, z: 10 },
            knotIdPrefix: 'fez',
        }));
    }

    // (e2) angle refusal: steep angle beyond a tight max angle.
    {
        const state = baseHostState('h-ea', 3.5, 0, 1.5, 5.5);
        cases.push(makeFanCase({
            name: 'e2_angle_refusal',
            meshKey: 'box',
            mesh: boxMesh,
            draft: state,
            target: { x: 0, y: 0, z: 10 },
            knotIdPrefix: 'fea',
            fanRadiusMm: 6,
            gridHostFanRadiusMm: 6,
            maxAngleDeg: 10,
        }));
    }

    // (f) nearest host order with continuous segment samples.
    {
        const state = baseHostState('h-f', 0, 0, 1, 7);
        cases.push(makeFanCase({
            name: 'f_nearest_continuous',
            meshKey: 'box',
            mesh: boxMesh,
            draft: state,
            target: { x: 2.5, y: 0, z: 10 },
            knotIdPrefix: 'ff',
            hostOrder: 'nearest',
            fanRadiusMm: 8,
            gridHostFanRadiusMm: 8,
            maxAngleDeg: 45,
        }));
    }

    // (g) nearest continuous path snaps to an existing knot and reuses it.
    {
        const state = baseHostState('h-g', 0, 0, 1, 7);
        state.knots['kg-existing'] = {
            id: 'kg-existing',
            parentShaftId: 'seg-h-g',
            t: 1,
            pos: { x: 0, y: 0, z: 7 },
            diameter: 1.1,
        } as Knot;
        cases.push(makeFanCase({
            name: 'g_reused_knot',
            meshKey: 'box',
            mesh: boxMesh,
            draft: state,
            target: { x: 1.2, y: 0, z: 10 },
            knotIdPrefix: 'fg',
            hostOrder: 'nearest',
            fanRadiusMm: 8,
            gridHostFanRadiusMm: 8,
            maxAngleDeg: 45,
        }));
    }

    // (h) a second overhang job supersedes the leaf the first job placed.
    {
        const state = baseHostState('h-h', 3.2, 0.2, 6.5, 8.8);
        let jsTipIndex: PlacedTipSpatialIndex | undefined = new PlacedTipSpatialIndex();
        cases.push(makeFanCase({
            name: 'h_supersede_overhang_leaf',
            meshKey: 'step',
            mesh: stepMesh,
            draft: state,
            target: { x: 3.5, y: 0.2, z: 10 },
            knotIdPrefix: 'fh1',
            fanRadiusMm: 6,
            gridHostFanRadiusMm: 6,
            prepare: () => {
                jsTipIndex = new PlacedTipSpatialIndex();
                return { jsTipIndex };
            },
            jobsOverride: [
                {
                    target: { x: 3.5, y: 0.2, z: 10 },
                    knotIdPrefix: 'fh1',
                    tipOptions: { tipIndex: true, allowSupersede: true },
                },
                {
                    target: { x: 3.5, y: 0, z: 9.8 },
                    knotIdPrefix: 'fh2',
                    tipOptions: { tipIndex: true, allowSupersede: true },
                },
            ],
        }));
    }

    // (w) wall normal / static case on the vertical box wall (x=0).
    {
        const state = emptyState();
        addRootAndTrunk(state, 'h-w', 'm', 2.5, 0, 1, 4, 4.5);
        cases.push(makeFanCase({
            name: 'w_wall_target',
            meshKey: 'wall',
            mesh: wallMesh,
            draft: state,
            target: { x: 0, y: 0, z: 8 },
            knotIdPrefix: 'fw',
            fanRadiusMm: 8,
            gridHostFanRadiusMm: 8,
            maxAngleDeg: 45,
        }));
    }
    void floorMesh;
    void appSettings;

    const settings = resolveSessionSettings(auto);
    return {
        modelId: 'm',
        settings,
        meshes: {
            box: {
                cacheKey: 'placement-parity-fan-box',
                soup: worldTriangleSoup(boxMesh),
                cellSizeMm: 0.5,
                marginCells: 2,
                maxSdfCells: 200_000,
                determinantSign: 1,
                clearances: [],
            },
            floor: {
                cacheKey: 'placement-parity-fan-floor',
                soup: worldTriangleSoup(floorMesh),
                cellSizeMm: 0.5,
                marginCells: 2,
                maxSdfCells: 200_000,
                determinantSign: 1,
                clearances: [],
            },
            step: {
                cacheKey: 'placement-parity-fan-step',
                soup: worldTriangleSoup(stepMesh),
                cellSizeMm: 0.5,
                marginCells: 2,
                maxSdfCells: 200_000,
                determinantSign: 1,
                clearances: [],
            },
            wall: {
                cacheKey: 'placement-parity-fan-wall',
                soup: worldTriangleSoup(wallMesh),
                cellSizeMm: 0.5,
                marginCells: 2,
                maxSdfCells: 200_000,
                determinantSign: 1,
                clearances: [],
            },
        },
        cases,
    };
}

// ---------------------------------------------------------------------------
// Root merge fixture cases
// ---------------------------------------------------------------------------

interface RootMergeFixtureCase {
    name: string;
    meshKey: string;
    settings: PlacementSessionSettings;
    draft: PlacementSessionDraft;
    options: PlacementSessionRootMergeOptions;
    version: number;
    expected: {
        merged: number;
        mergedTrunkIds: string[];
        refusals: Record<string, number>;
        ops: PlacementSessionDeltaOp[];
    };
}

function snapshotState(xB: number, tipDX = 0): SupportState {
    const state = emptyState();
    state.roots['r-A'] = {
        id: 'r-A', modelId: 'm',
        transform: { pos: { x: 0, y: 0, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
        diameter: 2.5, diskHeight: 0.5, coneHeight: 0.5,
    } as Roots;
    state.roots['r-B'] = {
        id: 'r-B', modelId: 'm',
        transform: { pos: { x: xB, y: 0, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
        diameter: 2.5, diskHeight: 0.5, coneHeight: 0.5,
    } as Roots;
    state.trunks.A = {
        id: 'A', typeId: 'trunk', modelId: 'm', origin: 'standalone', rootId: 'r-A',
        segments: [{
            id: 'seg-A', diameter: 1,
            bottomJoint: { id: 'j0-A', pos: { x: 0, y: 0, z: 1 }, diameter: 1 },
            topJoint: { id: 'j1-A', pos: { x: 0, y: 0, z: 11.5 }, diameter: 1 },
        }],
        contactCone: cone('c-A', 0, 0, 12),
    } as Trunk;
    state.trunks.B = {
        id: 'B', typeId: 'trunk', modelId: 'm', origin: 'standalone', rootId: 'r-B',
        segments: [{
            id: 'seg-B', diameter: 1,
            bottomJoint: { id: 'j0-B', pos: { x: xB, y: 0, z: 1 }, diameter: 1 },
            topJoint: { id: 'j1-B', pos: { x: xB, y: 0, z: 9.5 }, diameter: 1 },
        }],
        contactCone: cone('c-B', xB + tipDX, 0, 10),
    } as Trunk;
    state.knots['kB'] = {
        id: 'kB', parentShaftId: 'seg-B', t: 0.5, pos: { x: xB, y: 0, z: 5 }, diameter: 1.1,
    } as Knot;
    state.leaves['lB'] = {
        id: 'lB', typeId: 'leaf', modelId: 'm', origin: 'standalone', parentKnotId: 'kB',
        contactCone: cone('clB', xB + tipDX, 0, 10.5),
    } as Leaf;
    return state;
}

function makeRootMergeCase(args: {
    name: string;
    meshKey: string;
    mesh: THREE.Mesh;
    state: SupportState;
    fanRadiusMm: number;
    maxAngleDeg: number;
    maxAttachments: number;
    preserveManual?: boolean;
    preserveGridColumns?: boolean;
    useTipIndex?: boolean;
}): RootMergeFixtureCase {
    const autoSettings = normalizeAutoSupportSettings(createDefaultAutoSupportSettings());
    const band = activeSizingBand(autoSettings);
    const effective = resolveEffectiveAutoNormalSynthesis(autoSettings, {
        enabled: getSettings().devToolsEnabled,
        leafRimSlackDeg: getSettings().devTools?.leafRimSlackDeg,
    });
    const caseSettings = resolveSessionSettings(autoSettings);
    const startState = structuredClone(args.state);
    const freshDraft = buildDraftSnapshotDto(startState, 'm');
    const { draft: working, ops } = createInstrumentedDraft(startState);
    let tipIndex: PlacedTipSpatialIndex | undefined;
    if (args.useTipIndex) {
        tipIndex = seedTipIndexFromSupportState(startState, 'm', band.tipContactDiameterMm);
    }
    const result = mergeNearbyTrunkRoots(working, 'm', {
        mesh: args.mesh,
        gridHostIds: new Set<string>(),
        preserveGridColumns: args.preserveGridColumns ?? false,
        preserveManual: args.preserveManual ?? true,
        maxAttachments: args.maxAttachments,
        maxAngleDeg: args.maxAngleDeg,
        fanRadiusMm: args.fanRadiusMm,
        gridHostFanRadiusMm: 2.5,
        autoSettings,
        ...(tipIndex ? { tipIndex } : {}),
    });
    const normalized = normalizeDeltaOps(ops);
    const options: PlacementSessionRootMergeOptions = {
        maxAngleDeg: args.maxAngleDeg,
        maxAttachments: args.maxAttachments,
        fanRadiusMm: args.fanRadiusMm,
        gridHostFanRadiusMm: 2.5,
        gridHostIds: [],
        preserveGridColumns: args.preserveGridColumns ?? false,
        preserveManual: args.preserveManual ?? true,
        autoSettingsBand: bandDto(band),
        leafCapOrbit: effective.leafCapOrbit,
        leafRimSlackDeg: effective.leafRimSlackDeg,
        edgeSafeguards: effective.edgeSafeguards,
        normalSynthesisMode: effective.mode,
        memberHostShaftRatio: autoSettings.memberHostShaftRatio,
        useTipIndex: Boolean(args.useTipIndex),
    };
    return {
        name: args.name,
        meshKey: args.meshKey,
        settings: caseSettings,
        draft: freshDraft,
        options,
        version: 0,
        expected: {
            merged: result.merged,
            mergedTrunkIds: [...result.mergedTrunkIds],
            refusals: { ...result.refusals },
            ops: normalized.ops,
        },
    };
}

function buildRootMergeFixture(): Record<string, unknown> {
    const auto = normalizeAutoSupportSettings(createDefaultAutoSupportSettings());
    const floor = makeBoxMesh(40, 40, 2, [0, 0, -5]); // top z=-4, below every support
    const obstacle = makeBoxMesh(1, 6, 12, [1, 0, 6]); // wall between x=0 and x=2.2
    const settings = resolveSessionSettings(auto);
    const cases: RootMergeFixtureCase[] = [];

    // Case 1: co-located pair with four contacts and hosted leaves; merges onto A.
    {
        const state = snapshotState(2);
        // Own tip plus three hosted leaves fan out in four azimuths from A.
        state.trunks.B.contactCone = cone('c-B', 2.2, 0, 10.2);
        state.knots = {
            kB1: { id: 'kB1', parentShaftId: 'seg-B', t: 0.35, pos: { x: 2, y: 0.4, z: 4 }, diameter: 1.1 },
            kB2: { id: 'kB2', parentShaftId: 'seg-B', t: 0.6, pos: { x: 2, y: -0.4, z: 6 }, diameter: 1.1 },
            kB3: { id: 'kB3', parentShaftId: 'seg-B', t: 0.85, pos: { x: 2, y: 0, z: 8 }, diameter: 1.1 },
        } as unknown as SupportState['knots'];
        state.leaves = {
            lB1: {
                id: 'lB1', typeId: 'leaf', modelId: 'm', origin: 'standalone', parentKnotId: 'kB1',
                contactCone: cone('clB1', 0, 2.0, 10.3),
            } as Leaf,
            lB2: {
                id: 'lB2', typeId: 'leaf', modelId: 'm', origin: 'standalone', parentKnotId: 'kB2',
                contactCone: cone('clB2', -1.8, 0, 10.1),
            } as Leaf,
            lB3: {
                id: 'lB3', typeId: 'leaf', modelId: 'm', origin: 'standalone', parentKnotId: 'kB3',
                contactCone: cone('clB3', 0, -2.0, 9.9),
            } as Leaf,
        } as unknown as SupportState['leaves'];
        cases.push(makeRootMergeCase({
            name: 'co_located_four_contacts',
            meshKey: 'floor',
            mesh: floor,
            state,
            fanRadiusMm: 8,
            maxAngleDeg: 45,
            maxAttachments: 12,
            preserveManual: false,
        }));
    }

    // Case 2: mesh wall between the survivor shaft and the victim's contacts
    // rolls the merge back.
    {
        const state = snapshotState(2.2);
        cases.push(makeRootMergeCase({
            name: 'blocked_pair_rollback',
            meshKey: 'obstacle',
            mesh: obstacle,
            state,
            fanRadiusMm: 8,
            maxAngleDeg: 45,
            maxAttachments: 12,
            preserveManual: false,
        }));
    }

    // Case 3: multi-contact partial refusal inside an owned draft (created
    // members are rolled back and the refusal is tallied).
    {
        const state = snapshotState(2);
        state.knots = {
            kB1: { id: 'kB1', parentShaftId: 'seg-B', t: 0.3, pos: { x: 2, y: 0, z: 4 }, diameter: 1.1 },
            kB2: { id: 'kB2', parentShaftId: 'seg-B', t: 0.5, pos: { x: 2, y: 0, z: 5 }, diameter: 1.1 },
        } as unknown as SupportState['knots'];
        state.leaves = {
            lBClose: {
                id: 'lBClose', typeId: 'leaf', modelId: 'm', origin: 'standalone', parentKnotId: 'kB1',
                contactCone: cone('clBClose', 2, 0, 5),
            } as Leaf,
            lBFar: {
                id: 'lBFar', typeId: 'leaf', modelId: 'm', origin: 'standalone', parentKnotId: 'kB2',
                contactCone: cone('clBFar', 20, 0, 4),
            } as Leaf,
        } as unknown as SupportState['leaves'];
        cases.push(makeRootMergeCase({
            name: 'multi_contact_partial_refusal_rollback',
            meshKey: 'floor',
            mesh: floor,
            state,
            fanRadiusMm: 8,
            maxAngleDeg: 45,
            maxAttachments: 12,
            preserveManual: false,
        }));
    }

    // Case 4: same as case 1 with a live tip index (registers/unregisters the
    // re-fanned members in lockstep with JS).
    {
        const state = snapshotState(2);
        state.trunks.B.contactCone = cone('c-B', 2.2, 0, 10.2);
        state.knots = {
            kB1: { id: 'kB1', parentShaftId: 'seg-B', t: 0.35, pos: { x: 2, y: 0.4, z: 4 }, diameter: 1.1 },
            kB2: { id: 'kB2', parentShaftId: 'seg-B', t: 0.6, pos: { x: 2, y: -0.4, z: 6 }, diameter: 1.1 },
        } as unknown as SupportState['knots'];
        state.leaves = {
            lB1: {
                id: 'lB1', typeId: 'leaf', modelId: 'm', origin: 'standalone', parentKnotId: 'kB1',
                contactCone: cone('clB1', 0, 2.0, 10.3),
            } as Leaf,
            lB2: {
                id: 'lB2', typeId: 'leaf', modelId: 'm', origin: 'standalone', parentKnotId: 'kB2',
                contactCone: cone('clB2', -1.8, 0, 10.1),
            } as Leaf,
        } as unknown as SupportState['leaves'];
        cases.push(makeRootMergeCase({
            name: 'co_located_with_tip_index',
            meshKey: 'floor',
            mesh: floor,
            state,
            fanRadiusMm: 8,
            maxAngleDeg: 45,
            maxAttachments: 12,
            preserveManual: false,
            useTipIndex: true,
        }));
    }

    return {
        modelId: 'm',
        settings,
        meshes: {
            floor: {
                cacheKey: 'placement-parity-root-floor',
                soup: worldTriangleSoup(floor),
                cellSizeMm: 0.5,
                marginCells: 2,
                maxSdfCells: 400_000,
                determinantSign: 1,
                clearances: [],
            },
            obstacle: {
                cacheKey: 'placement-parity-root-obstacle',
                soup: worldTriangleSoup(obstacle),
                cellSizeMm: 0.5,
                marginCells: 2,
                maxSdfCells: 200_000,
                determinantSign: 1,
                clearances: [],
            },
        },
        cases,
    };
}

function main(): void {
    const previous = getSettings();
    try {
        initializeBVH();
        setSettings(createDefaultSettings());
        setSupportBlockedTriangles('m', []);
        mkdirSync(FIXTURE_DIR, { recursive: true });
        const fan = buildFanFixture();
        writeFileSync(resolve(FIXTURE_DIR, 'fan_parity.json'), `${JSON.stringify(fan, null, 2)}\n`);
        const root = buildRootMergeFixture();
        writeFileSync(resolve(FIXTURE_DIR, 'root_merge_parity.json'), `${JSON.stringify(root, null, 2)}\n`);
        console.log('Exported placement session parity fixtures to', FIXTURE_DIR);
    } finally {
        setSettings(previous);
    }
}

main();
