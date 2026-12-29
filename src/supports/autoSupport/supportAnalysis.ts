import * as THREE from 'three';
import { geometryCentroidMm } from '@/features/printing/modelResinVolume';
import { getRaftSettingsForModel } from '../Rafts/Crenelated/RaftState';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import type { SupportState } from '../types';
import type { AutoPlaceWorkerPayload } from './autoPlace.worker.shared';
import { getCachedRepresentativeLayers } from './frameStressState';
import { supportBreakStrengthMpa, DEFAULT_RESIN_TENSILE_STRENGTH_MPA } from './greenMaterialCalibration';
import { evaluatePrintability, type PrintabilityReport } from './printability';
import { measurePoseStability, plateContactsFromStability, posedPositions } from './poseStability';
import { buildSupportGraph, solveSupportFrameStress, type SupportFrameStressReport } from './supportGraphStress';
import { evaluateToppleRisk, toppleRiskNeedsCoverage, type TopplePlacedTip, type ToppleRiskReport } from './toppleRisk';
import { FLOATING_Z_THRESHOLD_MM } from './supportStressReport';
import { normalizeAutoSupportSettings, resolveIslandPlacementPolicy } from './settings';
import { activeSizingBand, setActiveHardwareSizingContext } from './parameterSizing';

export interface SupportAnalysisProgress {
    phase: string;
    done: number;
    total: number;
}

export interface SupportAnalysisResult {
    frame: SupportFrameStressReport;
    printability: PrintabilityReport;
    topple: ToppleRiskReport | null;
}

function deserializeIslands(islands: AutoPlaceWorkerPayload['islands']): DetectedIsland[] {
    return (islands ?? []).map((island) => ({
        ...island,
        contact: new THREE.Vector3(island.contact.x, island.contact.y, island.contact.z),
        ...(island.subApexes
            ? { subApexes: island.subApexes.map((point) => ({ x: point.x, y: point.y, z: point.z })) }
            : {}),
    })) as DetectedIsland[];
}

const poseStabilityCache = new WeakMap<
    THREE.Mesh,
    {
        geometryUuid: string;
        linearAndZSig: string;
        hasRaft: boolean;
        baseTx: number;
        baseTy: number;
        stability: ReturnType<typeof measurePoseStability>;
    }
>();

function getCachedPoseStability(
    mesh: THREE.Mesh,
    hasRaft: boolean,
): ReturnType<typeof measurePoseStability> {
    mesh.updateMatrixWorld();
    const e = mesh.matrixWorld.elements;
    let linearAndZSig = '';
    for (let i = 0; i < 16; i++) {
        if (i === 12 || i === 13) continue;
        linearAndZSig += (linearAndZSig.length > 0 ? ',' : '') + Math.round(e[i] * 1e4);
    }
    const tx = e[12];
    const ty = e[13];
    const geometryUuid = mesh.geometry?.uuid ?? '';
    const cached = poseStabilityCache.get(mesh);
    if (
        cached
        && cached.geometryUuid === geometryUuid
        && cached.linearAndZSig === linearAndZSig
        && cached.hasRaft === hasRaft
    ) {
        const dx = tx - cached.baseTx;
        const dy = ty - cached.baseTy;
        if (Math.abs(dx) <= 1e-6 && Math.abs(dy) <= 1e-6) {
            return cached.stability;
        }
        return {
            ...cached.stability,
            ...(cached.stability.worstEdgePoint
                ? { worstEdgePoint: { x: cached.stability.worstEdgePoint.x + dx, y: cached.stability.worstEdgePoint.y + dy } }
                : {}),
            ...(cached.stability.bearingHull
                ? { bearingHull: cached.stability.bearingHull.map((p) => ({ x: p.x + dx, y: p.y + dy })) }
                : {}),
        };
    }
    const indexAttr = mesh.geometry.getIndex();
    const stability = measurePoseStability(
        posedPositions(mesh),
        indexAttr ? (indexAttr.array as ArrayLike<number>) : null,
        0,
        0,
        undefined,
        hasRaft,
    );
    poseStabilityCache.set(mesh, {
        geometryUuid,
        linearAndZSig,
        hasRaft,
        baseTx: tx,
        baseTy: ty,
        stability,
    });
    return stability;
}

