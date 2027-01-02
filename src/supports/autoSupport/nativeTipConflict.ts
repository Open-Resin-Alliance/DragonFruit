/**
 * Worker-side native tip-conflict query.
 *
 * `PlacedTipSpatialIndex.findConflict` gathers only the entries in the cells
 * its JS scan would visit and hands that bounded snapshot to the stateless
 * `find_tip_conflict` op, which runs the exact `TipSpatialIndex::find_conflict`
 * loop in Rust. No session state or geometry cache is involved, so there is no
 * stale-index version to track. Any transport failure, disabled bridge or
 * malformed response returns `null` and the caller keeps its JS bucket loop.
 */
import type { Vec3 } from '../types';
import { callNativeSyncRpc, canUseNativeRpc, isSingleItemNativeRpcEnabled } from './nativeRpcClient';

const PLACEMENT_SESSION_COMMAND = 'auto_support_placement_session_raw';
const FIND_TIP_CONFLICT_OP = 'find_tip_conflict';
const FIND_TIP_CONFLICT_RESPONSE_MAX_BYTES = 16 * 1024;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const FALLBACK_NORMAL: Vec3 = { x: 0, y: 0, z: -1 };

export interface NativeTipConflictEntry {
    id: string;
    entityId?: string;
    kind: string;
    pos: Vec3;
    normal: Vec3;
    radiusMm: number;
    origin?: string;
    isPreExisting?: boolean;
}

export interface NativeTipConflictOptions {
    excludeEntityIds?: ReadonlySet<string>;
    allowColocatedBrace?: boolean;
    relaxedProtectedPacking?: boolean;
}

export interface NativeTipConflictInput {
    pos: Vec3;
    normal: Vec3;
    radiusMm: number;
    options?: NativeTipConflictOptions;
    entries: readonly NativeTipConflictEntry[];
}

export interface NativeTipConflictResult {
    entry: NativeTipConflictEntry | null;
}

let warned = false;

function warnOnce(detail?: string): void {
    if (warned) return;
    warned = true;
    if (detail) console.warn('[AutoSupport] native tip conflict request failed', detail);
    else console.warn('[AutoSupport] native tip conflict request failed');
}

/** True when the worker's sync native RPC bridge is active. */
export function canUseNativeTipConflict(): boolean {
    return canUseNativeRpc();
}

function isFiniteVec3(value: Vec3 | undefined): value is Vec3 {
    return Boolean(value)
        && Number.isFinite(value!.x)
        && Number.isFinite(value!.y)
        && Number.isFinite(value!.z);
}

function parseVec3(value: unknown): Vec3 | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const { x, y, z } = value as Record<string, unknown>;
    if (typeof x !== 'number' || !Number.isFinite(x)
        || typeof y !== 'number' || !Number.isFinite(y)
        || typeof z !== 'number' || !Number.isFinite(z)) {
        return null;
    }
    return { x, y, z };
}

function parseEntry(value: unknown): NativeTipConflictEntry | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const { id, kind, radiusMm } = record;
    if (typeof id !== 'string' || typeof kind !== 'string') return null;
    if (typeof radiusMm !== 'number' || !Number.isFinite(radiusMm)) return null;
    const pos = parseVec3(record.pos);
    const normal = parseVec3(record.normal);
    if (!pos || !normal) return null;
    const entry: NativeTipConflictEntry = { id, kind, pos, normal, radiusMm };
    if (typeof record.entityId === 'string') entry.entityId = record.entityId;
    if (typeof record.origin === 'string') entry.origin = record.origin;
    if (typeof record.isPreExisting === 'boolean') entry.isPreExisting = record.isPreExisting;
    return entry;
}

