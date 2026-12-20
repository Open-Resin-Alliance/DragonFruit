"use client";

import React from 'react';
import ClipperLib from 'clipper-lib';
import type { AutoSupportBracingSettings, AutoSupportStructureStyle, SizingBand, SizingBandFieldKey } from '@/supports/autoSupport/settings';

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

type ClipPoint = { X: number; Y: number };
const Clipper = ClipperLib as unknown as {
  PolyFillType: { pftNonZero: number };
  Clipper: { SimplifyPolygons(paths: ClipPoint[][], fillType: number): ClipPoint[][] };
};
const CLIPPER_SCALE = 100;

type PointTuple = [number, number];

function strutQuad(xa: number, ya: number, xb: number, yb: number, halfW: number): PointTuple[] {
  const dx = xb - xa;
  const dy = yb - ya;
  const len = Math.hypot(dx, dy) || 1;
  const nx = (-dy / len) * halfW;
  const ny = (dx / len) * halfW;
  return [
    [xa + nx, ya + ny],
    [xb + nx, yb + ny],
    [xb - nx, yb - ny],
    [xa - nx, ya - ny],
  ];
}

function unionQuadPaths(quads: readonly PointTuple[][]): string {
  if (quads.length === 0) return '';
  const paths = quads.map((quad) =>
    quad.map(([x, y]) => ({ X: Math.round(x * CLIPPER_SCALE), Y: Math.round(y * CLIPPER_SCALE) })),
  );
  return Clipper.Clipper.SimplifyPolygons(paths, Clipper.PolyFillType.pftNonZero)
    .map((ring) => `M ${ring.map((p) => `${(p.X / CLIPPER_SCALE).toFixed(2)} ${(p.Y / CLIPPER_SCALE).toFixed(2)}`).join(' L ')} Z`)
    .join(' ');
}

function taperedStrutPath(xa: number, ya: number, wa: number, xb: number, yb: number, wb: number): string {
  const dx = xb - xa;
  const dy = yb - ya;
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len;
  const ny = dx / len;
  const points: PointTuple[] = [
    [xa + nx * wa, ya + ny * wa],
    [xb + nx * wb, yb + ny * wb],
    [xb - nx * wb, yb - ny * wb],
    [xa - nx * wa, ya - ny * wa],
  ];
  return `M ${points.map(([x, y]) => `${x.toFixed(2)} ${y.toFixed(2)}`).join(' L ')} Z`;
}

function contactConePath(
  x: number,
  tipY: number,
  stemY: number,
  baseHalfW = 1.45,
  tipHalfW = 0.55,
): string {
  return `M ${x - baseHalfW} ${stemY} L ${x - tipHalfW} ${tipY} L ${x + tipHalfW} ${tipY} L ${x + baseHalfW} ${stemY} Z`;
}

function supportProfilePath(
  cx: number,
  topY: number,
  bottomY: number,
  {
    tip = false,
    tipHalfW = 1.1,
    tipH = 9,
    topHalfW = 3.1,
    shaftHalfW = 3.1,
    rootDiskH = 4.2,
    rootConeH = 9,
    rootHalfW = 7.2,
  }: {
    tip?: boolean;
    tipHalfW?: number;
    tipH?: number;
    topHalfW?: number;
    shaftHalfW?: number;
    rootDiskH?: number;
    rootConeH?: number;
    rootHalfW?: number;
  },
): string {
  const rootDiskTopY = bottomY - rootDiskH;
  const rootConeTopY = rootDiskTopY - rootConeH;
  const tipBaseY = Math.min(topY + tipH, rootConeTopY - 1);
  const points: PointTuple[] = [];
  if (tip) {
    points.push(
      [cx - tipHalfW, topY],
      [cx + tipHalfW, topY],
      [cx + shaftHalfW, tipBaseY],
      [cx + shaftHalfW, rootConeTopY],
    );
  } else {
    points.push([cx - topHalfW, topY], [cx + topHalfW, topY], [cx + shaftHalfW, rootConeTopY]);
  }
  points.push(
    [cx + rootHalfW, rootDiskTopY],
    [cx + rootHalfW, bottomY],
    [cx - rootHalfW, bottomY],
    [cx - rootHalfW, rootDiskTopY],
    [cx - shaftHalfW, rootConeTopY],
  );
  if (tip) points.push([cx - shaftHalfW, tipBaseY]);
  return `M ${points.map(([x, y]) => `${x.toFixed(2)} ${y.toFixed(2)}`).join(' L ')} Z`;
}

