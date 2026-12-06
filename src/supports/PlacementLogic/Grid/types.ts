import type { SupportState, Vec3 } from '../../types';
import type { SupportData } from '../../rendering/SupportBuilder';
import type { SupportSettings } from '../../Settings/types';
import type { TrunkBuildResult } from '../../SupportTypes/Trunk/trunkBuilder';
import type { PlacedSupport } from '../../supportTypeRegistry';
import type { SizeOverrides } from '../../autoSupport/parameterSizing';
import type { CavityTester } from '../../interiorSupportGeometry';
import type * as THREE from 'three';

export type GridNodeKey = string;

export type GridPlacementRejectReason =
    | 'KNOT_ABOVE_TIP'
    | 'STUMP_BELOW_ROOT'
    | 'NO_HOST_SEGMENT'
    | 'MODEL_MISMATCH'
    | 'NO_VALID_ATTACHMENT'
    | 'COLLISION_WITH_MODEL'
    | 'OUT_OF_BOUNDS';

export type GridPlacementDecision =
    | {
        /** A support is placed on this contact, in the registry's generic shape. */
        kind: 'place';
        /** The grid node it landed on, for logging. Empty when the build never
         * consults the grid (a type's own override). */
        nodeKey: GridNodeKey;
        placed: PlacedSupport;
        /** Preview and validation state, whatever built the support. */
        supportData?: SupportData;
        /** True when a gridIgnored off-grid trunk committed as a fallback. */
        gridFallback?: boolean;
        /**
         * When an arriving contact on an occupied grid node sits > 10 mm above
         * a shorter standing trunk, the node's trunk extends to the taller
         * contact and the lower contact re-attaches as a Leaf/Branch on it.
         */
        promoteOccupiedHost?: {
            replacedHostTypeId: import('../../supportTypeRegistry').SupportTypeId;
            replacedHostId: string;
            rehostedLowerMember: PlacedSupport;
        };
    }
    | {
        kind: 'reject';
        nodeKey: GridNodeKey;
        reason: GridPlacementRejectReason;
        trunkBuild?: TrunkBuildResult;
        /** Optional ghost preview for rejections that already built geometry
         * (e.g. anchors). Carries the reject reason as `error` so the hover
         * tooltip renders. */
        supportData?: SupportData;
    };

export interface DecideGridPlacementArgs {
    settings: SupportSettings;
    snapshot: SupportState;
    candidate: TrunkBuildResult;
    tipPos: Vec3;
    tipNormal: Vec3;
    modelId: string;
    mesh?: THREE.Mesh;
    /** When true, skip expensive click-time-only checks (e.g. full segment raycasts). */
    isPreview?: boolean;
    /** When true, bypass type-level contact overrides (e.g. Rung 2 routed Trunk fallback). */
    skipContactOverride?: boolean;
    /** Per-candidate sizing overrides from auto-support. */
    overrides?: SizeOverrides;
    /** Cavity boundary tester so near-plate overrides avoid shooting through drain holes. */
    cavity?: CavityTester;
}
