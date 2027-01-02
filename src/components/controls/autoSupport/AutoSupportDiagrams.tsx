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

function angledContactConePath(
  tipX: number,
  tipY: number,
  socketX: number,
  socketY: number,
  baseHalfW = 1.35,
  tipHalfW = 0.5,
): string {
  return taperedStrutPath(socketX, socketY, baseHalfW, tipX, tipY, tipHalfW);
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
  const transitionYAt = (x: number): number => clamp(undersideY(x) + 34, 72, 86);
  const treeDefinitions = [
    {
      cx: 56,
      trunkTopY: 84,
      branches: [
        { kx: 38, ky: 62, tips: [26, 44] },
        { kx: 72, ky: 64, tips: [62, 82] },
      ],
    },
    {
      cx: 122,
      trunkTopY: 88,
      branches: [
        { kx: 108, ky: 70, tips: [98, 118] },
        { kx: 138, ky: 68, tips: [128, 148] },
      ],
    },
    {
      cx: 186,
      trunkTopY: 82,
      branches: [
        { kx: 170, ky: 60, tips: [160, 180] },
        { kx: 204, ky: 60, tips: [194, 214] },
      ],
    },
  ];

  const braceQuads: PointTuple[][] = [];
  if (style === 'hybrid') {
    for (let i = 0; i < hybridXs.length - 1; i += 1) {
      const xL = hybridXs[i]!;
      const xR = hybridXs[i + 1]!;
      const bayH = xR - xL;
      if (bayH < 8) continue;
      const maxTopY = Math.min(transitionYAt(xL), transitionYAt(xR)) - 4;
      let yBottom = plateY - 14;
      let count = 0;
      while (yBottom - bayH * 0.55 >= maxTopY && count < 4) {
        const yTop = Math.max(maxTopY, yBottom - bayH);
        braceQuads.push(
          strutQuad(xL, yBottom, xR, yTop, 1.1),
          strutQuad(xR, yBottom, xL, yTop, 1.1),
        );
        yBottom = yTop;
        count += 1;
      }
    }
  } else if (style === 'lattice') {
    for (let i = 0; i < latticeXs.length - 1; i += 1) {
      const xL = latticeXs[i]!;
      const xR = latticeXs[i + 1]!;
      const bayH = xR - xL;
      if (bayH < 8) continue;
      const keepOutY = Math.max(undersideY(xL), undersideY(xR)) + 13;
      let yBottom = plateY - 14;
      let count = 0;
      while (yBottom - bayH * 0.55 >= keepOutY && count < 5) {
        const yTop = Math.max(keepOutY, yBottom - bayH);
        braceQuads.push(
          strutQuad(xL, yBottom, xR, yTop, 1.05),
          strutQuad(xR, yBottom, xL, yTop, 1.05),
        );
        yBottom = yTop;
        count += 1;
      }
    }
  }
  const bracePath = unionQuadPaths(braceQuads);
  const hybridCellW = hybridXs.length > 1 ? hybridXs[1]! - hybridXs[0]! : 40;
  const hybridFanSpread = clamp(hybridCellW * 0.34, 8, 18);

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

      {/* Subtle canopy transition guide for hybrid lattice */}
      {style === 'hybrid' && (
        <line
          x1="20"
          y1="78"
          x2="220"
          y2="78"
          stroke={modelStroke}
          strokeWidth="1"
          strokeDasharray="3 3"
          opacity="0.38"
        />
      )}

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

      {style === 'tree' && treeDefinitions.map(({ cx, trunkTopY, branches }) => (
        <g key={`tree-${cx}`}>
          <path
            d={supportProfilePath(cx, trunkTopY, plateY, {
              topHalfW: 3.1,
              shaftHalfW: 3.1,
              rootHalfW: 7.2,
              rootConeH: 9.5,
              rootDiskH: 4,
            })}
            fill={supportFill}
            stroke={supportStroke}
            strokeWidth={1.25}
            strokeLinejoin="round"
          />
          {branches.map((br) => (
            <g key={`br-${cx}-${br.kx}`}>
              <path
                d={taperedStrutPath(cx, trunkTopY, 2.1, br.kx, br.ky, 1.45)}
                fill={supportFill}
                stroke={supportStroke}
                strokeWidth={1.1}
                strokeLinejoin="round"
              />
              {br.tips.map((tx) => {
                const ty = undersideY(tx);
                const len = Math.hypot(tx - br.kx, ty - br.ky) || 1;
                const sx = tx - ((tx - br.kx) / len) * 5;
                const sy = ty - ((ty - br.ky) / len) * 5;
                return (
                  <g key={`leaf-${cx}-${tx}`}>
                    <path
                      d={taperedStrutPath(br.kx, br.ky, 1.25, sx, sy, 0.75)}
                      fill={supportFill}
                      stroke={supportStroke}
                      strokeWidth={0.95}
                      strokeLinejoin="round"
                    />
                    <path d={angledContactConePath(tx, ty, sx, sy, 1.1, 0.45)} fill={supportStroke} />
                  </g>
                );
              })}
              <circle cx={br.kx} cy={br.ky} r={2} fill={supportFill} stroke={supportStroke} strokeWidth={1.05} />
            </g>
          ))}
          <circle cx={cx} cy={trunkTopY} r={2.6} fill={supportFill} stroke={supportStroke} strokeWidth={1.15} />
        </g>
      ))}

      {style === 'hybrid' && hybridXs.map((x) => {
        const transY = transitionYAt(x);
        const contacts = [Math.max(24, x - hybridFanSpread), x, Math.min(216, x + hybridFanSpread)];
        return (
          <g key={`hybrid-${x}`}>
            {contacts.map((tx, idx) => {
              const ty = undersideY(tx);
              const len = Math.hypot(tx - x, ty - transY) || 1;
              const sx = tx - ((tx - x) / len) * 5;
              const sy = ty - ((ty - transY) / len) * 5;
              return (
                <g key={`hybrid-branch-${x}-${idx}`}>
                  <path
                    d={taperedStrutPath(x, transY, idx === 1 ? 1.5 : 1.35, sx, sy, 0.72)}
                    fill={supportFill}
                    stroke={supportStroke}
                    strokeWidth={1}
                    strokeLinejoin="round"
                  />
                  <path d={angledContactConePath(tx, ty, sx, sy, 1.1, 0.45)} fill={supportStroke} />
                </g>
              );
            })}
            <path
              d={supportProfilePath(x, transY, plateY, {
                topHalfW: 2.9,
                shaftHalfW: 2.9,
                rootHalfW: 6.8,
                rootConeH: 9,
                rootDiskH: 4,
              })}
              fill={supportFill}
              stroke={supportStroke}
              strokeWidth={1.2}
              strokeLinejoin="round"
            />
            <circle cx={x} cy={transY} r={2.5} fill={supportFill} stroke={supportStroke} strokeWidth={1.1} />
          </g>
        );
      })}

      {style === 'lattice' && latticeXs.map((x) => (
        <path
          key={`lattice-${x}`}
          d={supportProfilePath(x, undersideY(x), plateY, {
            tip: true,
            tipH: 9,
            shaftHalfW: 2.5,
            rootHalfW: 6.2,
            rootConeH: 8.5,
            rootDiskH: 4,
          })}
          fill={supportFill}
          stroke={supportStroke}
          strokeWidth={1.2}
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

      {/* Realistic rooted support profiles under cantilevered overhang */}
      {supports.map((pt, idx) => (
        <path
          key={`sup-${idx}`}
          d={supportProfilePath(pt.x, pt.y, plateY, {
            tip: true,
            tipH: 7.5,
            tipHalfW: 0.95,
            shaftHalfW: 2.35,
            rootHalfW: 5.5,
            rootDiskH: 3.6,
            rootConeH: 7,
          })}
          fill="color-mix(in srgb, var(--accent), var(--surface-1) 78%)"
          stroke="var(--accent)"
          strokeWidth="1.15"
          strokeLinejoin="round"
        />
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
  const flatStep = clamp(baseSpacing * flatDensityBoost * 5.2, 13, 34);
  const slopeStep = clamp(baseSpacing * slopeRelaxFactor * 5.2, 16, 48);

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
      {flatXs.map((x) => (
        <path
          key={`fp-${x}`}
          d={supportProfilePath(x, flatY, plateY, {
            tip: true,
            tipH: 7,
            tipHalfW: 0.9,
            shaftHalfW: 2.05,
            rootHalfW: 4.8,
            rootDiskH: 3.4,
            rootConeH: 6.5,
          })}
          fill="color-mix(in srgb, var(--accent), var(--surface-1) 78%)"
          stroke="var(--accent)"
          strokeWidth="1.1"
          strokeLinejoin="round"
        />
      ))}

      {/* Slope supports (wider) */}
      {slopeXs.map((x) => (
        <path
          key={`sp-${x}`}
          d={supportProfilePath(x, slopeYAt(x), plateY, {
            tip: true,
            tipH: 7,
            tipHalfW: 0.9,
            shaftHalfW: 2.05,
            rootHalfW: 4.8,
            rootDiskH: 3.4,
            rootConeH: 6.5,
          })}
          fill="var(--surface-2)"
          stroke="var(--text-muted)"
          strokeWidth="1.05"
          strokeLinejoin="round"
          opacity="0.86"
        />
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
  const undersideY = 38;
  const outerKnotY = 86;
  const innerKnotY = 68;
  const rise = outerKnotY - undersideY;
  const reach = clamp(leafFanRadiusMm * 7.8, 22, 104);
  const angleRad = (clamp(leafFanMaxAngleDeg, 20, 80) * Math.PI) / 180;
  const spread = Math.min(reach, Math.tan(angleRad) * rise);
  const bracketY = plateY - 10;
  const fanAngle = Math.atan2(spread, rise);
  const arcRadius = 22;
  const arcEndX = cx + Math.sin(fanAngle) * arcRadius;
  const arcEndY = outerKnotY - Math.cos(fanAngle) * arcRadius;
  const innerLeaves = [-0.48, 0.48];
  const outerBranches = [-1, 1] as const;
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
        points={`${cx},${outerKnotY} ${cx - spread},${undersideY} ${cx + spread},${undersideY}`}
        fill="color-mix(in srgb, var(--accent), transparent 86%)"
      />
      {/* Vertical datum & right-side radius drop-guide */}
      <g stroke={guideStroke} strokeWidth="1" strokeDasharray="2 3" opacity="0.72">
        <line x1={cx} y1={undersideY + 2} x2={cx} y2={outerKnotY} />
        <line x1={cx + spread} y1={undersideY + 2} x2={cx + spread} y2={bracketY + 2} />
      </g>
      {/* Radius R bracket from trunk centerline to outer tip */}
      <g stroke="var(--accent)" strokeWidth="1.15" opacity="0.82">
        <line x1={cx + 3.2} y1={bracketY} x2={cx + spread} y2={bracketY} />
        <line x1={cx + spread} y1={bracketY - 4} x2={cx + spread} y2={bracketY + 4} />
      </g>
      {/* Max-angle arc from vertical */}
      <path
        d={`M ${cx} ${outerKnotY - arcRadius} A ${arcRadius} ${arcRadius} 0 0 1 ${arcEndX} ${arcEndY}`}
        fill="none"
        stroke="var(--accent)"
        strokeWidth="1.2"
        opacity="0.8"
      />

      {/* Model overhang slab */}
      <rect x="18" y="10" width="244" height={undersideY - 10} rx="4" fill="var(--surface-2)" stroke="var(--border-subtle)" strokeWidth="1.1" />
      <line x1="24" y1="15" x2="256" y2="15" stroke="var(--border-subtle)" strokeWidth="0.8" opacity="0.45" />

      {/* Inner direct leaves */}
      {innerLeaves.map((fraction, index) => {
        const tipX = cx + fraction * spread;
        const dx = tipX - cx;
        const dy = undersideY - innerKnotY;
        const len = Math.hypot(dx, dy) || 1;
        const socketX = tipX - (dx / len) * 5.2;
        const socketY = undersideY - (dy / len) * 5.2;
        return (
          <g key={`fan-leaf-${index}`}>
            <path
              d={taperedStrutPath(cx, innerKnotY, 1.35, socketX, socketY, 0.72)}
              fill={supportFill}
              stroke={supportStroke}
              strokeWidth="1.05"
              strokeLinejoin="round"
            />
            <path
              d={angledContactConePath(tipX, undersideY, socketX, socketY, 1.2, 0.46)}
              fill={supportStroke}
            />
          </g>
        );
      })}

      {/* Outer articulated branches with optional 2nd-level leaf fan-out */}
      {outerBranches.map((sign) => {
        const tipX = cx + sign * spread;
        const elbowX = cx + sign * spread * 0.84;
        const elbowY = undersideY + 15;
        const neckDx = tipX - elbowX;
        const neckDy = undersideY - elbowY;
        const neckLen = Math.hypot(neckDx, neckDy) || 1;
        const socketX = tipX - (neckDx / neckLen) * 5.2;
        const socketY = undersideY - (neckDy / neckLen) * 5.2;

        const subLeafTipX = cx + sign * spread * 0.72;
        const subDx = subLeafTipX - elbowX;
        const subDy = undersideY - elbowY;
        const subLen = Math.hypot(subDx, subDy) || 1;
        const subSocketX = subLeafTipX - (subDx / subLen) * 4.8;
        const subSocketY = undersideY - (subDy / subLen) * 4.8;

        return (
          <g key={`fan-branch-${sign}`}>
            <path
              d={taperedStrutPath(cx, outerKnotY, 1.55, elbowX, elbowY, 1.55)}
              fill={supportFill}
              stroke={supportStroke}
              strokeWidth="1.1"
              strokeLinejoin="round"
            />
            {spread >= 46 && (
              <>
                <path
                  d={taperedStrutPath(elbowX, elbowY, 1.15, subSocketX, subSocketY, 0.68)}
                  fill={supportFill}
                  stroke={supportStroke}
                  strokeWidth="0.95"
                  strokeLinejoin="round"
                />
                <path
                  d={angledContactConePath(subLeafTipX, undersideY, subSocketX, subSocketY, 1.1, 0.44)}
                  fill={supportStroke}
                />
              </>
            )}
            <path
              d={taperedStrutPath(elbowX, elbowY, 1.35, socketX, socketY, 0.8)}
              fill={supportFill}
              stroke={supportStroke}
              strokeWidth="1.05"
              strokeLinejoin="round"
            />
            <path
              d={angledContactConePath(tipX, undersideY, socketX, socketY, 1.25, 0.48)}
              fill={supportStroke}
            />
            <circle cx={elbowX} cy={elbowY} r="2" fill={supportFill} stroke={supportStroke} strokeWidth="1.05" />
          </g>
        );
      })}

      {/* Full cylindrical rooted host trunk reaching its own contact cone */}
      <path
        d={supportProfilePath(cx, undersideY, plateY, {
          tip: true,
          tipH: 8.5,
          tipHalfW: 1.05,
          topHalfW: 3.1,
          shaftHalfW: 3.1,
          rootHalfW: 7.4,
          rootDiskH: 4.2,
          rootConeH: 9,
        })}
        fill={supportFill}
        stroke={supportStroke}
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
      <circle cx={cx} cy={innerKnotY} r="2.7" fill={supportFill} stroke={supportStroke} strokeWidth="1.1" />
      <circle cx={cx} cy={outerKnotY} r="2.9" fill={supportFill} stroke={supportStroke} strokeWidth="1.15" />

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
  const count = clamp(Math.round(maxAttachmentsPerTrunk), 2, 12);
  const spanX = clamp(58 + count * 3.8, 66, 102);
  const undersideY = (x: number): number => {
    const t = clamp((x - 20) / 240, 0, 1);
    return 36 - 48 * t * (1 - t);
  };
  const normalAt = (x: number): { nx: number; ny: number } => {
    const t = clamp((x - 20) / 240, 0, 1);
    const dydx = (-48 * (1 - 2 * t)) / 240;
    const tx = 1;
    const ty = dydx;
    const len = Math.hypot(tx, ty) || 1;
    // Outward downward normal into free space below the underside.
    return { nx: -ty / len, ny: tx / len };
  };
  const shaftHalfW = clamp(2.5 + count * 0.14, 2.7, 4.1);
  const rootHalfW = clamp(shaftHalfW + 4.2, 6.9, 8.6);
  const centerTipY = undersideY(cx);

  const tips: Array<{ x: number; y: number; knotY: number; isBranch: boolean }> = [];
  for (let i = 0; i < count; i += 1) {
    const t = count === 1 ? 0 : i / (count - 1) - 0.5;
    const absT = Math.abs(t) * 2;
    const x = cx + t * spanX * 2;
    const y = undersideY(x);
    // Outer members sprout lower on the trunk as articulated branches.
    const knotY = 66 + absT * 24;
    tips.push({ x, y, knotY, isBranch: absT > 0.5 });
  }
  const supportStroke = 'var(--accent)';
  const supportFill = 'color-mix(in srgb, var(--accent), var(--surface-1) 78%)';
  const knotHalfW = clamp(1.1 + count * 0.04, 1.15, 1.55);
  const branchHalfW = clamp(1.3 + count * 0.03, 1.3, 1.65);
  const tipHalfW = clamp(0.42 + count * 0.015, 0.45, 0.6);
  const knotTiers = Array.from(new Set(tips.map((t) => Math.round(t.knotY))));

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
        d="M 20 10 L 260 10 L 260 36 Q 140 12 20 36 Z"
        fill="var(--surface-2)"
        stroke="var(--border-subtle)"
        strokeWidth="1.1"
      />
      <line x1="27" y1="15" x2="253" y2="15" stroke="var(--border-subtle)" strokeWidth="0.8" opacity="0.45" />

      {/* Leaf and articulated branch profiles with honest cap-orbiting vs normal-locked tips */}
      {tips.map((tip, idx) => {
        const coneLen = 5.4;
        const elbowX = cx + (tip.x - cx) * 0.82;
        const elbowY = Math.min(tip.knotY - 8, tip.y + 15);
        const fromX = tip.isBranch ? elbowX : cx;
        const fromY = tip.isBranch ? elbowY : tip.knotY;
        let socketX: number;
        let socketY: number;
        if (knotWeightedLeafNormals) {
          const dx = tip.x - fromX;
          const dy = tip.y - fromY;
          const len = Math.hypot(dx, dy) || 1;
          socketX = tip.x - (dx / len) * coneLen;
          socketY = tip.y - (dy / len) * coneLen;
        } else {
          const { nx, ny } = normalAt(tip.x);
          socketX = tip.x + nx * coneLen;
          socketY = tip.y + ny * coneLen;
        }
        return (
          <g key={`b-${idx}`}>
            {tip.isBranch ? (
              <>
                <path
                  d={taperedStrutPath(cx, tip.knotY, branchHalfW, elbowX, elbowY, branchHalfW)}
                  fill={supportFill}
                  stroke={supportStroke}
                  strokeWidth={count > 8 ? 0.85 : 1.05}
                  strokeLinejoin="round"
                />
                <path
                  d={taperedStrutPath(elbowX, elbowY, branchHalfW * 0.85, socketX, socketY, tipHalfW + 0.18)}
                  fill={supportFill}
                  stroke={supportStroke}
                  strokeWidth={count > 8 ? 0.85 : 1}
                  strokeLinejoin="round"
                />
                <circle cx={elbowX} cy={elbowY} r={1.85} fill={supportFill} stroke={supportStroke} strokeWidth={0.95} />
              </>
            ) : (
              <path
                d={taperedStrutPath(cx, tip.knotY, knotHalfW, socketX, socketY, tipHalfW + 0.15)}
                fill={supportFill}
                stroke={supportStroke}
                strokeWidth={count > 8 ? 0.85 : 1}
                strokeLinejoin="round"
              />
            )}
            <path
              d={angledContactConePath(tip.x, tip.y, socketX, socketY, count > 8 ? 1.05 : 1.25, 0.45)}
              fill={supportStroke}
            />
            {!knotWeightedLeafNormals && (
              <circle cx={socketX} cy={socketY} r={1.15} fill="var(--surface-0)" stroke={supportStroke} strokeWidth={0.9} />
            )}
          </g>
        );
      })}

      {/* Load-thickened cylindrical host trunk rising to its own tip cone */}
      <path
        d={supportProfilePath(cx, centerTipY, plateY, {
          tip: true,
          tipH: 8.5,
          tipHalfW: 1.05,
          topHalfW: shaftHalfW,
          shaftHalfW,
          rootHalfW,
          rootDiskH: 4.2,
          rootConeH: 9,
        })}
        fill={supportFill}
        stroke={supportStroke}
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
      {knotTiers.map((ky) => (
        <circle
          key={`tier-${ky}`}
          cx={cx}
          cy={ky}
          r={clamp(shaftHalfW * 0.72, 2.2, 2.9)}
          fill={supportFill}
          stroke={supportStroke}
          strokeWidth="1"
        />
      ))}

      {/* Build plate */}
      <line x1="16" y1={plateY} x2="264" y2={plateY} stroke="var(--text-muted)" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

export function StabilizationAnchorsSvg({ enabled }: { enabled: boolean }) {
  const plateY = 110;
  const accentStroke = enabled
    ? 'var(--accent)'
    : 'color-mix(in srgb, var(--text-muted), var(--border-subtle) 45%)';
  const accentFill = enabled
    ? 'color-mix(in srgb, var(--accent), var(--surface-1) 80%)'
    : 'var(--surface-2)';
  const braceFill = enabled
    ? 'color-mix(in srgb, var(--accent), var(--surface-1) 88%)'
    : 'none';
  const primaryFill = 'color-mix(in srgb, var(--text-strong), var(--surface-1) 86%)';
  const primaryStroke = 'var(--text-strong)';
  const undersideY = (x: number): number => 74 - ((x - 48) / 176) * 32;
  const primaryXs = [64, 96];
  const anchorXs = [152, 196];
  const comX = 158;
  const comY = 40;

  const primaryBracePath = unionQuadPaths([
    strutQuad(64, plateY - 12, 96, plateY - 26, 0.9),
    strutQuad(96, plateY - 12, 64, plateY - 26, 0.9),
  ]);
  const anchorBracePath = unionQuadPaths([
    strutQuad(152, plateY - 14, 196, plateY - 42, 0.95),
    strutQuad(196, plateY - 14, 152, plateY - 42, 0.95),
  ]);

  return (
    <svg
      viewBox="0 0 280 124"
      className="h-[124px] w-full block"
      style={{ background: 'var(--surface-0)' }}
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
    >
      {/* Center-of-mass plumb line dropping outside the narrow primary base */}
      <line
        x1={comX}
        y1={comY}
        x2={comX}
        y2={plateY}
        stroke={enabled ? 'var(--accent)' : 'var(--text-muted)'}
        strokeWidth="1"
        strokeDasharray="3 3"
        opacity={enabled ? 0.7 : 0.6}
      />

      {/* Tipping-moment arc when stabilization anchors are off */}
      {!enabled && (
        <path
          d="M 106 86 A 38 38 0 0 1 138 66"
          fill="none"
          stroke="var(--text-muted)"
          strokeWidth="1.2"
          strokeDasharray="2.5 2.5"
          opacity="0.7"
        />
      )}

      {/* Primary start-base cross-brace */}
      {primaryBracePath && (
        <path
          d={primaryBracePath}
          fill="color-mix(in srgb, var(--text-strong), var(--surface-1) 88%)"
          fillRule="nonzero"
          stroke={primaryStroke}
          strokeWidth="0.9"
          strokeLinejoin="round"
          opacity="0.65"
        />
      )}

      {/* Stabilization anchor cross-brace */}
      {anchorBracePath && (
        <path
          d={anchorBracePath}
          fill={braceFill}
          fillRule="nonzero"
          stroke={accentStroke}
          strokeWidth="0.95"
          strokeDasharray={enabled ? undefined : '2.5 2.5'}
          strokeLinejoin="round"
          opacity={enabled ? 0.9 : 0.55}
        />
      )}

      {/* Tilted cantilevered model section */}
      <path
        d="M 48 56 L 216 14 L 226 42 L 48 74 Z"
        fill="var(--surface-2)"
        stroke="var(--border-subtle)"
        strokeWidth="1.15"
        strokeLinejoin="round"
      />
      <line x1="56" y1="60" x2="210" y2="21" stroke="var(--border-subtle)" strokeWidth="0.8" opacity="0.4" />

      {/* CAD Center-of-Mass marker inside the model */}
      <g>
        <circle cx={comX} cy={comY} r="4.8" fill="var(--surface-0)" stroke={enabled ? 'var(--accent)' : 'var(--text-muted)'} strokeWidth="1.1" />
        <path d={`M ${comX} ${comY} L ${comX} ${comY - 4.8} A 4.8 4.8 0 0 1 ${comX + 4.8} ${comY} Z`} fill={enabled ? 'var(--accent)' : 'var(--text-muted)'} />
        <path d={`M ${comX} ${comY} L ${comX} ${comY + 4.8} A 4.8 4.8 0 0 1 ${comX - 4.8} ${comY} Z`} fill={enabled ? 'var(--accent)' : 'var(--text-muted)'} />
      </g>

      {/* Primary start supports (always active) */}
      {primaryXs.map((x) => (
        <path
          key={`ps-${x}`}
          d={supportProfilePath(x, undersideY(x), plateY, {
            tip: true,
            tipH: 7.5,
            tipHalfW: 1,
            shaftHalfW: 2.5,
            rootHalfW: 5.9,
            rootDiskH: 3.8,
            rootConeH: 7.5,
          })}
          fill={primaryFill}
          stroke={primaryStroke}
          strokeWidth="1.2"
          strokeLinejoin="round"
        />
      ))}

      {/* Stabilization anchor supports capturing the COM */}
      {anchorXs.map((x) => (
        <path
          key={`sa-${x}`}
          d={supportProfilePath(x, undersideY(x), plateY, {
            tip: true,
            tipH: 8,
            tipHalfW: 1.05,
            shaftHalfW: 2.6,
            rootHalfW: 6.2,
            rootDiskH: 3.8,
            rootConeH: 8,
          })}
          fill={accentFill}
          stroke={accentStroke}
          strokeWidth={enabled ? 1.2 : 1}
          strokeDasharray={enabled ? undefined : '2.5 2.5'}
          strokeLinejoin="round"
          opacity={enabled ? 1 : 0.65}
        />
      ))}

      {/* Build plate */}
      <line x1="18" y1={plateY} x2="262" y2={plateY} stroke="var(--text-muted)" strokeWidth="2" strokeLinecap="round" />

      {/* Support-base footprint bracket showing widened stable zone */}
      {enabled && (
        <g stroke="var(--accent)" strokeWidth="1.2" opacity="0.85">
          <line x1="58" y1={plateY + 6} x2="202" y2={plateY + 6} />
          <line x1="58" y1={plateY + 3.5} x2="58" y2={plateY + 8.5} />
          <line x1="202" y1={plateY + 3.5} x2="202" y2={plateY + 8.5} />
        </g>
      )}
    </svg>
  );
}

export function MinimaReinforcementSvg({ enabled }: { enabled: boolean }) {
  const cx = 140;
  const plateY = 110;
  const accentStroke = enabled
    ? 'var(--accent)'
    : 'color-mix(in srgb, var(--text-muted), var(--border-subtle) 45%)';
  const accentFill = enabled
    ? 'color-mix(in srgb, var(--accent), var(--surface-1) 80%)'
    : 'var(--surface-2)';
  const primaryFill = 'color-mix(in srgb, var(--text-strong), var(--surface-1) 86%)';
  const primaryStroke = 'var(--text-strong)';
  const apexY = 62;
  const chinY = (x: number): number => {
    const u = clamp(Math.abs(x - cx) / 56, 0, 1);
    return apexY - 26 * (1 - Math.cos(u * Math.PI * 0.5));
  };
  const crownLeaves = [
    { x: 112, knotY: 84 },
    { x: 126, knotY: 77 },
    { x: 154, knotY: 77 },
    { x: 168, knotY: 84 },
  ];

  return (
    <svg
      viewBox="0 0 280 124"
      className="h-[124px] w-full block"
      style={{ background: 'var(--surface-0)' }}
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
    >
      {/* Sculpted hanging local-minimum ridge */}
      <path
        d="M 48 16 L 232 16 L 232 32 C 194 32 168 62 140 62 C 112 62 86 32 48 32 Z"
        fill="var(--surface-2)"
        stroke="var(--border-subtle)"
        strokeWidth="1.15"
        strokeLinejoin="round"
      />
      <line x1="56" y1="21" x2="224" y2="21" stroke="var(--border-subtle)" strokeWidth="0.8" opacity="0.4" />

      {/* Reinforcement crown leaves fanning off the single primary trunk */}
      {crownLeaves.map((leaf) => {
        const ty = chinY(leaf.x);
        const dx = leaf.x - cx;
        const dy = ty - leaf.knotY;
        const len = Math.hypot(dx, dy) || 1;
        const sx = leaf.x - (dx / len) * 5;
        const sy = ty - (dy / len) * 5;
        return (
          <g key={`mr-${leaf.x}`} opacity={enabled ? 1 : 0.62}>
            <path
              d={taperedStrutPath(cx, leaf.knotY, 1.35, sx, sy, 0.7)}
              fill={accentFill}
              stroke={accentStroke}
              strokeWidth={enabled ? 1.05 : 0.95}
              strokeDasharray={enabled ? undefined : '2.5 2.5'}
              strokeLinejoin="round"
            />
            <path
              d={angledContactConePath(leaf.x, ty, sx, sy, 1.2, 0.45)}
              fill={enabled ? accentStroke : 'var(--text-muted)'}
            />
          </g>
        );
      })}

      {/* Single primary minimum trunk standing at the apex */}
      <path
        d={supportProfilePath(cx, apexY, plateY, {
          tip: true,
          tipH: 8,
          tipHalfW: 1.05,
          topHalfW: 2.8,
          shaftHalfW: 2.8,
          rootHalfW: 6.8,
          rootDiskH: 4,
          rootConeH: 8.5,
        })}
        fill={primaryFill}
        stroke={primaryStroke}
        strokeWidth="1.25"
        strokeLinejoin="round"
      />
      <circle cx={cx} cy={77} r="2.3" fill={primaryFill} stroke={primaryStroke} strokeWidth="1" />
      <circle cx={cx} cy={84} r="2.5" fill={primaryFill} stroke={primaryStroke} strokeWidth="1.05" />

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

  const renderPillar = (x: number, topY: number, active: boolean, primary = false) => {
    const stroke = primary
      ? 'var(--text-strong)'
      : active
        ? 'var(--accent)'
        : 'var(--border-subtle)';
    const fill = primary
      ? 'color-mix(in srgb, var(--text-strong), var(--surface-1) 86%)'
      : active
        ? 'color-mix(in srgb, var(--accent), var(--surface-1) 78%)'
        : 'none';
    return (
      <g key={`p-${x}`}>
        <path
          d={supportProfilePath(x, topY, plateY, {
            tip: true,
            tipH: 7.5,
            tipHalfW: 0.95,
            shaftHalfW: 2.3,
            rootHalfW: 5.4,
            rootDiskH: 3.6,
            rootConeH: 7,
          })}
          fill={fill}
          stroke={stroke}
          strokeWidth={active || primary ? 1.15 : 1}
          strokeDasharray={active || primary ? undefined : '2.5 2.5'}
          strokeLinejoin="round"
          opacity={active || primary ? 1 : 0.62}
        />
        {!active && !primary && (
          <circle
            cx={x}
            cy={topY}
            r="2.1"
            fill="var(--surface-0)"
            stroke="var(--text-muted)"
            strokeWidth="1.1"
            opacity="0.7"
          />
        )}
      </g>
    );
  };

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
      {renderPillar(52, 62, true, true)}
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
      {[keptX, 176, 232].map((x) => (
        <path
          key={`kept-${x}`}
          d={supportProfilePath(x, ceilingY, plateY, {
            tip: true,
            tipH: 7.5,
            tipHalfW: 0.95,
            shaftHalfW: 2.35,
            rootHalfW: 5.5,
            rootDiskH: 3.6,
            rootConeH: 7,
          })}
          fill="color-mix(in srgb, var(--accent), var(--surface-1) 78%)"
          stroke="var(--accent)"
          strokeWidth="1.15"
          strokeLinejoin="round"
        />
      ))}

      {/* Nearby raw candidates (absorbed if inside merge circle, kept as slim supports outside) */}
      {nearbyRaw.map((pt) => {
        const absorbed = Math.abs(pt.x - keptX) <= mergeR;
        if (!absorbed) {
          return (
            <path
              key={`raw-${pt.x}`}
              d={supportProfilePath(pt.x, pt.y, plateY, {
                tip: true,
                tipH: 7,
                tipHalfW: 0.85,
                shaftHalfW: 1.9,
                rootHalfW: 4.5,
                rootDiskH: 3.2,
                rootConeH: 6,
              })}
              fill="var(--surface-2)"
              stroke="var(--text-muted)"
              strokeWidth="1.05"
              strokeLinejoin="round"
              opacity="0.82"
            />
          );
        }
        return (
          <circle
            key={`raw-${pt.x}`}
            cx={pt.x}
            cy={pt.y}
            r="2.4"
            fill="var(--surface-0)"
            stroke="var(--accent)"
            strokeWidth="1.2"
            opacity="0.92"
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