export function StructureStyleSvg({
  style,
  active,
  latticeSpacingMm = 5,
}: {
  style: AutoSupportStructureStyle;
  active?: boolean;
  latticeSpacingMm?: number;
}) {
  const modelStroke = active
    ? 'color-mix(in srgb, var(--accent), var(--border-subtle) 48%)'
    : 'var(--border-subtle)';
  const supportStroke = active ? 'var(--accent)' : 'var(--text-muted)';
  const braceStroke = active
    ? 'color-mix(in srgb, var(--accent), var(--border-subtle) 35%)'
    : 'var(--border-subtle)';
  const supportFill = active
    ? 'color-mix(in srgb, var(--accent), var(--surface-1) 80%)'
    : 'var(--surface-2)';
  const braceFill = active
    ? 'color-mix(in srgb, var(--accent), var(--surface-1) 86%)'
    : 'var(--surface-2)';
  const modelFill = active
    ? 'color-mix(in srgb, var(--accent), var(--surface-2) 84%)'
    : 'var(--surface-2)';

  const plateY = 124;
  const spacing = clamp(latticeSpacingMm, 2, 12);
  const hybridCols = clamp(Math.round(2 + (12 - spacing) / 3.3), 2, 5);
  const hybridXs = Array.from({ length: hybridCols }, (_, i) =>
    hybridCols === 1 ? 120 : 46 + (i * (194 - 46)) / (hybridCols - 1),
  );
  const latticeCols = clamp(Math.round(3 + (12 - spacing) / 2.2), 3, 7);
  const latticeXs = Array.from({ length: latticeCols }, (_, i) =>
    latticeCols === 1 ? 120 : 36 + (i * (204 - 36)) / (latticeCols - 1),
  );
  const undersideY = (x: number): number => {
    if (x <= 18) return 36;
    if (x <= 62) return 36 + ((x - 18) / 44) * 6;
    if (x <= 94) return 42 + ((x - 62) / 32) * 14;
    if (x <= 148) return 56 - ((x - 94) / 54) * 2;
    if (x <= 180) return 54 - ((x - 148) / 32) * 14;
    if (x <= 226) return 40 - ((x - 180) / 46) * 6;
    return 34;
  };
  const knotY = 74;
  const treeTrees = [
    { cx: 64, knotY: 82, contacts: [38, 64, 92] },
    { cx: 174, knotY: 80, contacts: [146, 174, 202] },
  ];

  const braceQuads: PointTuple[][] = [];
  const columnHalfW = style === 'hybrid' ? 3 : 2.6;
  if (style === 'hybrid' || style === 'lattice') {
    const xs = style === 'hybrid' ? hybridXs : latticeXs;
    for (let i = 0; i < xs.length - 1; i += 1) {
      const left = xs[i]! + columnHalfW;
      const right = xs[i + 1]! - columnHalfW;
      const span = right - left;
      if (span < 8) continue;
      const yBottom = 105;
      const bayH = Math.min(style === 'hybrid' ? 23 : 26, span);
      braceQuads.push(
        strutQuad(left, yBottom, right, yBottom - bayH, 1.25),
        strutQuad(right, yBottom, left, yBottom - bayH, 1.25),
      );
    }
  }
  const bracePath = unionQuadPaths(braceQuads);

  return (
    <svg
      viewBox="0 0 240 140"
      className="h-[132px] w-full block rounded-[4px]"
      style={{ background: 'var(--surface-0)' }}
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
    >
      {/* Subtle drafting grid */}
      <g stroke="var(--border-subtle)" strokeWidth="0.6" opacity="0.35">
        <line x1="0" y1="36" x2="240" y2="36" />
        <line x1="0" y1="72" x2="240" y2="72" />
        <line x1="0" y1="108" x2="240" y2="108" />
        <line x1="48" y1="0" x2="48" y2="140" />
        <line x1="96" y1="0" x2="96" y2="140" />
        <line x1="144" y1="0" x2="144" y2="140" />
        <line x1="192" y1="0" x2="192" y2="140" />
      </g>

      {/* Build plate */}
      <line x1="14" y1={plateY} x2="226" y2={plateY} stroke="var(--text-muted)" strokeWidth="2.2" strokeLinecap="round" />

      {/* Model overhang silhouette */}
      <path
        d="M 14 14 L 226 14 L 226 34 L 180 40 L 148 54 L 94 56 L 62 42 L 18 36 L 14 36 Z"
        fill={modelFill}
        stroke={modelStroke}
        strokeWidth="1.2"
      />

      {/* Outlined cross-bracing between column shafts */}
      {bracePath && (
        <path
          d={bracePath}
          fill={braceFill}
          fillRule="nonzero"
          stroke={braceStroke}
          strokeWidth={1.05}
          strokeLinejoin="round"
        />
      )}

      {style === 'tree' && treeTrees.map(({ cx, knotY: treeKnotY, contacts }) => (
        <g key={`tree-${cx}`}>
          {contacts.map((tx) => (
            <path
              key={`twig-${cx}-${tx}`}
              d={taperedStrutPath(cx, treeKnotY, 2.35, tx, undersideY(tx), 0.85)}
              fill={supportFill}
              stroke={supportStroke}
              strokeWidth={1.15}
              strokeLinejoin="round"
            />
          ))}
          <path
            d={supportProfilePath(cx, treeKnotY, plateY, {
              topHalfW: 1.9,
              shaftHalfW: 3.4,
              rootHalfW: 7.6,
              rootConeH: 10,
            })}
            fill={supportFill}
            stroke={supportStroke}
            strokeWidth={1.3}
            strokeLinejoin="round"
          />
          <circle cx={cx} cy={treeKnotY} r={2.9} fill={supportFill} stroke={supportStroke} strokeWidth={1.2} />
          {contacts.map((tx) => (
            <circle key={`tip-${cx}-${tx}`} cx={tx} cy={undersideY(tx)} r={1.25} fill={supportStroke} />
          ))}
        </g>
      ))}

      {style === 'hybrid' && hybridXs.map((x) => {
        const contacts = [Math.max(24, x - 15), x, Math.min(216, x + 15)];
        return (
          <g key={`hybrid-${x}`}>
            {contacts.map((tx) => (
              <path
                key={`hybrid-branch-${x}-${tx}`}
                d={taperedStrutPath(x, knotY, 1.9, tx, undersideY(tx), 0.75)}
                fill={supportFill}
                stroke={supportStroke}
                strokeWidth={1.1}
                strokeLinejoin="round"
              />
            ))}
            <path
              d={supportProfilePath(x, knotY, plateY, {
                topHalfW: 3,
                shaftHalfW: 3,
                rootHalfW: 7,
                rootConeH: 9,
              })}
              fill={supportFill}
              stroke={supportStroke}
              strokeWidth={1.25}
              strokeLinejoin="round"
            />
            <circle cx={x} cy={knotY} r={2.6} fill={supportFill} stroke={supportStroke} strokeWidth={1.15} />
            {contacts.map((tx) => (
              <circle key={`hybrid-tip-${x}-${tx}`} cx={tx} cy={undersideY(tx)} r={1.15} fill={supportStroke} />
            ))}
          </g>
        );
      })}

      {style === 'lattice' && latticeXs.map((x) => (
        <path
          key={`lattice-${x}`}
          d={supportProfilePath(x, undersideY(x), plateY, {
            tip: true,
            tipH: 9,
            shaftHalfW: 2.6,
            rootHalfW: 6.6,
            rootConeH: 8.5,
            rootDiskH: 4,
          })}
          fill={supportFill}
          stroke={supportStroke}
          strokeWidth={1.25}
          strokeLinejoin="round"
        />
      ))}
    </svg>
  );
}