function serializeEntry(entry: NativeTipConflictEntry): Record<string, unknown> | null {
    if (!isFiniteVec3(entry.pos)) return null;
    const radiusMm = Number.isFinite(entry.radiusMm) && entry.radiusMm > 0 ? entry.radiusMm : 0;
    const serialized: Record<string, unknown> = {
        id: entry.id,
        kind: entry.kind,
        pos: { x: entry.pos.x, y: entry.pos.y, z: entry.pos.z },
        normal: isFiniteVec3(entry.normal)
            ? { x: entry.normal.x, y: entry.normal.y, z: entry.normal.z }
            : { ...FALLBACK_NORMAL },
        radiusMm,
    };
    if (entry.entityId !== undefined) serialized.entityId = entry.entityId;
    if (entry.origin !== undefined) serialized.origin = entry.origin;
    if (entry.isPreExisting !== undefined) serialized.isPreExisting = entry.isPreExisting;
    return serialized;
}

function parseResult(value: unknown): NativeTipConflictResult | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        warnOnce('malformed native tip conflict response');
        return null;
    }
    const response = value as Record<string, unknown>;
    if (typeof response.status !== 'number') {
        warnOnce('malformed native tip conflict response');
        return null;
    }
    if (response.status !== 0) {
        warnOnce(
            typeof response.error === 'string' ? response.error : `status ${response.status}`,
        );
        return null;
    }
    const result = response.result;
    if (!result || typeof result !== 'object' || Array.isArray(result) || !('entry' in result)) {
        warnOnce('malformed native tip conflict result');
        return null;
    }
    const rawEntry = (result as Record<string, unknown>).entry;
    if (rawEntry === null) return { entry: null };
    const entry = parseEntry(rawEntry);
    if (!entry) {
        warnOnce('malformed native tip conflict entry');
        return null;
    }
    return { entry };
}

/**
 * Ask Rust to resolve the conflict over a bounded nearby entry snapshot.
 * Returns `null` when native is unavailable or the response cannot be trusted,
 * so `PlacedTipSpatialIndex.findConflict` can run its JS loop unchanged.
 */
export function findTipConflictNative(input: NativeTipConflictInput): NativeTipConflictResult | null {
    if (!canUseNativeRpc() || !isSingleItemNativeRpcEnabled()) return null;
    if (!isFiniteVec3(input.pos)) return null;
    if (input.entries.length === 0) return { entry: null };

    const entries: Record<string, unknown>[] = [];
    for (const entry of input.entries) {
        const serialized = serializeEntry(entry);
        if (!serialized) {
            warnOnce('non-finite nearby tip entry');
            return null;
        }
        entries.push(serialized);
    }
    const options = input.options;
    const queryNormal = isFiniteVec3(input.normal) ? input.normal : FALLBACK_NORMAL;
    const payload = {
        op: FIND_TIP_CONFLICT_OP,
        pos: { x: input.pos.x, y: input.pos.y, z: input.pos.z },
        normal: { x: queryNormal.x, y: queryNormal.y, z: queryNormal.z },
        radiusMm: Number.isFinite(input.radiusMm) && input.radiusMm > 0 ? input.radiusMm : 0,
        options: {
            excludeEntityIds: options?.excludeEntityIds ? [...options.excludeEntityIds] : [],
            allowColocatedBrace: options?.allowColocatedBrace === true,
            relaxedProtectedPacking: options?.relaxedProtectedPacking === true,
        },
        entries,
    };

    let bytes: Uint8Array | null;
    try {
        bytes = callNativeSyncRpc(
            PLACEMENT_SESSION_COMMAND,
            TEXT_ENCODER.encode(JSON.stringify(payload)),
            FIND_TIP_CONFLICT_RESPONSE_MAX_BYTES,
        );
    } catch (error) {
        warnOnce(error instanceof Error ? error.message : String(error));
        return null;
    }
    if (!bytes) {
        warnOnce('native RPC bridge returned no response');
        return null;
    }
    try {
        return parseResult(JSON.parse(TEXT_DECODER.decode(bytes)));
    } catch (error) {
        warnOnce(error instanceof Error ? error.message : String(error));
        return null;
    }
}
