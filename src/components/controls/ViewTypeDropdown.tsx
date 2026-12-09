"use client";

import React from 'react';
import {
  AppWindow,
  Camera,
  Grid3X3,
  Layers3,
  Paintbrush,
  Palette,
  Scan,
  Eye,
} from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import type { MessageDescriptor } from '@lingui/core';
import { MESH_SHADER_OPTIONS, type MeshShaderType } from '@/features/shaders/mesh';
import { isMeshShaderAvailable } from '@/features/slicing/perLayerSettingsExperiment';
import { SelectDropdown } from '@/components/ui/SelectDropdown';
import { AlertDiamondIcon } from '@/components/atoms/AlertDiamondIcon';

type ViewTypeDropdownProps = {
  value: MeshShaderType;
  onChange: (value: MeshShaderType) => void;
  fullWidth?: boolean;
  className?: string;
  iconOnly?: boolean;
  title?: string;
};

function getViewTypeIcon(type: MeshShaderType) {
  switch (type) {
    case 'profile':
      return <Palette className="h-3.5 w-3.5" />;
    case 'soft_clay':
      return <Paintbrush className="h-3.5 w-3.5" />;
    case 'normal_debug':
      return <Scan className="h-3.5 w-3.5" />;
    case 'wireframe':
      return <Grid3X3 className="h-3.5 w-3.5" />;
    case 'overhang_heatmap':
      return <AlertDiamondIcon className="h-3.5 w-3.5" />;
    case 'opaque_wire_mesh':
      return <Layers3 className="h-3.5 w-3.5" />;
    case 'xray':
      return <Eye className="h-3.5 w-3.5" />;
    default:
      return <AppWindow className="h-3.5 w-3.5" />;
  }
}

// Interpolating messages live at module level so React Compiler cannot rename their
// placeholders (see AGENTS.md).
function formatViewModeTitle(translate: (descriptor: MessageDescriptor) => string, currentLabel: string): string {
  return translate(msg`Camera view mode: ${currentLabel}`);
}

export function ViewTypeDropdown({
  value,
  onChange,
  fullWidth = false,
  className,
  iconOnly = false,
  title,
}: ViewTypeDropdownProps) {
  const { _ } = useLingui();

  const currentLabel = React.useMemo(() => {
    const option = MESH_SHADER_OPTIONS.find((opt) => opt.value === value);
    return option ? _(option.label) : value;
  }, [_, value]);

  const dropdownOptions = React.useMemo(
    () => MESH_SHADER_OPTIONS.filter((option) => isMeshShaderAvailable(option.value)).map((option) => ({
      value: option.value,
      label: _(option.label),
      icon: getViewTypeIcon(option.value),
    })),
    [_],
  );

  const resolvedTitle = title
    ?? (iconOnly ? formatViewModeTitle(_, currentLabel) : _(msg`View type`));

  // Icon-only triggers carry the camera, since the mode's name does not fit. With
  // room, the name and the chevron read as the dropdown on their own: the chevron
  // sits close to the edge and the trigger's right padding holds the text off it,
  // so it reads as label then chevron rather than label, gap, chevron, larger gap.
  return (
    <div className={`pointer-events-auto ${className ?? ''}`}>
      <SelectDropdown
        value={value}
        onChange={(nextValue) => onChange(nextValue as MeshShaderType)}
        ariaLabel={resolvedTitle}
        title={resolvedTitle}
        options={dropdownOptions}
        className="space-y-0"
        // `!h-9` matches the adjacent topbar buttons (Button's `md` shape), so the
        // trigger's top and bottom edges sit on the same lines as theirs.
        selectClassName={`${iconOnly ? '!h-9 !w-9 !p-0' : '!h-9 !py-1.5 !pl-2 !pr-7 text-xs'} ${fullWidth ? 'w-full' : ''}`}
        chevronClassName="right-1.5"
        hideChevron={iconOnly}
        menuAlign="right"
        menuClassName="!w-64"
        hideSelectedText={iconOnly}
        selectedDisplayAlignment={iconOnly ? 'center' : 'left'}
        selectedDisplay={iconOnly ? <Camera className="h-4 w-4" style={{ color: 'var(--text-strong)' }} /> : undefined}
      />
    </div>
  );
}