export function SupportGeometrySvg({
  band,
  sizeScale,
  activeField,
}: {
  band: SizingBand;
  sizeScale: number;
  activeField?: SizingBandFieldKey | 'sizeScale' | null;
}) {
  const cx = 100;
  const plateY = 296;
  const modelBottomY = 44;

  const effShaftMm = band.shaftDiameterMm * sizeScale;
  const effTipMm = Math.max(0.22, band.tipContactDiameterMm * sizeScale);
  const effRootMm = band.rootDiameterMm * sizeScale;

  const shaftHalfW = clamp(effShaftMm * 11, 5, 28);
  const tipHalfW = clamp(effTipMm * 16, 2, shaftHalfW - 1.5);
  const rootHalfW = clamp(effRootMm * 10, shaftHalfW + 4, 56);

  const rootDiskH = clamp(band.rootDiskHeightMm * 18, 8, 28);
  const rootConeH = clamp(band.rootConeHeightMm * 20, 12, 40);
  const tipH = clamp(band.tipLengthMm * 14, 24, 78);
  const penH = clamp(band.tipPenetrationMm * 22, 0, 18);

  const rootDiskTopY = plateY - rootDiskH;
  const rootConeTopY = rootDiskTopY - rootConeH;
  const tipBaseY = Math.min(rootConeTopY - 72, modelBottomY + tipH);

  const accent = 'var(--accent)';
  const baseFill = 'var(--surface-2)';
  const baseStroke = 'var(--text-muted)';

  const isActive = (field: SizingBandFieldKey | 'sizeScale') => activeField === field;
  const tipActive = isActive('tipContactDiameterMm') || isActive('tipLengthMm') || isActive('tipPenetrationMm');
  const shaftActive = isActive('shaftDiameterMm') || isActive('sizeScale');
  const rootActive = isActive('rootDiameterMm') || isActive('rootDiskHeightMm') || isActive('rootConeHeightMm');

  return (
    <svg
      viewBox="0 0 200 320"
      className="h-full w-full block"
      style={{ background: 'var(--surface-0)' }}
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
    >
      {/* Subtle centerline */}
      <line x1={cx} y1="12" x2={cx} y2={plateY + 12} stroke="var(--border-subtle)" strokeWidth="0.9" strokeDasharray="3 3" opacity="0.65" />

      {/* Horizontal datum lines */}
      <g stroke="var(--border-subtle)" strokeWidth="0.7" strokeDasharray="2 3" opacity="0.55">
        <line x1="18" y1={tipBaseY} x2="182" y2={tipBaseY} />
        <line x1="18" y1={rootConeTopY} x2="182" y2={rootConeTopY} />
        <line x1="18" y1={rootDiskTopY} x2="182" y2={rootDiskTopY} />
      </g>

      {/* Model overhang slab */}
      <rect
        x="24"
        y="12"
        width="152"
        height={modelBottomY - 12}
        rx="4"
        fill="var(--surface-2)"
        stroke="var(--border-subtle)"
        strokeWidth="1.2"
      />

      {/* Tip penetration notch */}
      {penH > 0 && (
        <polygon
          points={`${cx - tipHalfW},${modelBottomY} ${cx + tipHalfW},${modelBottomY} ${cx + tipHalfW * 0.72},${modelBottomY - penH} ${cx - tipHalfW * 0.72},${modelBottomY - penH}`}
          fill={isActive('tipPenetrationMm') ? accent : 'color-mix(in srgb, var(--accent), transparent 58%)'}
        />
      )}

      {/* Tip cone */}
      <polygon
        points={`${cx - tipHalfW},${modelBottomY} ${cx + tipHalfW},${modelBottomY} ${cx + shaftHalfW},${tipBaseY} ${cx - shaftHalfW},${tipBaseY}`}
        fill={tipActive ? 'color-mix(in srgb, var(--accent), var(--surface-1) 68%)' : baseFill}
        stroke={tipActive ? accent : baseStroke}
        strokeWidth={tipActive ? 1.9 : 1.25}
      />

      {/* Shaft column */}
      <rect
        x={cx - shaftHalfW}
        y={tipBaseY}
        width={shaftHalfW * 2}
        height={Math.max(8, rootConeTopY - tipBaseY)}
        fill={shaftActive ? 'color-mix(in srgb, var(--accent), var(--surface-1) 68%)' : baseFill}
        stroke={shaftActive ? accent : baseStroke}
        strokeWidth={shaftActive ? 1.9 : 1.25}
      />

      {/* Root cone */}
      <polygon
        points={`${cx - shaftHalfW},${rootConeTopY} ${cx + shaftHalfW},${rootConeTopY} ${cx + rootHalfW},${rootDiskTopY} ${cx - rootHalfW},${rootDiskTopY}`}
        fill={isActive('rootConeHeightMm') || rootActive ? 'color-mix(in srgb, var(--accent), var(--surface-1) 74%)' : baseFill}
        stroke={rootActive ? accent : baseStroke}
        strokeWidth={isActive('rootConeHeightMm') ? 1.9 : 1.25}
      />

      {/* Root disk */}
      <rect
        x={cx - rootHalfW}
        y={rootDiskTopY}
        width={rootHalfW * 2}
        height={rootDiskH}
        rx="1.5"
        fill={isActive('rootDiskHeightMm') || isActive('rootDiameterMm') ? 'color-mix(in srgb, var(--accent), var(--surface-1) 66%)' : baseFill}
        stroke={isActive('rootDiskHeightMm') || isActive('rootDiameterMm') ? accent : baseStroke}
        strokeWidth={isActive('rootDiskHeightMm') || isActive('rootDiameterMm') ? 1.9 : 1.25}
      />

      {/* Build plate */}
      <line x1="18" y1={plateY} x2="182" y2={plateY} stroke="var(--text-muted)" strokeWidth="2.2" strokeLinecap="round" />

      {/* Active dimension callout guides */}
      {isActive('tipContactDiameterMm') && (
        <g stroke={accent} strokeWidth="1.5">
          <line x1={cx - tipHalfW} y1={modelBottomY + 6} x2={cx + tipHalfW} y2={modelBottomY + 6} />
          <line x1={cx - tipHalfW} y1={modelBottomY + 2} x2={cx - tipHalfW} y2={modelBottomY + 10} />
          <line x1={cx + tipHalfW} y1={modelBottomY + 2} x2={cx + tipHalfW} y2={modelBottomY + 10} />
        </g>
      )}
      {isActive('tipLengthMm') && (
        <g stroke={accent} strokeWidth="1.5">
          <line x1={cx + shaftHalfW + 16} y1={modelBottomY} x2={cx + shaftHalfW + 16} y2={tipBaseY} />
          <line x1={cx + shaftHalfW + 12} y1={modelBottomY} x2={cx + shaftHalfW + 20} y2={modelBottomY} />
          <line x1={cx + shaftHalfW + 12} y1={tipBaseY} x2={cx + shaftHalfW + 20} y2={tipBaseY} />
        </g>
      )}
      {(isActive('shaftDiameterMm') || isActive('sizeScale')) && (
        <g stroke={accent} strokeWidth="1.5">
          <line x1={cx - shaftHalfW} y1={(tipBaseY + rootConeTopY) / 2} x2={cx + shaftHalfW} y2={(tipBaseY + rootConeTopY) / 2} />
          <line x1={cx - shaftHalfW} y1={(tipBaseY + rootConeTopY) / 2 - 4} x2={cx - shaftHalfW} y2={(tipBaseY + rootConeTopY) / 2 + 4} />
          <line x1={cx + shaftHalfW} y1={(tipBaseY + rootConeTopY) / 2 - 4} x2={cx + shaftHalfW} y2={(tipBaseY + rootConeTopY) / 2 + 4} />
        </g>
      )}
      {isActive('rootDiameterMm') && (
        <g stroke={accent} strokeWidth="1.5">
          <line x1={cx - rootHalfW} y1={plateY + 9} x2={cx + rootHalfW} y2={plateY + 9} />
          <line x1={cx - rootHalfW} y1={plateY + 5} x2={cx - rootHalfW} y2={plateY + 13} />
          <line x1={cx + rootHalfW} y1={plateY + 5} x2={cx + rootHalfW} y2={plateY + 13} />
        </g>
      )}
      {isActive('rootDiskHeightMm') && (
        <g stroke={accent} strokeWidth="1.5">
          <line x1={cx + rootHalfW + 12} y1={rootDiskTopY} x2={cx + rootHalfW + 12} y2={plateY} />
          <line x1={cx + rootHalfW + 8} y1={rootDiskTopY} x2={cx + rootHalfW + 16} y2={rootDiskTopY} />
          <line x1={cx + rootHalfW + 8} y1={plateY} x2={cx + rootHalfW + 16} y2={plateY} />
        </g>
      )}
      {isActive('rootConeHeightMm') && (
        <g stroke={accent} strokeWidth="1.5">
          <line x1={cx + rootHalfW + 12} y1={rootConeTopY} x2={cx + rootHalfW + 12} y2={rootDiskTopY} />
          <line x1={cx + rootHalfW + 8} y1={rootConeTopY} x2={cx + rootHalfW + 16} y2={rootConeTopY} />
          <line x1={cx + rootHalfW + 8} y1={rootDiskTopY} x2={cx + rootHalfW + 16} y2={rootDiskTopY} />
        </g>
      )}
    </svg>
  );
}

