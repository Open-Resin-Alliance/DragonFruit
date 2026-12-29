import React, { useMemo, useState } from 'react';
import {
  Eye,
  EyeOff,
  Box,
  Plus,
  LayoutGrid,
  AlertTriangle,

  Folder,
  FolderOpen,
  ChevronRight,
  ChevronDown,
  Pencil,
  Trash2,
  FolderPlus,
  FolderMinus,
  PanelsTopLeft,
  Info,
  Wrench,
  Scissors,
  CheckCheck,
} from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg, plural } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import type { MessageDescriptor } from '@lingui/core';
import { formatFileSize, formatPolygonCountCompact } from '@/utils/meshStatsFormatting';
import type { LoadedModel } from '@/features/scene/useSceneCollectionManager';
import { Button, Card, CardHeader, IconButton } from '@/components/atoms';
import { StructuredDialogModal } from '@/components/ui/StructuredDialogModal';
import { plateNumberPlaceholder } from '@/features/scene/plates/plateMessages';
import type { ScenePlate } from '@/features/scene/useSceneCollectionManager';
import { PanelCollapseToggle } from '@/components/atoms/PanelCollapseToggle';
import { useFloatingPanelCollapse, useFloatingPanelResize } from '@/components/layout/FloatingPanelStack';
import { Tooltip } from '@/components/ui/Tooltip';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
import type { UnitFormat } from '@/utils/unitFormatting';
import { ContextMenu, type ContextMenuEntry } from '@/components/ui/ContextMenu';
import { plateCanBeRemoved } from '@/features/scene/plates/plateLayout';

type SelectMode = 'single' | 'toggle' | 'add';

type Translate = (descriptor: MessageDescriptor, values?: Record<string, unknown>) => string;

/**
 * What the model row's info button explains: how big the mesh is and how many
 * polygons it has. Built at module scope because React Compiler renames locals
 * ahead of the Lingui macro, which desyncs an interpolated message id and leaves
 * the placeholders raw in production — the same reason page.tsx keeps its
 * formatters out here.
 */
function formatModelInfoTooltip(translate: Translate, fmt: UnitFormat, model: LoadedModel): string {
  const polygons = translate(msg`${plural(model.polygonCount, { one: '# polygon', other: '# polygons' })}`);
  const size = formatFileSize(model.fileSizeBytes, fmt);
  return size ? translate(msg`${size} · ${polygons}`) : polygons;
}

/**
 * "Body 3" for the drawer under a multi-body 3MF. Module scope because React
 * Compiler renames interpolated locals before the Lingui macro reads them.
 */
function bodyNameLabel(translate: Translate, index: number): string {
  return translate(msg`Body ${index + 1}`);
}

/** "4 bodies" for the drawer chevron's tooltip. */
function bodyCountLabel(translate: Translate, count: number): string {
  return translate(msg`${plural(count, { one: '# body', other: '# bodies' })}`);
}

type GroupSelectMode = 'single' | 'add';

interface ModelManagerPanelProps {
  models: LoadedModel[];
  outsidePlateModelIds?: string[];
  /** The scene's plates, listed above the models that stand on them. */
  plates?: readonly ScenePlate[];
  activePlateId?: string;
  onActivatePlate?: (plateId: string) => void;
  onRenamePlate?: (plateId: string, name: string) => void;
  /** Deleting a plate takes its models with it, so the panel asks first. */
  onRemovePlate?: (plateId: string) => void;
  /** Which plate a model stands on, resolved by the scene rather than the hint. */
  resolveModelPlateId?: (model: LoadedModel) => string;
  activeModelId: string | null;
  selectedModelIds: string[];
  /** Body rows already selected, as `${modelId}#${bodyIndex}`. */
  selectedBodyKeys?: string[];
  /** A 3MF body was clicked in a model's drawer. */
  onSelectBody?: (modelId: string, bodyIndex: number, mode: 'single' | 'toggle') => void;
  /** The drawer closed: no body of that model can stay selected while hidden. */
  onCloseBodyDrawer?: (modelId: string) => void;
  onSelect: (id: string, mode?: SelectMode) => void;
  onSelectRange?: (ids: string[], activeId: string, mode?: 'replace' | 'add') => void;
  onSelectGroup?: (groupId: string, mode?: GroupSelectMode) => void;
  onGroupModels?: (modelIds: string[]) => void;
  onUngroupModels?: (modelIds: string[]) => void;
  onUngroupGroup?: (groupId: string) => void;
  /** Splits a multi-body 3MF model into independent models (pre-computed split bodies). */
  onSplitImportGroup?: (modelId: string) => void;
  onRenameGroup?: (groupId: string, nextName: string) => void;
  onRenameModel?: (id: string, nextName: string) => void;
  onModelContextMenu?: (id: string, position: { x: number; y: number }) => void;
  onRepairModel?: (id: string) => void;
  onOpenSupportsInfo?: (id: string) => void;
  /** Opens the mesh picker: the plus in the panel header. */
  onAddModels?: () => void;
  /** Selects every visible model on the plate. */
  onSelectAllModels?: () => void;
  onDelete: (id: string) => void;
  onVisibilityChange: (id: string, visible: boolean) => void;

  dimmed?: boolean;
  /** Kept mounted but not shown, so the window layout keeps its left column. */
  hidden?: boolean;
  bottomClearancePx?: number;
  /**
   * Collapsible only while the tool rail is a bar under the app bar. Pinned under
   * a rail down the left edge the panel is shown and hidden from that rail alone,
   * so a 48px collapsed strip would only be a way to lose the list.
   */
  collapsible?: boolean;
}