function hasContact(snapshot: SupportState): boolean {
    return [snapshot.trunks, snapshot.branches, snapshot.leaves,
        snapshot.stumps, snapshot.sticks, snapshot.twigs]
        .some((collection) => Object.keys(collection ?? {}).length > 0);
}

/**
 * The frame/printability/topple pass the support panel used to run on the main
 * thread. It is pure apart from the seeded store/mesh/settings, so the worker
 * and the in-process fallback run the same code.
 */
export function runSupportAnalysis(
    payload: AutoPlaceWorkerPayload,
    mesh: THREE.Mesh | undefined,
    onProgress?: (progress: SupportAnalysisProgress) => void,
    cavityMesh?: THREE.Mesh,
): SupportAnalysisResult {
    const layerHeightMm = payload.layerHeightMm;
    const tensileStrengthMpa = payload.tensileStrengthMpa ?? DEFAULT_RESIN_TENSILE_STRENGTH_MPA;
    setActiveHardwareSizingContext(payload.hardwareContext ?? null);

    onProgress?.({ phase: 'Sampling layers', done: 0, total: 1 });
    const profile = mesh
        ? getCachedRepresentativeLayers(mesh, layerHeightMm, cavityMesh, { includeGrowth: false })
        : undefined;
    onProgress?.({ phase: 'Sampling layers', done: 1, total: 1 });

    onProgress?.({ phase: 'Building support graph', done: 0, total: 1 });
    const graph = buildSupportGraph(payload.baseState, payload.modelId);
    onProgress?.({ phase: 'Building support graph', done: 1, total: 1 });

    onProgress?.({ phase: 'Solving frame', done: 0, total: 1 });
    const areaPerSupportMm2 = payload.analysis?.areaPerSupportMm2 ?? 10;
    const hasRaft = getRaftSettingsForModel(payload.modelId).bottomMode !== 'off';
    const poseStability = mesh ? getCachedPoseStability(mesh, hasRaft) : null;
    const frame = solveSupportFrameStress(graph, profile, {
        areaPerSupportMm2,
        supportStrengthMpa: supportBreakStrengthMpa(tensileStrengthMpa),
        memberStrengthMpa: tensileStrengthMpa,
        plateContacts: plateContactsFromStability(poseStability),
        taperedConeStress: true,
    });
    onProgress?.({ phase: 'Solving frame', done: 1, total: 1 });

    onProgress?.({ phase: 'Stability', done: 0, total: 1 });
    const topple = mesh ? computeLiveToppleRisk(
        mesh,
        profile,
        poseStability,
        payload.baseState,
        payload.modelId,
        supportBreakStrengthMpa(tensileStrengthMpa),
        frame.maxTipRockingMm,
        frame.tipCount > 0 || hasContact(payload.baseState),
    ) : null;
    onProgress?.({ phase: 'Stability', done: 1, total: 1 });

    onProgress?.({ phase: 'Printability', done: 0, total: 1 });
    // Same policy resolution as the placement run: printability skips the islands
    // the run intentionally left uncovered.
    const definedOverrides = payload.settingsOverride
        ? Object.fromEntries(Object.entries(payload.settingsOverride).filter(([, v]) => v !== undefined))
        : {};
    const autoSettings = normalizeAutoSupportSettings({
        ...(payload.appSettings?.autoSupport ?? {}),
        ...definedOverrides,
    });
    const policyLayerHeightMm =
        typeof payload.layerHeightMm === 'number' && Number.isFinite(payload.layerHeightMm) && payload.layerHeightMm > 0
            ? payload.layerHeightMm
            : 0.05;
    const placementPolicy = resolveIslandPlacementPolicy({
        ...autoSettings,
        tipContactDiameterMm: activeSizingBand(autoSettings).tipContactDiameterMm,
        layerHeightMm: policyLayerHeightMm,
    });
    const excludedIslandIds = payload.baseState?.intentionallyUncoveredIslandIdsByModel?.[payload.modelId];
    const printability = evaluatePrintability({
        islands: deserializeIslands(payload.islands),
        placementPolicy,
        excludedIslandIds,
        snapshot: payload.baseState,
        modelId: payload.modelId,
        areaPerSupportMm2,
        profile,
        poseDragMomentMm3: payload.analysis?.poseDragMomentMm3,
        toppleCoverageNeeded: topple
            ? toppleRiskNeedsCoverage(topple)
            : Boolean(payload.analysis?.toppleCoverageNeeded),
        frame: {
            maxTipUtilizationPct: frame.maxTipUtilizationPct,
            maxMemberUtilizationPct: frame.maxMemberUtilizationPct,
            memberEvaluation: frame.memberEvaluation,
            peelMomentsBalanced: frame.peelMomentsBalanced,
        },
    });
    onProgress?.({ phase: 'Printability', done: 1, total: 1 });

    return { frame, printability, topple };
}