export function OverhangAngleSvg({
  overhangAngleDeg,
}: {
  overhangAngleDeg: number;
}) {
  const plateY = 116;
  const topY = 18;
  const wallLeftX = 44;
  const kneeX = 88;
  const kneeY = 86;
  const angleDeg = clamp(overhangAngleDeg, 15, 75);
  const angleRad = (angleDeg * Math.PI) / 180;

  const maxReach = 152;
  const naturalReach = (kneeY - topY) / Math.tan(angleRad);
  const reach = clamp(naturalReach, 18, maxReach);
  const wingEndX = kneeX + reach;
  const wingEndY = kneeY - reach * Math.tan(angleRad);

  const arcR = 40;
  const arcEndX = kneeX + Math.cos(angleRad) * arcR;
  const arcEndY = kneeY - Math.sin(angleRad) * arcR;
  const ticks = [15, 30, 45, 60, 75];

  const supportCount = reach > 110 ? 4 : reach > 65 ? 3 : reach > 32 ? 2 : 1;
  const supports = Array.from({ length: supportCount }, (_, idx) => {
    const t = (idx + 0.65) / (supportCount + 0.15);
    const sx = kneeX + reach * t;
    const sy = kneeY - reach * t * Math.tan(angleRad);
    return { x: sx, y: sy };
  });

  const steepRad = (75 * Math.PI) / 180;
  const steepEndX = kneeX + Math.cos(steepRad) * 62;
  const steepEndY = kneeY - Math.sin(steepRad) * 62;

  return (
    <svg
      viewBox="0 0 280 132"
      className="h-[132px] w-full block"
      style={{ background: 'var(--surface-0)' }}
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
    >
      {/* Model solid body + cantilevered overhang wing */}
      <path
        d={`M ${wallLeftX} ${plateY} L ${wallLeftX} ${topY} L ${wingEndX} ${topY} L ${wingEndX} ${wingEndY} L ${kneeX} ${kneeY} L ${kneeX} ${plateY} Z`}
        fill="var(--surface-2)"
        stroke="var(--border-subtle)"
        strokeWidth="1.2"
        strokeLinejoin="round"
      />

      {/* Subtle steep-wall reference ray (75°) */}
      <line
        x1={kneeX}
        y1={kneeY}
        x2={steepEndX}
        y2={steepEndY}
        stroke="var(--border-subtle)"
        strokeWidth="1"
        strokeDasharray="2 3"
      />

      {/* Horizontal 0° datum & protractor arc */}
      <line
        x1={kneeX}
        y1={kneeY}
        x2={kneeX + arcR + 18}
        y2={kneeY}
        stroke="var(--text-muted)"
        strokeWidth="1"
        strokeDasharray="3 3"
      />
      <path
        d={`M ${kneeX + arcR} ${kneeY} A ${arcR} ${arcR} 0 0 0 ${kneeX + Math.cos(steepRad) * arcR} ${kneeY - Math.sin(steepRad) * arcR}`}
        fill="none"
        stroke="var(--border-subtle)"
        strokeWidth="0.9"
      />
      {ticks.map((deg) => {
        const rad = (deg * Math.PI) / 180;
        return (
          <line
            key={deg}
            x1={kneeX + Math.cos(rad) * (arcR - 3)}
            y1={kneeY - Math.sin(rad) * (arcR - 3)}
            x2={kneeX + Math.cos(rad) * (arcR + 3)}
            y2={kneeY - Math.sin(rad) * (arcR + 3)}
            stroke="var(--border-subtle)"
            strokeWidth="1"
          />
        );
      })}

      {/* Shaded overhang angle wedge */}
      <path
        d={`M ${kneeX} ${kneeY} L ${kneeX + arcR} ${kneeY} A ${arcR} ${arcR} 0 0 0 ${arcEndX} ${arcEndY} Z`}
        fill="color-mix(in srgb, var(--accent), transparent 80%)"
      />

      {/* Support pillars under cantilevered overhang */}
      {supports.map((pt, idx) => (
        <g key={`sup-${idx}`}>
          <line
            x1={pt.x}
            y1={pt.y + 1.5}
            x2={pt.x}
            y2={plateY}
            stroke="var(--accent)"
            strokeWidth="2"
            strokeLinecap="round"
            opacity="0.88"
          />
          <circle cx={pt.x} cy={pt.y} r="2.3" fill="var(--accent)" />
          <line
            x1={pt.x - 4}
            y1={plateY - 1}
            x2={pt.x + 4}
            y2={plateY - 1}
            stroke="var(--accent)"
            strokeWidth="2.4"
            strokeLinecap="round"
          />
        </g>
      ))}

      {/* Highlighted overhang underside face & knee vertex */}
      <line
        x1={kneeX}
        y1={kneeY}
        x2={wingEndX}
        y2={wingEndY}
        stroke="var(--accent)"
        strokeWidth="2.6"
        strokeLinecap="round"
      />
      <circle cx={kneeX} cy={kneeY} r="3.4" fill="var(--text-strong)" />

      {/* Build plate */}
      <line x1="16" y1={plateY} x2="264" y2={plateY} stroke="var(--text-muted)" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

export function SupportDensityGridSvg({
  areaPerSupportMm2,
  flatDensityBoost,
  slopeRelaxFactor,
  overhangAngleDeg,
}: {
  areaPerSupportMm2: number;
  flatDensityBoost: number;
  slopeRelaxFactor: number;
  overhangAngleDeg: number;
}) {
  const plateY = 114;
  const flatY = 62;
  const splitX = 136;
  const slopeEndX = 260;
  const rise = clamp(Math.tan((clamp(overhangAngleDeg, 15, 70) * Math.PI) / 180) * 52, 14, 42);
  const slopeEndY = clamp(flatY - rise, 18, 52);

  const baseSpacing = Math.sqrt(Math.max(1, areaPerSupportMm2));
  const flatStep = clamp(baseSpacing * flatDensityBoost * 5.2, 10, 34);
  const slopeStep = clamp(baseSpacing * slopeRelaxFactor * 5.2, 14, 48);

  const flatXs: number[] = [];
  for (let x = 28; x <= splitX - 6; x += flatStep) {
    flatXs.push(x);
  }
  const slopeXs: number[] = [];
  for (let x = splitX + 12; x <= slopeEndX - 8; x += slopeStep) {
    slopeXs.push(x);
  }
  const slopeYAt = (x: number) => {
    const t = clamp((x - splitX) / (slopeEndX - splitX), 0, 1);
    return flatY + (slopeEndY - flatY) * t;
  };

  return (
    <svg
      viewBox="0 0 280 132"
      className="h-[132px] w-full block"
      style={{ background: 'var(--surface-0)' }}
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
    >
      {/* Model cross-section: flat ceiling transitioning to slope */}
      <path
        d={`M 20 14 L ${slopeEndX} 14 L ${slopeEndX} ${slopeEndY} L ${splitX} ${flatY} L 20 ${flatY} Z`}
        fill="var(--surface-2)"
        stroke="var(--border-subtle)"
        strokeWidth="1.2"
      />

      {/* Zone divider */}
      <line x1={splitX} y1={flatY} x2={splitX} y2={plateY} stroke="var(--border-subtle)" strokeWidth="1" strokeDasharray="3 3" />

      {/* Flat ceiling supports (tighter) */}
      <g stroke="var(--accent)" strokeWidth="2" strokeLinecap="round">
        {flatXs.map((x) => (
          <line key={`fp-${x}`} x1={x} y1={flatY + 2} x2={x} y2={plateY} />
        ))}
      </g>
      {flatXs.map((x) => (
        <circle key={`ft-${x}`} cx={x} cy={flatY + 1} r="2.2" fill="var(--accent)" />
      ))}

      {/* Slope supports (wider) */}
      <g stroke="var(--text-muted)" strokeWidth="1.75" strokeLinecap="round" opacity="0.82">
        {slopeXs.map((x) => (
          <line key={`sp-${x}`} x1={x} y1={slopeYAt(x) + 2} x2={x} y2={plateY} />
        ))}
      </g>
      {slopeXs.map((x) => (
        <circle key={`st-${x}`} cx={x} cy={slopeYAt(x) + 1} r="2.1" fill="var(--text-muted)" />
      ))}

      {/* Build plate */}
      <line x1="16" y1={plateY} x2="264" y2={plateY} stroke="var(--text-muted)" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

export function FanEnvelopeSvg({
  leafFanRadiusMm,
  leafFanMaxAngleDeg,
}: {
  leafFanRadiusMm: number;
  leafFanMaxAngleDeg: number;
}) {
  const cx = 140;
  const plateY = 120;
  const undersideY = 40;
  const knotY = 78;
  const rise = knotY - undersideY;
  const reach = clamp(leafFanRadiusMm * 7.8, 22, 104);
  const angleRad = (clamp(leafFanMaxAngleDeg, 20, 80) * Math.PI) / 180;
  const spread = Math.min(reach, Math.tan(angleRad) * rise);
  const bracketY = 102;
  const fanAngle = Math.atan2(spread, rise);
  const arcRadius = 16;
  const arcEndX = cx + Math.sin(fanAngle) * arcRadius;
  const arcEndY = knotY - Math.cos(fanAngle) * arcRadius;
  const tipXs = [-1, -0.5, 0, 0.5, 1].map((fraction) => cx + fraction * spread);
  const supportStroke = 'var(--accent)';
  const supportFill = 'color-mix(in srgb, var(--accent), var(--surface-1) 78%)';
  const guideStroke = 'color-mix(in srgb, var(--accent), var(--border-subtle) 58%)';

  return (
    <svg
      viewBox="0 0 280 132"
      className="h-[132px] w-full block"
      style={{ background: 'var(--surface-0)' }}
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
    >
      {/* Reach cone */}
      <polygon
        points={`${cx},${knotY} ${cx - spread},${undersideY} ${cx + spread},${undersideY}`}
        fill="color-mix(in srgb, var(--accent), transparent 85%)"
      />
      {/* Reach drop-guides and horizontal bracket */}
      <g stroke={guideStroke} strokeWidth="1" strokeDasharray="2 3" opacity="0.72">
        <line x1={cx - spread} y1={undersideY + 3} x2={cx - spread} y2={bracketY} />
        <line x1={cx + spread} y1={undersideY + 3} x2={cx + spread} y2={bracketY} />
      </g>
      <g stroke="var(--accent)" strokeWidth="1.1" opacity="0.7">
        <line x1={cx - spread} y1={bracketY} x2={cx + spread} y2={bracketY} />
        <line x1={cx - spread} y1={bracketY - 4} x2={cx - spread} y2={bracketY + 4} />
        <line x1={cx + spread} y1={bracketY - 4} x2={cx + spread} y2={bracketY + 4} />
      </g>
      {/* Max-angle arc from vertical */}
      <path
        d={`M ${cx} ${knotY - arcRadius} A ${arcRadius} ${arcRadius} 0 0 1 ${arcEndX} ${arcEndY}`}
        fill="none"
        stroke="var(--accent)"
        strokeWidth="1.15"
        opacity="0.75"
      />

      {/* Model overhang slab */}
      <rect x="18" y="10" width="244" height={undersideY - 10} rx="4" fill="var(--surface-2)" stroke="var(--border-subtle)" strokeWidth="1.1" />
      <line x1="24" y1="15" x2="256" y2="15" stroke="var(--border-subtle)" strokeWidth="0.8" opacity="0.45" />

      {/* Realistic fan leaf profiles */}
      {tipXs.map((tipX, index) => (
        <g key={`fan-${index}`}>
          <path
            d={taperedStrutPath(cx, knotY, 1.7, tipX, undersideY + 4, 0.6)}
            fill={supportFill}
            stroke={supportStroke}
            strokeWidth="1.05"
            strokeLinejoin="round"
          />
          <path
            d={contactConePath(tipX, undersideY, undersideY + 4.2, 1.35, 0.5)}
            fill={supportStroke}
          />
        </g>
      ))}

      {/* Rooted trunk profile & knot */}
      <path
        d={supportProfilePath(cx, knotY, plateY, {
          topHalfW: 2,
          shaftHalfW: 3.2,
          rootHalfW: 7.6,
          rootDiskH: 4.3,
          rootConeH: 9.5,
        })}
        fill={supportFill}
        stroke={supportStroke}
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
      <circle cx={cx} cy={knotY} r="3.1" fill={supportFill} stroke={supportStroke} strokeWidth="1.15" />

      {/* Build plate */}
      <line x1="16" y1={plateY} x2="264" y2={plateY} stroke="var(--text-muted)" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

export function BranchingLoadSvg({
  maxAttachmentsPerTrunk,
  knotWeightedLeafNormals,
}: {
  maxAttachmentsPerTrunk: number;
  knotWeightedLeafNormals: boolean;
}) {
  const cx = 140;
  const plateY = 120;
  const knotY = 76;
  const count = clamp(Math.round(maxAttachmentsPerTrunk), 2, 12);
  const spanX = clamp(62 + count * 3.5, 68, 104);
  const undersideY = (x: number): number => {
    const t = clamp((x - 20) / 240, 0, 1);
    return 36 - 52 * t * (1 - t);
  };
  const tangentDegAt = (x: number): number => {
    const t = clamp((x - 20) / 240, 0, 1);
    return (Math.atan((-52 * (1 - 2 * t)) / 240) * 180) / Math.PI;
  };
  const tips: Array<{ x: number; y: number }> = [];
  for (let i = 0; i < count; i += 1) {
    const t = count === 1 ? 0 : i / (count - 1) - 0.5;
    const x = cx + t * spanX * 2;
    tips.push({ x, y: undersideY(x) });
  }
  const supportStroke = 'var(--accent)';
  const supportFill = 'color-mix(in srgb, var(--accent), var(--surface-1) 78%)';
  const knotHalfW = clamp(1.1 + count * 0.06, 1.25, 1.85);
  const tipHalfW = clamp(0.45 + count * 0.018, 0.5, 0.66);

  return (
    <svg
      viewBox="0 0 280 132"
      className="h-[132px] w-full block"
      style={{ background: 'var(--surface-0)' }}
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
    >
      {/* Arched overhang underside */}
      <path
        d="M 20 10 L 260 10 L 260 36 Q 140 10 20 36 Z"
        fill="var(--surface-2)"
        stroke="var(--border-subtle)"
        strokeWidth="1.1"
      />
      <line x1="27" y1="15" x2="253" y2="15" stroke="var(--border-subtle)" strokeWidth="0.8" opacity="0.45" />

      {/* Branch fan profiles */}
      {tips.map((tip, idx) => (
        <g key={`b-${idx}`}>
          <path
            d={taperedStrutPath(cx, knotY, knotHalfW, tip.x, tip.y + 4, tipHalfW)}
            fill={supportFill}
            stroke={supportStroke}
            strokeWidth={count > 8 ? 0.9 : 1.05}
            strokeLinejoin="round"
          />
          <path
            d={contactConePath(tip.x, tip.y, tip.y + 4.2, count > 8 ? 1.1 : 1.3, 0.48)}
            fill={supportStroke}
          />
          {knotWeightedLeafNormals ? (
            <ellipse
              cx={tip.x}
              cy={tip.y}
              rx={count > 8 ? 2.1 : 2.6}
              ry={count > 8 ? 1 : 1.25}
              transform={`rotate(${tangentDegAt(tip.x).toFixed(1)} ${tip.x.toFixed(1)} ${tip.y.toFixed(1)})`}
              fill={supportStroke}
            />
          ) : (
            <line
              x1={tip.x}
              y1={tip.y}
              x2={tip.x}
              y2={tip.y - 4.5}
              stroke="var(--text-muted)"
              strokeWidth="1.4"
              strokeLinecap="round"
            />
          )}
        </g>
      ))}

      {/* Rooted trunk profile & knot */}
      <path
        d={supportProfilePath(cx, knotY, plateY, {
          topHalfW: 1.9,
          shaftHalfW: 3.2,
          rootHalfW: 7.4,
          rootDiskH: 4.2,
          rootConeH: 9.5,
        })}
        fill={supportFill}
        stroke={supportStroke}
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
      <circle cx={cx} cy={knotY} r="3" fill={supportFill} stroke={supportStroke} strokeWidth="1.15" />

      {/* Build plate */}
      <line x1="16" y1={plateY} x2="264" y2={plateY} stroke="var(--text-muted)" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

export function StabilizationAnchorsSvg({ enabled }: { enabled: boolean }) {
  const plateY = 108;
  const stroke = enabled
    ? 'var(--accent)'
    : 'color-mix(in srgb, var(--text-muted), var(--border-subtle) 48%)';
  const supportFill = enabled
    ? 'color-mix(in srgb, var(--accent), var(--surface-1) 80%)'
    : 'var(--surface-2)';
  const undersideY = (x: number): number => 66 - ((x - 90) / 140) * 22;
  const anchorXs = [96, 132, 168, 204];
  const comX = 150;
  const comY = 36;

  return (
    <svg
      viewBox="0 0 280 124"
      className="h-[124px] w-full block"
      style={{ background: 'var(--surface-0)' }}
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
    >
      {/* Center-of-mass plumb line and plate target */}
      <line
        x1={comX}
        y1={comY}
        x2={comX}
        y2={plateY}
        stroke={enabled ? 'var(--accent)' : 'var(--border-subtle)'}
        strokeWidth="1"
        strokeDasharray="3 3"
        opacity={enabled ? 0.65 : 0.55}
      />
      <circle cx={comX} cy={plateY} r="2.4" fill="none" stroke={stroke} strokeWidth="1" opacity="0.8" />

      {/* Tilted model section */}
      <path
        d="M 52 30 L 204 10 Q 222 7 225 22 L 232 44 L 90 66 Q 64 69 54 52 L 44 42 Z"
        fill="var(--surface-2)"
        stroke="var(--border-subtle)"
        strokeWidth="1.15"
        strokeLinejoin="round"
      />
      <ellipse
        cx="184"
        cy="30"
        rx="11"
        ry="6"
        transform="rotate(-8 184 30)"
        fill="var(--surface-0)"
        stroke="var(--border-subtle)"
        strokeWidth="1"
      />
      <circle
        cx={comX}
        cy={comY}
        r="3"
        fill={enabled ? 'var(--accent)' : 'var(--text-muted)'}
        opacity={enabled ? 1 : 0.65}
      />

      {/* Full stabilization-anchor support profiles */}
      {anchorXs.map((x) => (
        <path
          key={`sa-${x}`}
          d={supportProfilePath(x, undersideY(x), plateY, {
            tip: true,
            tipH: 8,
            tipHalfW: 1.05,
            shaftHalfW: 2.55,
            rootHalfW: 6.2,
            rootDiskH: 4,
            rootConeH: 8.5,
          })}
          fill={supportFill}
          stroke={stroke}
          strokeWidth={enabled ? 1.2 : 1}
          strokeDasharray={enabled ? undefined : '2 2.5'}
          strokeLinejoin="round"
          opacity={enabled ? 1 : 0.7}
        />
      ))}

      {/* Build plate */}
      <line x1="18" y1={plateY} x2="262" y2={plateY} stroke="var(--text-muted)" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

export function MinimaReinforcementSvg({ enabled }: { enabled: boolean }) {
  const plateY = 108;
  const modelLeft = 38;
  const modelRight = 242;
  const stroke = enabled
    ? 'var(--accent)'
    : 'color-mix(in srgb, var(--text-muted), var(--border-subtle) 48%)';
  const supportFill = enabled
    ? 'color-mix(in srgb, var(--accent), var(--surface-1) 80%)'
    : 'var(--surface-2)';
  const primaryFill = 'color-mix(in srgb, var(--text-strong), var(--surface-1) 86%)';
  const undersideY = (x: number): number => {
    const t = clamp((x - modelLeft) / (modelRight - modelLeft), 0, 1);
    return 28 + 2 * t * (1 - t) * 84;
  };
  const flankXs = [98, 119, 161, 182];

  return (
    <svg
      viewBox="0 0 280 124"
      className="h-[124px] w-full block"
      style={{ background: 'var(--surface-0)' }}
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
    >
      {/* Suspended local minimum section */}
      <path
        d="M 38 16 L 242 16 L 242 28 Q 140 112 38 28 Z"
        fill="var(--surface-2)"
        stroke="var(--border-subtle)"
        strokeWidth="1.15"
        strokeLinejoin="round"
      />
      <line x1="48" y1="21" x2="232" y2="21" stroke="var(--border-subtle)" strokeWidth="0.8" opacity="0.4" />

      {/* Flank reinforcement ring support profiles */}
      {flankXs.map((x) => (
        <path
          key={`mr-${x}`}
          d={supportProfilePath(x, undersideY(x), plateY, {
            tip: true,
            tipH: 8,
            tipHalfW: 0.95,
            shaftHalfW: 2.05,
            rootHalfW: 5.15,
            rootDiskH: 3.8,
            rootConeH: 8,
          })}
          fill={supportFill}
          stroke={stroke}
          strokeWidth={enabled ? 1.15 : 1}
          strokeDasharray={enabled ? undefined : '2 2.5'}
          strokeLinejoin="round"
          opacity={enabled ? 1 : 0.68}
        />
      ))}

      {/* Primary center minimum support profile */}
      <path
        d={supportProfilePath(140, undersideY(140), plateY, {
          tip: true,
          tipH: 8,
          tipHalfW: 1,
          shaftHalfW: 2.4,
          rootHalfW: 5.8,
          rootDiskH: 4,
          rootConeH: 8.5,
        })}
        fill={primaryFill}
        stroke="var(--text-strong)"
        strokeWidth="1.25"
        strokeLinejoin="round"
      />

      {/* Build plate */}
      <line x1="18" y1={plateY} x2="262" y2={plateY} stroke="var(--text-muted)" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

export function IslandDetectionSvg({
  islandCoverageSlider,
  minIslandAreaMm2,
  supportAllIslands,
  supportAllMinimaIslands,
  suppressTrivialOverhangLedges,
}: {
  islandCoverageSlider: number;
  minIslandAreaMm2: number;
  supportAllIslands: boolean;
  supportAllMinimaIslands: boolean;
  suppressTrivialOverhangLedges: boolean;
}) {
  const plateY = 108;
  const minimaActive = supportAllIslands || supportAllMinimaIslands || islandCoverageSlider >= 0.3;
  const ledgeActive = supportAllIslands || !suppressTrivialOverhangLedges || islandCoverageSlider >= 0.85;
  const microActive = supportAllIslands || (islandCoverageSlider >= 0.6 && minIslandAreaMm2 <= 0.15);

  const renderPillar = (x: number, topY: number, active: boolean) => (
    <g key={`p-${x}`}>
      <line
        x1={x}
        y1={topY}
        x2={x}
        y2={plateY}
        stroke={active ? 'var(--accent)' : 'var(--border-subtle)'}
        strokeWidth={active ? 2 : 1.15}
        strokeDasharray={active ? undefined : '2 3'}
        strokeLinecap="round"
      />
      <circle
        cx={x}
        cy={topY}
        r={active ? 2.8 : 2.1}
        fill={active ? 'var(--accent)' : 'var(--surface-0)'}
        stroke={active ? 'var(--accent)' : 'var(--text-muted)'}
        strokeWidth="1.2"
        opacity={active ? 1 : 0.6}
      />
    </g>
  );

  return (
    <svg
      viewBox="0 0 280 124"
      className="h-[124px] w-full block"
      style={{ background: 'var(--surface-0)' }}
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
    >
      {/* Model cross-section with 4 distinct feature types */}
      <path
        d="M 20 12 L 260 12 L 260 40 L 236 40 Q 228 52 220 40 L 188 40 L 188 54 L 154 54 L 154 40 L 128 40 Q 108 72 88 40 L 66 40 Q 52 84 38 40 L 20 40 Z"
        fill="var(--surface-2)"
        stroke="var(--border-subtle)"
        strokeWidth="1.2"
      />

      {/* 1. Primary detached start island (always supported) */}
      {renderPillar(52, 62, true)}
      {/* 2. Secondary mesh minimum */}
      {renderPillar(108, 56, minimaActive)}
      {/* 3. Shallow wall-backed overhang ledge */}
      {renderPillar(171, 54, ledgeActive)}
      {/* 4. Micro-detail bump */}
      {renderPillar(228, 46, microActive)}

      {/* Build plate */}
      <line x1="16" y1={plateY} x2="264" y2={plateY} stroke="var(--text-muted)" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

export function IslandMergeRadiusSvg({
  tipInfluenceRadiusMm,
  coverageTargetPercent,
}: {
  tipInfluenceRadiusMm: number;
  coverageTargetPercent: number;
}) {
  const plateY = 108;
  const ceilingY = 38;
  const mergeR = clamp(tipInfluenceRadiusMm * 14, 14, 42);
  const keptX = 96;
  const spanX1 = 26;
  const spanX2 = 254;
  const coveredWidth = ((spanX2 - spanX1) * clamp(coverageTargetPercent, 0, 100)) / 100;

  const nearbyRaw = [
    { x: keptX - 18, y: ceilingY },
    { x: keptX + 16, y: ceilingY },
    { x: keptX + 34, y: ceilingY },
  ];

  return (
    <svg
      viewBox="0 0 280 124"
      className="h-[124px] w-full block"
      style={{ background: 'var(--surface-0)' }}
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
    >
      {/* Model overhang slab */}
      <rect x={spanX1} y="12" width={spanX2 - spanX1} height={ceilingY - 12} rx="3" fill="var(--surface-2)" stroke="var(--border-subtle)" strokeWidth="1.2" />

      {/* Coverage target fill bar along underside */}
      <rect
        x={spanX1}
        y={ceilingY - 3}
        width={coveredWidth}
        height="4"
        rx="1"
        fill="var(--accent)"
        opacity="0.72"
      />

      {/* Merge radius circle around priority candidate */}
      <circle
        cx={keptX}
        cy={ceilingY}
        r={mergeR}
        fill="color-mix(in srgb, var(--accent), transparent 88%)"
        stroke="var(--accent)"
        strokeWidth="1.15"
        strokeDasharray="3 3"
      />

      {/* Kept priority support + secondary spaced supports */}
      <g stroke="var(--accent)" strokeWidth="2.1" strokeLinecap="round">
        <line x1={keptX} y1={ceilingY + 1} x2={keptX} y2={plateY} />
        <line x1="176" y1={ceilingY + 1} x2="176" y2={plateY} />
        <line x1="232" y1={ceilingY + 1} x2="232" y2={plateY} />
      </g>
      <circle cx={keptX} cy={ceilingY} r="3.4" fill="var(--accent)" />
      <circle cx="176" cy={ceilingY} r="2.8" fill="var(--accent)" />
      <circle cx="232" cy={ceilingY} r="2.8" fill="var(--accent)" />

      {/* Nearby raw candidates (absorbed if inside merge circle) */}
      {nearbyRaw.map((pt) => {
        const absorbed = Math.abs(pt.x - keptX) <= mergeR;
        return (
          <circle
            key={`raw-${pt.x}`}
            cx={pt.x}
            cy={pt.y}
            r="2.4"
            fill={absorbed ? 'var(--surface-0)' : 'var(--text-muted)'}
            stroke={absorbed ? 'var(--accent)' : 'var(--text-muted)'}
            strokeWidth="1.2"
            opacity={absorbed ? 0.9 : 0.7}
          />
        );
      })}

      {/* Build plate */}
      <line x1="16" y1={plateY} x2="264" y2={plateY} stroke="var(--text-muted)" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

export function BracingSchematicSvg({
  bracing,
  band,
  sizeScale,
}: {
  bracing: AutoSupportBracingSettings;
  band: SizingBand;
  sizeScale: number;
}) {
  const plateY = 222;
  const modelBottomY = 28;
  const x1 = 68;
  const x2 = 132;

  const effShaftMm = band.shaftDiameterMm * sizeScale;
  const effTipMm = Math.max(0.22, band.tipContactDiameterMm * sizeScale);
  const effRootMm = band.rootDiameterMm * sizeScale;

  const shaftHalfW = clamp(effShaftMm * 6.5, 4, 13);
  const tipHalfW = clamp(effTipMm * 9, 1.6, shaftHalfW - 1);
  const rootHalfW = clamp(effRootMm * 6, shaftHalfW + 3, 22);

  const rootDiskH = clamp(band.rootDiskHeightMm * 12, 5, 16);
  const rootConeH = clamp(band.rootConeHeightMm * 12, 6, 20);
  const tipH = clamp(band.tipLengthMm * 8, 16, 40);
  const penH = clamp(band.tipPenetrationMm * 14, 0, 10);

  const rootDiskTopY = plateY - rootDiskH;
  const rootConeTopY = rootDiskTopY - rootConeH;
  const tipBaseY = modelBottomY + tipH;

  const innerLeft = x1;
  const innerRight = x2;
  const innerSpan = innerRight - innerLeft;
  const bayH = innerSpan; // Exact 45° diagonals (|dy| === |dx|)

  const pxPerMm = (shaftHalfW * 2) / Math.max(0.2, effShaftMm);
  const braceHalfW = clamp((bracing.braceDiameterMm * pxPerMm) / 2, 1.25, 12);
  const braceStroke = bracing.enabled ? 'var(--accent)' : 'var(--border-subtle)';
  const braceFill = bracing.enabled
    ? 'color-mix(in srgb, var(--accent), var(--surface-1) 72%)'
    : 'var(--surface-2)';

  const initOffset = clamp(bracing.initialDistanceMm * 3, 2, 34);
  const intervalPx = clamp(bracing.patternIntervalMm * 4.5, 22, 84);

  const bays: Array<{ yBottom: number; yTop: number; pattern: AutoSupportBracingSettings['initialPattern'] }> = [];
  const initBottom = rootConeTopY - initOffset;
  if (initBottom - bayH >= tipBaseY - 4) {
    bays.push({ yBottom: initBottom, yTop: initBottom - bayH, pattern: bracing.initialPattern });
  } else if (initBottom > tipBaseY + 12) {
    bays.push({ yBottom: initBottom, yTop: initBottom - bayH, pattern: bracing.initialPattern });
  }

  let cursor = bracing.repeatingPattern === 'zigZag'
    ? (bays[0]?.yTop ?? initBottom)
    : initBottom - intervalPx;

  while (cursor - bayH >= tipBaseY - 8 && bays.length < 4) {
    bays.push({ yBottom: cursor, yTop: cursor - bayH, pattern: bracing.repeatingPattern });
    cursor -= bracing.repeatingPattern === 'zigZag' ? bayH : intervalPx;
  }

  const braceQuads: PointTuple[][] = [];
  const addBrace = (xa: number, ya: number, xb: number, yb: number) => {
    braceQuads.push(strutQuad(xa, ya, xb, yb, braceHalfW));
  };
  for (let bayIndex = 0; bayIndex < bays.length; bayIndex += 1) {
    const bay = bays[bayIndex];
    if (bay.pattern === 'crossDiagonal') {
      addBrace(innerLeft, bay.yBottom, innerRight, bay.yTop);
      addBrace(innerRight, bay.yBottom, innerLeft, bay.yTop);
    } else if (bay.pattern === 'singleDiagonal') {
      addBrace(innerLeft, bay.yBottom, innerRight, bay.yTop);
    } else {
      addBrace(
        bayIndex % 2 === 0 ? innerLeft : innerRight,
        bay.yBottom,
        bayIndex % 2 === 0 ? innerRight : innerLeft,
        bay.yTop,
      );
    }
  }
  const bracePath = unionQuadPaths(braceQuads);

  const renderSupport = (cx: number) => (
    <g key={`sup-${cx}`}>
      {penH > 0 && (
        <polygon
          points={`${cx - tipHalfW},${modelBottomY} ${cx + tipHalfW},${modelBottomY} ${cx + tipHalfW * 0.72},${modelBottomY - penH} ${cx - tipHalfW * 0.72},${modelBottomY - penH}`}
          fill="color-mix(in srgb, var(--accent), transparent 60%)"
        />
      )}
      <polygon
        points={`${cx - tipHalfW},${modelBottomY} ${cx + tipHalfW},${modelBottomY} ${cx + shaftHalfW},${tipBaseY} ${cx - shaftHalfW},${tipBaseY}`}
        fill="var(--surface-2)"
        stroke="var(--text-muted)"
        strokeWidth="1.2"
      />
      <rect
        x={cx - shaftHalfW}
        y={tipBaseY}
        width={shaftHalfW * 2}
        height={Math.max(8, rootConeTopY - tipBaseY)}
        fill="var(--surface-2)"
        stroke="var(--text-muted)"
        strokeWidth="1.2"
      />
      <polygon
        points={`${cx - shaftHalfW},${rootConeTopY} ${cx + shaftHalfW},${rootConeTopY} ${cx + rootHalfW},${rootDiskTopY} ${cx - rootHalfW},${rootDiskTopY}`}
        fill="var(--surface-2)"
        stroke="var(--text-muted)"
        strokeWidth="1.2"
      />
      <rect
        x={cx - rootHalfW}
        y={rootDiskTopY}
        width={rootHalfW * 2}
        height={rootDiskH}
        rx="1.5"
        fill="var(--surface-2)"
        stroke="var(--text-muted)"
        strokeWidth="1.2"
      />
    </g>
  );

  return (
    <svg
      viewBox="0 0 200 240"
      className="h-full w-full block"
      style={{ background: 'var(--surface-0)' }}
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
    >
      {/* Model overhang slab */}
      <rect
        x="22"
        y="8"
        width="156"
        height={modelBottomY - 8}
        rx="3"
        fill="var(--surface-2)"
        stroke="var(--border-subtle)"
        strokeWidth="1.2"
      />

      {/* Exact 45° brace bays between inner shaft edges, unioned into one connected outline */}
      {bracePath && (
        <path
          d={bracePath}
          fill={braceFill}
          fillRule="nonzero"
          stroke={braceStroke}
          strokeWidth={bracing.enabled ? 1.2 : 1}
          strokeDasharray={bracing.enabled ? undefined : '3 3'}
          strokeLinejoin="round"
          opacity={bracing.enabled ? 0.95 : 0.45}
        />
      )}

      {/* Twin real support geometry profiles */}
      {renderSupport(x1)}
      {renderSupport(x2)}

      {/* Build plate */}
      <line x1="16" y1={plateY} x2="184" y2={plateY} stroke="var(--text-muted)" strokeWidth="2.2" strokeLinecap="round" />
    </svg>
  );
}
