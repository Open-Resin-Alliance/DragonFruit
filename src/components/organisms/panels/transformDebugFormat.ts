// Developer debug readout, kept in English: these deliberately avoid the
// locale-aware helpers in @/utils/localeNumber.

type DebugStamp = { perfMs: number; epochMs: number };
type Vec3Like = { x: number; y: number; z: number };

function fixedOrNaN(value: number, digits: number): string {
    return Number.isFinite(value) ? value.toFixed(digits) : 'NaN';
}

/** Accepts a THREE.Vector3 too, which is structurally a Vec3Like. */
export function formatDebugVec3(v: Vec3Like | null | undefined): string {
    if (!v) return 'n/a';
    return `${fixedOrNaN(v.x, 3)}, ${fixedOrNaN(v.y, 3)}, ${fixedOrNaN(v.z, 3)}`;
}

export function formatDebugNumber(value: number, digits = 4): string {
    return fixedOrNaN(value, digits);
}

export function formatDebugTime(stamp: DebugStamp | null, nowPerfMs: number): string {
    if (!stamp) return 'n/a';
    const d = new Date(stamp.epochMs);
    const hh = d.getHours().toString().padStart(2, '0');
    const mm = d.getMinutes().toString().padStart(2, '0');
    const ss = d.getSeconds().toString().padStart(2, '0');
    const mmm = d.getMilliseconds().toString().padStart(3, '0');
    const ageMs = Math.max(0, Math.round(nowPerfMs - stamp.perfMs));
    return `${hh}:${mm}:${ss}.${mmm} (${ageMs} ms ago)`;
}

export function formatDebugLatencyMs(start: DebugStamp | null, end: DebugStamp | null): string {
    if (!start || !end) return 'n/a';
    return `${Math.max(0, Math.round(end.perfMs - start.perfMs))} ms`;
}