function collectTopplePlacedTips(snapshot: SupportState, modelId: string): TopplePlacedTip[] {
    const tips: TopplePlacedTip[] = [];
    const addCone = (cone?: { pos?: { x: number; y: number; z: number }; profile?: { contactDiameterMm?: number } }) => {
        if (!cone?.pos) return;
        tips.push({ pos: cone.pos, contactDiameterMm: cone.profile?.contactDiameterMm ?? 0.28 });
    };
    const addDisk = (disk?: { pos?: { x: number; y: number; z: number }; contactDiameterMm?: number }) => {
        if (!disk?.pos) return;
        tips.push({ pos: disk.pos, contactDiameterMm: disk.contactDiameterMm ?? 0.28 });
    };
    for (const trunk of Object.values(snapshot.trunks ?? {})) {
        if (trunk.modelId === modelId) addCone(trunk.contactCone);
    }
    for (const branch of Object.values(snapshot.branches ?? {})) {
        if (branch.modelId === modelId) addCone(branch.contactCone);
    }
    for (const leaf of Object.values(snapshot.leaves ?? {})) {
        if (leaf.modelId === modelId) addCone(leaf.contactCone);
    }
    for (const stump of Object.values(snapshot.stumps ?? {})) {
        if (stump.modelId === modelId) addCone(stump.contactCone);
    }
    for (const stick of Object.values(snapshot.sticks ?? {})) {
        if (stick.modelId !== modelId) continue;
        addCone(stick.contactConeA);
        addCone(stick.contactConeB);
    }
    for (const twig of Object.values(snapshot.twigs ?? {})) {
        if (twig.modelId !== modelId) continue;
        addDisk(twig.contactDiskA);
        addDisk(twig.contactDiskB);
    }
    return tips;
}

/** The live topple estimate the panel showed: the same mesh/profile inputs,
 *  reusing `poseStability` so the worker does not measure it twice. */
function computeLiveToppleRisk(
    mesh: THREE.Mesh,
    profile: Parameters<typeof evaluateToppleRisk>[0]['profile'],
    poseStability: ReturnType<typeof measurePoseStability> | null,
    snapshot: SupportState,
    modelId: string,
    supportStrengthMpa: number,
    rockingMm: number,
    hasSupports: boolean,
): ToppleRiskReport | null {
    if (!mesh.geometry || !poseStability) return null;
    if (!hasSupports && poseStability.plateZMm > FLOATING_Z_THRESHOLD_MM) {
        return null;
    }
    const edgeNormal = poseStability.worstEdgeNormal;
    if (
        !poseStability.worstEdgePoint
        || !edgeNormal
        || Math.hypot(edgeNormal.x, edgeNormal.y) <= 1e-6
        || poseStability.bearingAreaMm2 <= 0
    ) {
        return null;
    }
    const localCentroid = geometryCentroidMm(mesh.geometry);
    if (!localCentroid) return null;
    mesh.updateMatrixWorld();
    const worldCentroid = new THREE.Vector3(localCentroid.x, localCentroid.y, localCentroid.z)
        .applyMatrix4(mesh.matrixWorld);
    const placedTips = collectTopplePlacedTips(snapshot, modelId);
    return evaluateToppleRisk({
        profile,
        centroid: { x: worldCentroid.x, y: worldCentroid.y, z: worldCentroid.z },
        edge: { point: poseStability.worstEdgePoint, normal: edgeNormal },
        bearingAreaMm2: poseStability.bearingAreaMm2,
        contactDepthMm: poseStability.contactDepthMm,
        frameRockingMm: rockingMm,
        bearingHull: poseStability.bearingHull,
        placedTips,
        supportStrengthMpa,
    });
}