type GroupedEntry = {
  id: string;
  name: string;
  models: LoadedModel[];
  isGrouped: boolean;
  isSystemGroup?: boolean;
  /**
   * Set when the group IS a build plate. A plate groups its models the way a
   * folder does, but its name and its life belong to the plate list above, so
   * the folder's own context actions do not apply to it.
   */
  isPlateGroup?: boolean;
  /**
   * A plate's children: the folders of the models standing on it, or one entry
   * per ungrouped model. A folder has no children, only models.
   */
  children?: GroupedEntry[];
};

type PanelContextMenuState = {
  x: number;
  y: number;
  modelId?: string;
  groupId?: string;
  groupName?: string;
  isSystemGroup?: boolean;
  /** Set when the menu was opened on a plate, whose actions differ from a folder's. */
  plateId?: string;
};

const OUTSIDE_PLATE_GROUP_ID = '__system_outside_plate__';

/**
 * The folders inside a set of models: one per import group, and one per model
 * that belongs to none. A plate's children are built with this, so grouping
 * models works the same inside a plate as it does at the top level.
 */
function buildModelGroups(models: readonly LoadedModel[]): GroupedEntry[] {
  const map = new Map<string, GroupedEntry>();

  for (const model of models) {
    const key = model.groupId ?? `single-${model.id}`;
    const existing = map.get(key);
    if (existing) {
      existing.models.push(model);
      continue;
    }
    map.set(key, {
      id: key,
      name: model.groupName ?? model.name,
      models: [model],
      isGrouped: !!model.groupId,
    });
  }

  return [...map.values()]
    .map((group) => ({
      ...group,
      models: [...group.models].sort((a, b) => a.name.localeCompare(b.name)),
    }))
    .sort((a, b) => {
      if (a.isGrouped !== b.isGrouped) return a.isGrouped ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
}

const splitModelNameSuffix = (name: string, fallbackBase: string): { base: string; suffix: string } => {
  const trimmed = name.trim();
  const match = trimmed.match(/^(.*?)(\.[^.\s]+)$/);
  if (!match) {
    return { base: trimmed, suffix: '' };
  }

  const base = match[1].trim();
  return {
    base: base.length > 0 ? base : fallbackBase,
    suffix: match[2],
  };
};

export function ModelManagerPanel({
  models,
  outsidePlateModelIds = [],
  plates,
  activePlateId,
  onActivatePlate,
  onRenamePlate,
  onRemovePlate,
  resolveModelPlateId,
  activeModelId,
  selectedModelIds,
  selectedBodyKeys = [],
  onSelectBody,
  onCloseBodyDrawer,
  onSelect,
  onSelectRange,
  onSelectGroup,
  onGroupModels,
  onUngroupModels,
  onUngroupGroup,
  onSplitImportGroup,
  onRenameGroup,
  onRenameModel,
  onModelContextMenu,
  onRepairModel,
  onOpenSupportsInfo,
  onAddModels,
  onSelectAllModels,
  onDelete,
  onVisibilityChange,
  dimmed = false,
  hidden = false,
  bottomClearancePx = 220,
  collapsible = true,
}: ModelManagerPanelProps) {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();
  const [collapseExpanded, setCollapseExpanded] = useFloatingPanelCollapse(true);
  // Where collapse is not offered the panel is pinned expanded. This has to be a
  // fallback, not a conjunction: `collapsible && collapseExpanded` reads false in
  // the column layout and hides the whole body, which is an empty model list.
  const expanded = collapsible ? collapseExpanded : true;
  const [collapsedGroupIds, setCollapsedGroupIds] = useState<Record<string, boolean>>({});
  /** Models whose 3MF bodies are shown inline, opened from the row's chevron. */
  const [expandedBodyModelIds, setExpandedBodyModelIds] = useState<Record<string, boolean>>({});
  /** The plate being renamed inline, and the text being typed. */
  const [renamingPlateId, setRenamingPlateId] = useState<string | null>(null);
  const [plateNameDraft, setPlateNameDraft] = useState('');
  /** The plate whose deletion is waiting on an answer. */
  const [platePendingDelete, setPlatePendingDelete] = useState<ScenePlate | null>(null);
  const [renamingGroupId, setRenamingGroupId] = useState<string | null>(null);
  const [renamingGroupName, setRenamingGroupName] = useState('');
  const [renamingModelId, setRenamingModelId] = useState<string | null>(null);
  const [renamingModelName, setRenamingModelName] = useState('');
  const [renamingModelSuffix, setRenamingModelSuffix] = useState('');
  const [contextMenu, setContextMenu] = useState<PanelContextMenuState | null>(null);

  const beginPanelResize = useFloatingPanelResize();

  // The panel owns its width: dragging the edge widens it, docked or floating,
  // and it may grow past the dock it sits in.
  const handleResizePointerDown = React.useCallback((e: React.PointerEvent) => {
    if (!beginPanelResize) return;
    e.preventDefault();
    e.stopPropagation();
    beginPanelResize(e.clientX);
  }, [beginPanelResize]);

  const selectedSet = useMemo(() => new Set(selectedModelIds), [selectedModelIds]);
  const selectedBodySet = useMemo(() => new Set(selectedBodyKeys), [selectedBodyKeys]);
  const visibleModels = useMemo(() => models.filter((model) => model.visible), [models]);
  const allVisibleSelected = useMemo(
    () => visibleModels.length > 0 && visibleModels.every((model) => selectedSet.has(model.id)),
    [visibleModels, selectedSet],
  );

  const grouped = useMemo<GroupedEntry[]>(() => {
    const outsidePlateSet = new Set(outsidePlateModelIds);
    const outsideModels = models.filter((model) => outsidePlateSet.has(model.id));
    const inPlateModels = models.filter((model) => !outsidePlateSet.has(model.id));

    // More than one plate makes the plate the grouping: one folder per plate, in
    // the cascade's own order, holding the models that stand on it. A single
    // plate is not worth a folder around everything.
    if (plates && plates.length > 1 && resolveModelPlateId) {
      const plateGroups = new Map<string, GroupedEntry>();
      plates.forEach((plate, index) => {
        plateGroups.set(plate.id, {
          id: plate.id,
          name: plate.name.trim() || plateNumberPlaceholder(index + 1, _),
          models: [],
          isGrouped: true,
          isPlateGroup: true,
        });
      });

      const strays: LoadedModel[] = [];
      for (const model of inPlateModels) {
        const group = plateGroups.get(resolveModelPlateId(model));
        if (group) group.models.push(model);
        else strays.push(model);
      }

      const ordered = [...plateGroups.values()].map((group) => ({
        ...group,
        models: [...group.models].sort((a, b) => a.name.localeCompare(b.name)),
        children: buildModelGroups(group.models),
      }));

      const trailing = strays.length > 0 || outsideModels.length > 0
        ? [{
            id: OUTSIDE_PLATE_GROUP_ID,
            name: _(msg({ message: 'Outside plate', comment: 'Name of the automatic folder collecting models that sit outside the build plate.' })),
            models: [...strays, ...outsideModels].sort((a, b) => a.name.localeCompare(b.name)),
            isGrouped: true,
            isSystemGroup: true,
          } satisfies GroupedEntry]
        : [];

      return [...ordered, ...trailing];
    }

    return buildModelGroups(inPlateModels).reduce<GroupedEntry[]>((acc, group) => {
        acc.push(group);
        return acc;
      }, outsideModels.length > 0
        ? [{
            id: OUTSIDE_PLATE_GROUP_ID,
            name: _(msg({ message: 'Outside plate', comment: 'Name of the automatic folder collecting models that sit outside the build plate.' })),
            models: [...outsideModels].sort((a, b) => a.name.localeCompare(b.name)),
            isGrouped: true,
            isSystemGroup: true,
          }]
        : []);
  }, [_, models, outsidePlateModelIds, plates, resolveModelPlateId]);

  const contextModelId = contextMenu?.modelId;
  const contextGroupId = contextMenu?.groupId;

  const contextModel = useMemo(() => {
    if (!contextModelId) return null;
    return models.find((m) => m.id === contextModelId) ?? null;
  }, [contextModelId, models]);

  const contextGroup = useMemo(() => {
    if (!contextGroupId) return null;
    return grouped.find((g) => g.id === contextGroupId) ?? null;
  }, [contextGroupId, grouped]);

  const selectedGroupedCount = useMemo(() => {
    if (selectedModelIds.length === 0) return 0;
    const selected = models.filter((m) => selectedSet.has(m.id));
    return selected.filter((m) => !!m.groupId).length;
  }, [models, selectedModelIds.length, selectedSet]);

  const closeContextMenu = () => setContextMenu(null);

  // Smart context menu visibility:
  // showGroupSection — show Group/Ungroup Selected only when there are grouped/multi-selected models or a folder is involved
  // showFolderSection — show folder actions only when the right-clicked item has a group context
  const showGroupSection = !!(contextMenu?.groupId || selectedModelIds.length >= 2 || selectedGroupedCount > 0 || !contextMenu?.modelId);
  const showFolderSection = !!contextMenu?.groupId;

  const orderedModelIds = useMemo(
    () => grouped.flatMap((group) => (group.children
      ? group.children.flatMap((child) => child.models.map((model) => model.id))
      : group.models.map((model) => model.id))),
    [grouped],
  );
  const computedBottomClearance = Math.max(140, Math.round(bottomClearancePx));
  const panelMaxHeight = `calc(100vh - var(--topbar-height) - ${computedBottomClearance}px)`;
  const panelClassName = dimmed
    ? 'opacity-60 pointer-events-none transition-opacity duration-150 flex flex-col relative'
    : 'transition-opacity duration-150 flex flex-col relative';
  const panelStyle: React.CSSProperties = {
    ...(dimmed ? { filter: 'grayscale(0.25)' } : {}),
    ...(expanded ? { maxHeight: panelMaxHeight } : {}),
    // Hidden rather than unmounted: the window layout profiles resolve against
    // the set of mounted panels, so unmounting this one would move every panel
    // that is anchored to it.
    ...(hidden ? { display: 'none' } : {}),
  };

  // Flips what the row shows. A plate the user has not touched has no entry yet and is shown
  // folded unless it is the active one, so flipping the bare entry folded it again.
  const toggleGroupCollapsed = (groupId: string, shownCollapsed?: boolean) => {
    const collapsedNow = shownCollapsed ?? !!collapsedGroupIds[groupId];
    setCollapsedGroupIds((prev) => ({
      ...prev,
      [groupId]: !collapsedNow,
    }));
  };

  const beginRenameGroup = (groupId: string, currentName: string) => {
    setRenamingModelId(null);
    setRenamingModelName('');
    setRenamingModelSuffix('');
    setRenamingGroupId(groupId);
    setRenamingGroupName(currentName);
    closeContextMenu();
  };

  const cancelRenameGroup = () => {
    setRenamingGroupId(null);
    setRenamingGroupName('');
  };

  const commitRenameGroup = () => {
    if (!renamingGroupId || !onRenameGroup) {
      cancelRenameGroup();
      return;
    }

    const trimmed = renamingGroupName.trim();
    if (trimmed.length > 0) {
      onRenameGroup(renamingGroupId, trimmed);
    }
    cancelRenameGroup();
  };

  const beginRenameModel = (modelId: string, currentName: string) => {
    const { base, suffix } = splitModelNameSuffix(currentName, _(msg({ message: 'Model', context: 'Default model name', comment: 'Prefilled name when renaming a model whose file name is only an extension, e.g. ".stl".' })));
    setRenamingGroupId(null);
    setRenamingGroupName('');
    setRenamingModelId(modelId);
    setRenamingModelName(base);
    setRenamingModelSuffix(suffix);
    closeContextMenu();
  };

  const cancelRenameModel = () => {
    setRenamingModelId(null);
    setRenamingModelName('');
    setRenamingModelSuffix('');
  };

  const commitRenameModel = () => {
    if (!renamingModelId || !onRenameModel) {
      cancelRenameModel();
      return;
    }

    const trimmedBase = renamingModelName.trim();
    if (trimmedBase.length > 0) {
      onRenameModel(renamingModelId, `${trimmedBase}${renamingModelSuffix}`);
    }
    cancelRenameModel();
  };

  const selectFolder = (group: GroupedEntry, mode: GroupSelectMode) => {
    if (group.models.length === 0) return;

    if (group.isPlateGroup) {
      const modelIds = group.models.map((model) => model.id);
      if (onSelectRange) {
        const activeId = activeModelId && modelIds.includes(activeModelId) ? activeModelId : modelIds[0];
        onSelectRange(modelIds, activeId, mode === 'single' ? 'replace' : 'add');
        return;
      }
      group.models.forEach((model, index) => {
        onSelect(model.id, mode === 'single' ? (index === 0 ? 'single' : 'add') : 'add');
      });
      return;
    }

    if (onSelectGroup && group.isGrouped && !group.isSystemGroup) {
      onSelectGroup(group.id, mode);
      return;
    }

    group.models.forEach((model, index) => {
      if (mode === 'single') {
        onSelect(model.id, index === 0 ? 'single' : 'add');
        return;
      }
      onSelect(model.id, 'add');
    });
  };

  // Rebuilt per render: which sections exist depends on what was right-clicked —
  // a model, a folder, or a multi-selection. Dismissal belongs to ContextMenu.
  const contextMenuEntries: ContextMenuEntry[] = [];
  if (onSelectAllModels && visibleModels.length > 1) {
    contextMenuEntries.push({
      id: 'select-all-models',
      label: <Trans>Select all models</Trans>,
      icon: CheckCheck,
      disabled: allVisibleSelected,
    });
  }
  if (showGroupSection) {
    contextMenuEntries.push(
      {
        id: 'group-selected',
        label: <Trans>Group selected</Trans>,
        icon: FolderPlus,
        disabled: selectedModelIds.length < 2,
      },
      {
        id: 'ungroup-selected',
        label: <Trans>Ungroup selected</Trans>,
        icon: FolderMinus,
        disabled: selectedGroupedCount === 0,
      },
    );
  }
  if (contextMenu?.plateId) {
    contextMenuEntries.push(
      { id: 'rename-plate', label: <Trans>Rename plate</Trans>, icon: Pencil, startsGroup: true },
      {
        id: 'delete-plate',
        label: <Trans>Delete plate</Trans>,
        icon: Trash2,
        // Any plate can go but the last: a scene needs a bed to build on.
        disabled: !plateCanBeRemoved({ plates: plates ?? [], plateId: contextMenu.plateId }),
      },
    );
  }
  if (showFolderSection) {
    contextMenuEntries.push(
      { id: 'select-folder', label: <Trans>Select folder</Trans>, icon: PanelsTopLeft, startsGroup: true },
      { id: 'rename-folder', label: <Trans>Rename folder</Trans>, icon: Pencil, disabled: !!contextMenu?.isSystemGroup },
      { id: 'ungroup-folder', label: <Trans>Ungroup folder</Trans>, icon: FolderMinus, disabled: !!contextMenu?.isSystemGroup },
    );
  }
  if (contextModel && (onRenameModel || onModelContextMenu || onRepairModel)) {
    if (onRenameModel) {
      contextMenuEntries.push({ id: 'rename-model', label: <Trans>Rename model</Trans>, icon: Pencil, startsGroup: true });
    }
    if (onRepairModel) {
      contextMenuEntries.push({ id: 'repair-model', label: <Trans>Repair mesh…</Trans>, icon: Wrench });
    }
    if (contextModel.splitBodies && onSplitImportGroup) {
      contextMenuEntries.push({
        id: 'split-bodies',
        label: <Trans comment="Context menu action: split a multi-body 3MF import into independent models.">Split to bodies</Trans>,
        icon: Scissors,
        startsGroup: true,
      });
    }
    if (onModelContextMenu) {
      contextMenuEntries.push({ id: 'model-actions', label: <Trans>Model actions…</Trans>, icon: Box });
    }
  }

  const handleContextMenuSelect = (id: string) => {
    switch (id) {
      case 'select-all-models':
        if (onSelectAllModels && !allVisibleSelected) onSelectAllModels();
        break;
      case 'group-selected':
        if (onGroupModels && selectedModelIds.length >= 2) onGroupModels(selectedModelIds);
        break;
      case 'ungroup-selected':
        if (onUngroupModels && selectedGroupedCount > 0) onUngroupModels(selectedModelIds);
        break;
      case 'select-folder': {
        const target = contextGroup ?? grouped.find((g) => g.id === contextMenu?.groupId);
        if (target) selectFolder(target, 'single');
        break;
      }
      case 'rename-folder':
        if (contextMenu?.groupId && onRenameGroup && !contextMenu.isSystemGroup) {
          beginRenameGroup(contextMenu.groupId, contextMenu.groupName ?? contextGroup?.name ?? 'Group');
        }
        break;
      case 'ungroup-folder':
        if (contextMenu?.groupId && onUngroupGroup && !contextMenu.isSystemGroup) onUngroupGroup(contextMenu.groupId);
        break;
      case 'rename-plate': {
        const plateId = contextMenu?.plateId;
        if (plateId && onRenamePlate) {
          setPlateNameDraft(plates?.find((plate) => plate.id === plateId)?.name ?? '');
          setRenamingPlateId(plateId);
        }
        break;
      }
      case 'delete-plate': {
        const plateId = contextMenu?.plateId;
        if (plateId && onRemovePlate) {
          // An empty bed has nothing to lose, so it goes straight away. The
          // confirmation is for the models a delete takes with it.
          const holdsModels = resolveModelPlateId
            ? models.some((model) => resolveModelPlateId(model) === plateId)
            : true;
          if (!holdsModels) {
            onRemovePlate(plateId);
            break;
          }

          const index = plates?.findIndex((plate) => plate.id === plateId) ?? 0;
          const named = plates?.[index]?.name.trim() ?? '';
          // The wording is settled here, where the plate is known, rather than in
          // the modal, where the list may already have moved on.
          setPlatePendingDelete({
            id: plateId,
            name: named || plateNumberPlaceholder(index + 1, _),
          });
        }
        break;
      }
      case 'rename-model':
        if (contextModel) beginRenameModel(contextModel.id, contextModel.name ?? 'Model');
        break;
      case 'repair-model':
        if (contextModel && onRepairModel) onRepairModel(contextModel.id);
        break;
      case 'split-bodies':
        if (contextModel && onSplitImportGroup) onSplitImportGroup(contextModel.id);
        break;
      case 'model-actions':
        if (contextModel && onModelContextMenu && contextMenu) onModelContextMenu(contextModel.id, { x: contextMenu.x, y: contextMenu.y });
        break;
      default:
        break;
    }
    closeContextMenu();
  };

  /** One model's row. A folder's models and a plate's ungrouped ones share it. */
  const renderModelRow = (model: LoadedModel) => {
    const isSelected = selectedSet.has(model.id);
    // A 3MF imported with several bodies keeps them in one model until "Split to
    // Bodies"; the drawer lists them without doing that.
    const splitBodies = model.splitBodies && model.splitBodies.length > 1 ? model.splitBodies : null;
    const bodiesExpanded = !!expandedBodyModelIds[model.id];
    return (
      <div key={model.id} className="space-y-1">
                  <div
                      className="px-2 py-1 rounded border transition-colors flex items-center gap-2 cursor-pointer"
                      style={isSelected
                        ? {
                            background: 'color-mix(in srgb, var(--accent), var(--surface-1) 92%)',
                            borderColor: 'color-mix(in srgb, var(--accent), var(--border-subtle) 40%)',
                          }
                        : {
                            background: 'var(--surface-1)',
                            borderColor: 'var(--border-subtle)',
                          }}
                    onClick={(e) => {
                      if (e.shiftKey) {
                        const anchorId = activeModelId ?? selectedModelIds[selectedModelIds.length - 1] ?? model.id;
                        const anchorIndex = orderedModelIds.indexOf(anchorId);
                        const clickedIndex = orderedModelIds.indexOf(model.id);

                        if (anchorIndex >= 0 && clickedIndex >= 0) {
                          const start = Math.min(anchorIndex, clickedIndex);
                          const end = Math.max(anchorIndex, clickedIndex);
                          const rangeIds = orderedModelIds.slice(start, end + 1);
                          const additive = e.ctrlKey || e.metaKey;

                          if (onSelectRange) {
                            onSelectRange(rangeIds, model.id, additive ? 'add' : 'replace');
                          } else {
                            if (additive) {
                              rangeIds.forEach((id) => onSelect(id, 'add'));
                            } else {
                              onSelect(model.id, 'single');
                              rangeIds.filter((id) => id !== model.id).forEach((id) => onSelect(id, 'add'));
                            }
                          }
                          return;
                        }
                      }

                      const isToggle = e.ctrlKey || e.metaKey;
                      onSelect(model.id, isToggle ? 'toggle' : 'single');
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setContextMenu({
                        x: e.clientX,
                        y: e.clientY,
                        modelId: model.id,
                        groupId: model.groupId,
                        groupName: model.groupName,
                      });
                    }}
                  >
                    {splitBodies && (
                      <IconButton
                        variant="ghost"
                        size="sm"
                        className="!-ml-1 shrink-0"
                        onClick={(e) => {
                          e.stopPropagation();
                          const nextExpanded = !bodiesExpanded;
                          setExpandedBodyModelIds((prev) => ({ ...prev, [model.id]: nextExpanded }));
                          // Closing the drawer hides the rows, so a body selected in
                          // them would stay selected with nothing to show it.
                          if (!nextExpanded) onCloseBodyDrawer?.(model.id);
                        }}
                        title={bodyCountLabel(_, splitBodies.length)}
                        aria-label={bodyCountLabel(_, splitBodies.length)}
                        aria-expanded={bodiesExpanded}
                      >
                        {bodiesExpanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                      </IconButton>
                    )}

                    <div className="flex-1 min-w-0">
                      {renamingModelId === model.id ? (
                        <div className="flex w-full min-w-0 items-center gap-1">
                          <input
                            value={renamingModelName}
                            onChange={(e) => setRenamingModelName(e.target.value)}
                            onClick={(e) => e.stopPropagation()}
                            onPointerDown={(e) => e.stopPropagation()}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                commitRenameModel();
                              }
                              if (e.key === 'Escape') {
                                e.preventDefault();
                                cancelRenameModel();
                              }
                            }}
                            onBlur={commitRenameModel}
                            autoFocus
                            className="min-w-0 flex-1 rounded border px-1.5 py-0.5 text-xs font-medium"
                            style={{
                              borderColor: 'var(--border-subtle)',
                              background: 'var(--surface-0)',
                              color: 'var(--text-strong)',
                            }}
                            aria-label={_(msg`Rename model base name`)}
                          />
                          {renamingModelSuffix && (
                            <span className="shrink-0 text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
                              {renamingModelSuffix}
                            </span>
                          )}
                        </div>
                      ) : (
                        <Tooltip content={model.name} fullWidth>
                          <div className="min-w-0 text-sm font-medium truncate" style={{ color: 'var(--text-strong)' }}>
                            {model.name}
                          </div>
                        </Tooltip>
                      )}
                    </div>

                    <div className="flex items-center gap-0.5">
                      {onOpenSupportsInfo && (
                        <Tooltip content={formatModelInfoTooltip(_, fmt, model)}>
                          <IconButton
                            variant="ghost"
                            size="sm"
                            onClick={(e) => {
                              e.stopPropagation();
                              onOpenSupportsInfo(model.id);
                            }}
                            aria-label={_(msg({ message: 'Model details', comment: 'Accessible name of the info button on a model row. The tooltip beside it lists the mesh size and polygon count.' }))}
                          >
                            <Info className="w-3.5 h-3.5" />
                          </IconButton>
                        </Tooltip>
                      )}
                      <IconButton
                        variant="ghost"
                        size="sm"
                        onClick={(e) => {
                          e.stopPropagation();
                          onVisibilityChange(model.id, !model.visible);
                        }}
                        title={model.visible ? _(msg`Hide`) : _(msg`Show`)}
                      >
                        {model.visible ? <Eye className="w-4 h-4" /> : <EyeOff className="w-4 h-4" />}
                      </IconButton>
                      <IconButton
                        variant="ghost"
                        size="sm"
                        onClick={(e) => {
                          e.stopPropagation();
                          onDelete(model.id);
                        }}
                        title={_(msg({ message: 'Delete model', comment: 'Tooltip on the trash button on a model row in the Models panel. Deleting is undoable, so it asks nothing first.' }))}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </IconButton>

                    </div>
                  </div>

                  {splitBodies && bodiesExpanded && (
                    // Indented like a folder's models rather than ruled: the bodies
                    // are what this model is made of, not a separate column.
                    <div className="ml-1.5 space-y-1 pl-1">
                      {splitBodies.map((body, index) => {
                        const bodyKey = `${model.id}#${index}`;
                        const bodySelected = selectedBodySet.has(bodyKey);
                        const bodyColor = model.bodyColors?.[index];
                        return (
                          <div
                            key={bodyKey}
                            className="flex items-center justify-between gap-2 rounded border px-2 py-1 text-sm cursor-pointer transition-colors"
                            style={bodySelected
                              ? {
                                borderColor: 'color-mix(in srgb, var(--accent), var(--border-subtle) 40%)',
                                background: 'color-mix(in srgb, var(--accent), var(--surface-1) 92%)',
                              }
                              : { borderColor: 'var(--border-subtle)', background: 'var(--surface-2)' }}
                            onClick={(e) => {
                              e.stopPropagation();
                              onSelectBody?.(model.id, index, (e.ctrlKey || e.metaKey) ? 'toggle' : 'single');
                            }}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              // The same menu a model row opens, targeting this body:
                              // selecting it first is what makes Material a body assignment.
                              onSelectBody?.(model.id, index, 'single');
                              onModelContextMenu?.(model.id, { x: e.clientX, y: e.clientY });
                            }}
                          >
                            <span className="flex min-w-0 items-center gap-1.5">
                              {bodyColor && (
                                <span
                                  className="h-3.5 w-3.5 shrink-0 rounded-[4px]"
                                  style={{
                                    background: bodyColor,
                                    boxShadow: 'inset 0 0 0 1px rgba(0, 0, 0, 0.28)',
                                  }}
                                  aria-hidden="true"
                                />
                              )}
                              <span className="truncate font-medium" style={{ color: bodySelected ? 'var(--text-strong)' : 'var(--text-muted)' }}>
                                {bodyNameLabel(_, index)}
                              </span>
                            </span>
                            <span className="shrink-0 text-[11px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                              {formatPolygonCountCompact(
                                body.geometry.index
                                  ? body.geometry.index.count / 3
                                  : (body.geometry.getAttribute('position')?.count ?? 0) / 3,
                                fmt,
                              )}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}
      </div>
    );
  };

  return (
    <Card
      className={panelClassName}
      style={panelStyle}
    >
      <CardHeader
        // Only the column layout is missing the collapse chevron, so there the title
        // alone sets the header height and the 32px plus sat nearly flush with the
        // top edge. `py-4` gives it the room the chevron gives the bar's header.
        className={collapsible ? undefined : 'py-4'}
        left={(
          <>
            {collapsible && (
              <PanelCollapseToggle expanded={expanded} onToggle={() => setCollapseExpanded((prev) => !prev)} />
            )}
            <h3 className="text-sm font-semibold" style={{ color: 'var(--text-strong)' }}>
              <Trans comment="Title of the panel listing every model loaded into the scene.">Models</Trans>
            </h3>
          </>
        )}
        right={onAddModels || (onSelectAllModels && visibleModels.length > 1) ? (
          <div className="flex items-center gap-0.5">
            {onSelectAllModels && visibleModels.length > 1 && (
              <IconButton
                onClick={onSelectAllModels}
                size="sm"
                active={allVisibleSelected}
                aria-pressed={allVisibleSelected}
                disabled={visibleModels.length === 0}
                className={allVisibleSelected ? undefined : '!text-[var(--text-muted)] hover:!text-[var(--text-strong)] hover:!bg-[var(--surface-2)]'}
                title={allVisibleSelected
                  ? _(msg`All visible models are selected`)
                  : _(msg`Select all visible models`)}
                aria-label={_(msg`Select all visible models`)}
              >
                <CheckCheck className="h-3.5 w-3.5" />
              </IconButton>
            )}
            {onAddModels && (
              // The count that used to sit here repeated what the list below already
              // says, line by line. The slot earns its keep as the way to add more.
              <IconButton
                onClick={onAddModels}
                size="sm"
                className="!text-[var(--text-muted)] hover:!text-[var(--text-strong)] hover:!bg-[var(--surface-2)]"
                title={_(msg({ message: 'Add models to the plate', comment: 'Tooltip on the plus in the Models panel header, which opens the mesh picker.' }))}
              >
                <Plus className="h-3.5 w-3.5" />
              </IconButton>
            )}
          </div>
        ) : undefined}
      />

      {platePendingDelete && (
        <StructuredDialogModal
          open
          ariaLabel={_(msg`Delete plate`)}
          title={_(msg`Delete this plate?`)}
          subtitle={platePendingDelete.name}
          icon={<Trash2 className="h-4 w-4" />}
          iconTone="danger"
          zIndexClassName="z-[130]"
          closeAriaLabel={_(msg`Close modal`)}
          onClose={() => setPlatePendingDelete(null)}
          onBackdropClick={() => setPlatePendingDelete(null)}
          actions={(
            <>
              <Button variant="secondary" onClick={() => setPlatePendingDelete(null)}>
                <Trans>Cancel</Trans>
              </Button>
              <Button
                variant="tinted-danger"
                onClick={() => {
                  onRemovePlate?.(platePendingDelete.id);
                  setPlatePendingDelete(null);
                }}
              >
                <Trans>Delete plate</Trans>
              </Button>
            </>
          )}
        >
          <p className="text-sm leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            <Trans comment="The count is how many models stand on the plate being deleted.">
              The models on this plate are deleted with it. Undo brings them back.
            </Trans>
          </p>
        </StructuredDialogModal>
      )}

      {expanded && (
        <div className="px-2.5 pt-1 pb-2.5 space-y-2 flex flex-col flex-1 min-h-0">
          <div className="space-y-1 overflow-y-auto custom-scrollbar pr-0.5 flex-1 min-h-0">
            {models.length === 0 ? (
              <div className="text-xs text-center py-2 italic" style={{ color: 'var(--text-muted)' }}>
                <Trans>No models loaded</Trans>
              </div>
            ) : (
              grouped.map((group) => {
                // Plates start with the one you are working on open and the rest
                // closed; an explicit toggle still wins.
                const isCollapsed = group.isGrouped
                  ? (collapsedGroupIds[group.id] ?? (!!group.isPlateGroup && group.id !== activePlateId))
                  : false;
                const selectedCount = group.models.filter((model) => selectedSet.has(model.id)).length;
                const isGroupFullySelected = selectedCount > 0 && selectedCount === group.models.length;
                const isGroupPartiallySelected = selectedCount > 0 && !isGroupFullySelected;
                const showHeader = group.isGrouped;
                /** The plate being worked on reads as the selected folder. */
                const isActivePlateGroup = !!group.isPlateGroup && group.id === activePlateId;
                const showChildren = !showHeader || !isCollapsed;

                return (
                  <div
                    key={group.id}
                    // A plate group is its own row and needs no card around it; a folder
                    // of models keeps the wrapper that groups it visually.
                    className={showHeader && !group.isPlateGroup ? 'space-y-1 rounded-md border p-1' : 'space-y-1'}
                    style={showHeader && !group.isPlateGroup
                      ? {
                          borderColor: 'color-mix(in srgb, var(--border-subtle), var(--accent) 14%)',
                          background: 'color-mix(in srgb, var(--surface-1), var(--accent) 3%)',
                        }
                      : undefined}
                  >
                    {showHeader && (
                      <div
                        className="px-1.5 py-1 rounded border flex items-center gap-1.5 cursor-pointer transition-colors"
                        style={isGroupFullySelected || isActivePlateGroup
                          ? {
                              background: 'color-mix(in srgb, var(--accent), var(--surface-2) 90%)',
                              borderColor: 'color-mix(in srgb, var(--accent), var(--border-subtle) 45%)',
                            }
                          : isGroupPartiallySelected
                            ? {
                                background: 'color-mix(in srgb, var(--accent), var(--surface-2) 94%)',
                                borderColor: 'color-mix(in srgb, var(--accent), var(--border-subtle) 30%)',
                              }
                            : { borderColor: 'var(--border-subtle)', background: 'var(--surface-2)' }}
                        onClick={(e) => {
                          // A plate group is the plate: clicking its header works on it,
                          // and then selects the models standing on it like any folder.
                          if (group.isPlateGroup && onActivatePlate) onActivatePlate(group.id);
                          const mode: GroupSelectMode = (e.ctrlKey || e.metaKey || e.shiftKey) ? 'add' : 'single';
                          selectFolder(group, mode);
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          if (group.isPlateGroup) {
                            setContextMenu({ x: e.clientX, y: e.clientY, plateId: group.id });
                            return;
                          }
                          setContextMenu({
                            x: e.clientX,
                            y: e.clientY,
                            groupId: group.id,
                            groupName: group.name,
                            isSystemGroup: group.isSystemGroup,
                          });
                        }}
                      >
                        <button
                          type="button"
                          className="inline-flex items-center justify-center rounded p-0.5 hover:bg-black/20"
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleGroupCollapsed(group.id, isCollapsed);
                          }}
                          title={isCollapsed ? _(msg`Expand folder`) : _(msg`Collapse folder`)}
                        >
                          {isCollapsed
                            ? <ChevronRight className="w-3 h-3" style={{ color: 'var(--text-muted)' }} />
                            : <ChevronDown className="w-3 h-3" style={{ color: 'var(--text-muted)' }} />}
                        </button>

                        {group.isSystemGroup ? (
                          <AlertTriangle className="w-3.5 h-3.5" style={{ color: '#ff7c88' }} />
                        ) : group.isPlateGroup
                          // A plate is not a folder of models, it is a bed they stand
                          // on, so it wears a plate rather than a folder.
                          ? <LayoutGrid className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
                          : isCollapsed
                            ? <Folder className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
                            : <FolderOpen className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />}

                        {renamingPlateId === group.id ? (
                          <input
                            autoFocus
                            value={plateNameDraft}
                            onChange={(event) => setPlateNameDraft(event.target.value)}
                            onClick={(event) => event.stopPropagation()}
                            onBlur={() => {
                              onRenamePlate?.(group.id, plateNameDraft.trim());
                              setRenamingPlateId(null);
                            }}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter') {
                                event.preventDefault();
                                onRenamePlate?.(group.id, plateNameDraft.trim());
                                setRenamingPlateId(null);
                              }
                              if (event.key === 'Escape') {
                                event.preventDefault();
                                setRenamingPlateId(null);
                              }
                            }}
                            className="flex-1 min-w-0 rounded border px-1.5 py-0.5 text-[11px]"
                            style={{
                              borderColor: 'var(--border-subtle)',
                              background: 'var(--surface-0)',
                              color: 'var(--text-strong)',
                            }}
                            aria-label={_(msg`Plate name`)}
                          />
                        ) : renamingGroupId === group.id ? (
                          <input
                            value={renamingGroupName}
                            onChange={(e) => setRenamingGroupName(e.target.value)}
                            onClick={(e) => e.stopPropagation()}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                commitRenameGroup();
                              }
                              if (e.key === 'Escape') {
                                e.preventDefault();
                                cancelRenameGroup();
                              }
                            }}
                            onBlur={commitRenameGroup}
                            autoFocus
                            className="flex-1 min-w-0 rounded border px-1.5 py-0.5 text-[11px]"
                            style={{
                              borderColor: 'var(--border-subtle)',
                              background: 'var(--surface-0)',
                              color: 'var(--text-strong)',
                            }}
                            aria-label={_(msg`Rename folder`)}
                          />
                        ) : (
                          <span className="text-[10px] font-semibold uppercase tracking-wide truncate" style={{ color: 'var(--text-muted)' }}>
                            {group.name}
                          </span>
                        )}

                        <span className="ml-auto text-[10px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                          {group.models.length}
                        </span>
                      </div>
                    )}

                    {showChildren && (
                      <div
                        className={showHeader ? 'ml-1.5 space-y-1 pl-1' : 'space-y-1'}
                      >
                        {group.children
                          ? group.children.map((child) => (
                            <div key={child.id} className="space-y-1">
                              {child.isGrouped && (
                                <div
                                  className="px-1.5 py-1 rounded border flex items-center gap-1.5 cursor-pointer transition-colors"
                                  style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-2)' }}
                                  onClick={(e) => {
                                    const mode: GroupSelectMode = (e.ctrlKey || e.metaKey || e.shiftKey) ? 'add' : 'single';
                                    selectFolder(child, mode);
                                  }}
                                >
                                  <button
                                    type="button"
                                    className="inline-flex items-center justify-center rounded p-0.5 hover:bg-black/20"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      toggleGroupCollapsed(child.id);
                                    }}
                                    title={collapsedGroupIds[child.id] ? _(msg`Expand folder`) : _(msg`Collapse folder`)}
                                  >
                                    {collapsedGroupIds[child.id]
                                      ? <ChevronRight className="w-3 h-3" style={{ color: 'var(--text-muted)' }} />
                                      : <ChevronDown className="w-3 h-3" style={{ color: 'var(--text-muted)' }} />}
                                  </button>
                                  {collapsedGroupIds[child.id]
                                    ? <Folder className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
                                    : <FolderOpen className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />}
                                  <span className="text-[10px] font-semibold uppercase tracking-wide truncate" style={{ color: 'var(--text-muted)' }}>
                                    {child.name}
                                  </span>
                                  <span className="ml-auto text-[10px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                                    {child.models.length}
                                  </span>
                                </div>
                              )}
                              {(!child.isGrouped || !collapsedGroupIds[child.id]) && (
                                <div className={child.isGrouped ? 'ml-1.5 space-y-1 pl-1' : 'space-y-1'}>
                                  {child.models.map((model) => renderModelRow(model))}
                                </div>
                              )}
                            </div>
                          ))
                          : group.models.map((model) => renderModelRow(model))}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      <ContextMenu
        position={contextMenu}
        entries={contextMenuEntries}
        onSelect={handleContextMenuSelect}
        onClose={closeContextMenu}
        title={<Trans comment="Section heading of the models context menu. Rendered uppercase.">Models</Trans>}
        ariaLabel={_(msg`Models context menu`)}
      />

      {/* Width handle on the panel's own edge. Hidden until hovered so it does
          not read as a permanent pink line beside the list. */}
      {beginPanelResize && (
        <div
          className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize opacity-0 hover:opacity-100 transition-opacity"
          onPointerDown={handleResizePointerDown}
        >
          <div
            className="absolute right-0 top-0 bottom-0 w-[3px] rounded-full"
            style={{ background: 'color-mix(in srgb, var(--accent), transparent 60%)' }}
          />
        </div>
      )}
    </Card>
  );
}
