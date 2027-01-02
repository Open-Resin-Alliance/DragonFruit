import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { accelerateGeometry, initializeBVH } from '@/utils/bvh';
import { footprintFromPoints } from '@/volumeAnalysis/Islands/voxelFootprint';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import { cloneSupportState, resetKickstandsInState, resetStore } from '../../state';
import { getSettings, setSettings } from '../../Settings/state';
import { createDefaultSettings } from '../../Settings/types';
import { computeAutoSupportPlan } from '../autoPlace';
import { SIZING_BANDS, type AutoSupportSettings } from '../settings';
import { decodeSupportSettingsHex } from '../../Settings/supportSettingsCodec';
import type { SupportState } from '../../types';

function rotatedUnderside(): { mesh: THREE.Mesh; island: DetectedIsland } {
    initializeBVH();
    const geometry = new THREE.BoxGeometry(20, 20, 20);
    geometry.rotateX(THREE.MathUtils.degToRad(30));
    geometry.translate(0, 0, 20);
    accelerateGeometry(geometry);
    const mesh = new THREE.Mesh(geometry);
    mesh.updateMatrixWorld(true);

    const voxels: { x: number; y: number; z?: number }[] = [];
    for (let x = -10; x <= 10; x += 0.25) {
        for (let y = -3.66; y <= 13.66; y += 0.25) {
            voxels.push({ x, y, z: 0.577 * y + 8.45 });
        }
    }
    const island: DetectedIsland = {
        id: 'o0',
        source: 'overhang',
        contact: new THREE.Vector3(0, 5, 11.33),
        baseZ: 6.34,
        areaMm2: 400 * (Math.sqrt(3) / 2),
        surfaceNormal: { x: 0, y: 0.5, z: -Math.sqrt(3) / 2 },
        overhangAngleDeg: 30,
        triangleIds: [10, 11],
        contactVoxels: footprintFromPoints(voxels),
    };
    return { mesh, island };
}

function collectBandProfiles(state: SupportState): {
    trunks: Array<{ lengthMm: number; penetrationMm: number }>;
    branches: Array<{ lengthMm: number; penetrationMm: number }>;
    leaves: Array<{ lengthMm: number; penetrationMm: number }>;
} {
    const profileOf = (cone: { profile: { lengthMm: number; penetrationMm: number } } | undefined) => ({
        lengthMm: cone?.profile.lengthMm ?? -1,
        penetrationMm: cone?.profile.penetrationMm ?? -1,
    });
    return {
        trunks: Object.values(state.trunks).filter((entity) => entity.contactCone).map((entity) => profileOf(entity.contactCone)),
        branches: Object.values(state.branches).filter((entity) => entity.contactCone).map((entity) => profileOf(entity.contactCone)),
        leaves: Object.values(state.leaves).map((entity) => profileOf(entity.contactCone)),
    };
}

test('auto band length and penetration reach trunk, branch and leaf contacts after consolidation and reload', () => {
    const previousSettings = getSettings();
    const manual = createDefaultSettings();
    // Deliberately different manual/studio values: the auto run must use its
    // own resolved band, not the live global profile.
    setSettings({
        ...manual,
        tip: {
            ...manual.tip,
            contactDiameterMm: 0.5,
            lengthMm: 6.5,
            penetrationMm: 0.15,
        },
    });
    resetStore();
    resetKickstandsInState();
    initializeBVH();

    const { mesh, island } = rotatedUnderside();
    const autoOverride: Partial<AutoSupportSettings> = {
        debugSkipAutoBracing: true,
        stabilizationEnabled: false,
        modelScaleEnabled: false,
        sizingBand: {
            ...SIZING_BANDS.structure,
            tipLengthMm: 4,
            tipPenetrationMm: 0.4,
        },
    };

    try {
        const plan = computeAutoSupportPlan([island], 'profile-band-model', autoOverride, undefined, mesh);
        assert.ok(plan, 'plan generated');
        const profiles = collectBandProfiles(plan.support);
        assert.ok(profiles.trunks.length > 0, 'at least one trunk contact placed');
        assert.ok(profiles.branches.length > 0, 'at least one branch contact placed');
        assert.ok(profiles.leaves.length > 0, 'at least one leaf contact placed');

        for (const [kind, list] of Object.entries(profiles)) {
            for (const profile of list) {
                assert.ok(
                    Math.abs(profile.penetrationMm - 0.4) < 1e-6,
                    `${kind} penetration must be the auto band 0.4mm (not manual 0.15mm), got ${profile.penetrationMm}`,
                );
                if (kind === 'leaves') {
                    // A leaf cone spans its knot→contact chord, so its final
                    // length is geometric; the band length still reaches the
                    // builder and the settings stamp.
                    continue;
                }
                assert.ok(
                    Math.abs(profile.lengthMm - 4) < 0.5,
                    `${kind} length must follow the auto band 4mm (not manual 6.5mm), got ${profile.lengthMm}`,
                );
            }
        }

        const decoded = [
            ...Object.values(plan.support.trunks).map((entity) => ['trunk', entity.settingsCodeHex] as const),
            ...Object.values(plan.support.branches).map((entity) => ['branch', entity.settingsCodeHex] as const),
            ...Object.values(plan.support.leaves).map((entity) => ['leaf', entity.settingsCodeHex] as const),
        ];
        for (const [kind, hex] of decoded) {
            assert.ok(hex, `${kind} must carry a settings stamp`);
            const stamp = decodeSupportSettingsHex(hex!, manual);
            assert.ok(stamp, `${kind} settings stamp decodes`);
            assert.ok(
                Math.abs(stamp!.tip.lengthMm - 4) < 1e-3,
                `${kind} settings stamp length must be the auto band 4mm, got ${stamp!.tip.lengthMm}`,
            );
            assert.ok(
                Math.abs(stamp!.tip.penetrationMm - 0.4) < 1e-3,
                `${kind} settings stamp penetration must be the auto band 0.4mm, got ${stamp!.tip.penetrationMm}`,
            );
        }

        const reloaded = cloneSupportState(plan.support);
        const afterReload = collectBandProfiles(reloaded);
        assert.deepEqual(afterReload, profiles, 'the saved profile values survive a state clone/reload');
    } finally {
        setSettings(previousSettings);
        mesh.geometry.dispose();
    }
});
