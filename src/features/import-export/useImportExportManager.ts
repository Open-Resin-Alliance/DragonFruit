import React from 'react';
import * as THREE from 'three';
import { detectIsIOS } from '@/hooks/usePlatform';
import { suppressSceneAutosave } from '@/hooks/useSceneAutosave';
import { extractFilesFromZip, getFileExtensionLower } from '@/utils/zipImport';
import { readNativeFileSize } from '@/utils/pluginNetworkBridge';
import {
  pickOpenFilesWithNativeDialog,
  readPrintArtifactBytesFromPath,
} from '@/features/slicing/tauri/nativeSlicerBridge';
import type { useSceneCollectionManager } from '@/features/scene/useSceneCollectionManager';
import { SCENE_FILE_EXTENSIONS, sceneFileInputAccept } from '@/features/plugins/pluginFileTypeExtensions';
import {
  getPluginImportWarningForFileName,
  getFileExtension,
  getFileNameFromPath,
  isSupportedPrepareDropName,
  getDroppedFileMimeType,
  isSceneFileName,
  normalizeActiveVoxlScenePath,
  extractTauriDroppedPaths,
  isLikelyFileDragPayload,
  getPrepareDropSupportStateFromDataTransfer,
  buildDroppedFilesSignature,
  getNativeSceneDialogExtensions,
  getWebSceneAcceptString,
  type LaunchSceneFileEntry,
  type SceneFileHandoffPayload,
} from '@/features/import-export/fileHandling';
import { attempt, attemptAsync, withCleanupAsync } from '@/utils/compilerControlFlow';

type SceneManager = ReturnType<typeof useSceneCollectionManager>;

const COLD_START_SCENE_HANDOFF_DELAY_MS = 1150;

/** Late / cross-domain dependencies read at event/effect time via deps.current.*.
 *  Home populates this ref AFTER the slicing manager and the select-all model
 *  state exist, breaking the TDZ/dependency cycle (mirrors the hollowing manager). */
export type ImportExportManagerDeps = {
  /** Stable environment probe (read at event/effect time, not reactive). */
  isDesktopRuntime: () => boolean;
  /** Slicing manager layer-index access used by the export-thumbnail capture runner. */
  slicing: {
    layerIndex: number;
    setLayerIndex: React.Dispatch<React.SetStateAction<number>>;
  };
  /** Select-all visual state, owned by Home and shared with unrelated code. */
  isSelectAllModelsActive: boolean;
  setIsSelectAllModelsActive: React.Dispatch<React.SetStateAction<boolean>>;
};

export type UseImportExportManagerOptions = {
  scene: SceneManager;
  /** Shared callbacks defined before this hook's call site (direct deps). */
  importSceneFile: SceneManager['importSceneFile'];
  importSceneFiles: SceneManager['importSceneFiles'];
  recentOpenedFiles: SceneManager['recentOpenedFiles'];
  reopenRecentOpenedFile: SceneManager['reopenRecentOpenedFile'];
  maybeConfirmPluginImportWarning: (filesInput: FileList | File[]) => Promise<boolean>;
  markSceneSaveBaseline: () => void;
  setActiveSceneFilePath: React.Dispatch<React.SetStateAction<string | null>>;
  setLoadedSceneSaveSource: React.Dispatch<React.SetStateAction<{ name: string; path: string | null } | null>>;
  /** Seeds the scene's save-format on load: a loaded 2.2 file autosaves as 2.2
   *  (never downgraded); anything else preserves its inline format. Non-voxl and
   *  fresh scenes are the newest (chunked) format. */
  setSceneFormatChunked: React.Dispatch<React.SetStateAction<boolean>>;
  sceneImportAutosaveSuppressMs: number;
  /** Late / cross-domain deps (see ImportExportManagerDeps). */
  deps: React.MutableRefObject<ImportExportManagerDeps>;
};

// The lazily loaded modules this hook needs. A dynamic `import()` inside the hook would
// take it out of the React Compiler (#941); called through these it stays in.
const importTauriCore = () => import('@tauri-apps/api/core');
const importTauriEvent = () => import('@tauri-apps/api/event');

export function useImportExportManager({
  scene,
  importSceneFile,
  importSceneFiles,
  recentOpenedFiles,
  reopenRecentOpenedFile,
  maybeConfirmPluginImportWarning,
  markSceneSaveBaseline,
  setActiveSceneFilePath,
  setLoadedSceneSaveSource,
  setSceneFormatChunked,
  sceneImportAutosaveSuppressMs,
  // Renamed so the compiler sees a ref: its `.current` is read when a callback
  // runs, never during render.
  deps: depsRef,
}: UseImportExportManagerOptions) {
  // Members, not the manager objects: those are new objects on every render, so a
  // dependency list can only name what a callback actually reads.
  const {
    activeModelId,
    lastLoadedVoxlFormatChunkedRef,
    loadFiles,
    mode,
    models,
    onFileChange,
    selectedModelIds,
    setActiveModelId,
    setSelectedModelIds,
  } = scene;

  /** The canvas's shot of the scene; the optional bounds frame a bed other than the active one. */
  const exportThumbnailCaptureRef = React.useRef<((volumeBoundsOverride?: THREE.Box3 | null) => Promise<Uint8Array | null>) | null>(null);

  /** The canvas's shot of the scene. The optional bounds frame a bed other than the active one. */
  const exportThumbnailCaptureRunnerRef = React.useRef<((volumeBoundsOverride?: THREE.Box3 | null) => Promise<Uint8Array | null>) | null>(null);

  const [isPrepareDragActive, setIsPrepareDragActive] = React.useState(false);

  const [isPrepareDragUnsupported, setIsPrepareDragUnsupported] = React.useState(false);

  const [zipPickerState, setZipPickerState] = React.useState<{
    zipName: string;
    files: File[];
    category: 'mesh' | 'scene' | 'mixed';
    defaultSelectionCategory: 'mesh' | 'scene';
  } | null>(null);

  const zipPickerResolveRef = React.useRef<((files: File[]) => void) | null>(null);

  const dragDepthRef = React.useRef(0);

  const launchSceneFilesHandledRef = React.useRef(false);

  const startupSceneHandoffReadyRef = React.useRef(false);

  const queuedLaunchSceneEntriesRef = React.useRef<LaunchSceneFileEntry[]>([]);

  const coldStartSceneHandoffTimerRef = React.useRef<number | null>(null);

  const launchSceneImportInFlightRef = React.useRef(false);

  // Stable ref so the launch effect can always call the latest version of
  // this callback without listing it as a dep (which causes effect re-runs
  // and cancelled-flag races during scene initialization).
  const importSceneFromLaunchEntriesRef = React.useRef<((entries: LaunchSceneFileEntry[]) => Promise<boolean>) | null>(null);

  const [pendingStartupSceneHandoff, setPendingStartupSceneHandoff] = React.useState(false);

  const lastPrepareDropRef = React.useRef<{ signature: string; atMs: number }>({
    signature: '',
    atMs: 0,
  });

    const handleRegisterExportThumbnailCapture = React.useCallback((capture: ((volumeBoundsOverride?: THREE.Box3 | null) => Promise<Uint8Array | null>) | null) => {
      exportThumbnailCaptureRef.current = capture;
    }, []);

    const captureExportThumbnailPng = React.useCallback(async (volumeBoundsOverride?: THREE.Box3 | null) => {
      const runCapture = exportThumbnailCaptureRunnerRef.current;
      if (!runCapture) return null;
      return runCapture(volumeBoundsOverride);
    }, []);

  const importSceneFilesWithPluginWarning = React.useCallback(async (
    filesInput: FileList | File[],
    options?: { resultingScenePath?: string | null; sourcePaths?: Array<string | null | undefined>; pluginWarningConfirmed?: boolean },
  ): Promise<boolean> => {
    const sceneFiles = Array.from(filesInput);
    if (sceneFiles.length === 0) return false;

    const proceed = options?.pluginWarningConfirmed || await maybeConfirmPluginImportWarning(sceneFiles);
    if (!proceed) return false;

    // Fresh imports can emit a burst of history/model-count changes while meshes are
    // still decoding and settling. Keep autosave asleep across the import and the
    // immediate post-import stabilization window to avoid adding save/export work to
    // the hot path.
    suppressSceneAutosave(sceneImportAutosaveSuppressMs);

    const imported = sceneFiles.length === 1
      ? await importSceneFile(sceneFiles[0], {
          sourcePath: options?.sourcePaths?.[0] ?? options?.resultingScenePath ?? null,
        })
      : await importSceneFiles(sceneFiles, {
          sourcePaths: options?.sourcePaths,
        });

    if (imported) {
      const importedSingleFile = sceneFiles.length === 1 ? sceneFiles[0] : null;
      const importedSingleIsVoxl = Boolean(importedSingleFile && getFileExtension(importedSingleFile.name) === '.voxl');
      const normalizedScenePath = normalizeActiveVoxlScenePath(options?.resultingScenePath);
      setActiveSceneFilePath(normalizedScenePath);
      if (importedSingleFile && importedSingleIsVoxl) {
        setLoadedSceneSaveSource({
          name: importedSingleFile.name,
          path: normalizedScenePath,
        });
        // Preserve the loaded .voxl's format on autosave; a 2.2 file stays 2.2.
        setSceneFormatChunked(lastLoadedVoxlFormatChunkedRef.current);
        markSceneSaveBaseline();
      } else {
        setLoadedSceneSaveSource(null);
        // Non-voxl scene import → newest format.
        setSceneFormatChunked(true);
      }

      suppressSceneAutosave(sceneImportAutosaveSuppressMs);
    }

    return imported;
  }, [importSceneFile, importSceneFiles, markSceneSaveBaseline, maybeConfirmPluginImportWarning, sceneImportAutosaveSuppressMs, lastLoadedVoxlFormatChunkedRef, setActiveSceneFilePath, setLoadedSceneSaveSource, setSceneFormatChunked]);

  // ── ZIP import helpers ───────────────────────────────────────────────────

  const [nativePickerPreparationState, setNativePickerPreparationState] = React.useState<{
    active: boolean;
    label: string;
    detail: string;
    progress: number | null;
  }>({
    active: false,
    label: '',
    detail: '',
    progress: null,
  });

  const resolveZipFiles = React.useCallback(async (
    zip: File,
    requestedCategory: 'mesh' | 'scene',
  ): Promise<{ meshFiles: File[]; sceneFiles: File[] }> => {
    const meshExts = new Set(['.stl', '.obj', '.3mf', '.step', '.stp']);
    const sceneExts = new Set(SCENE_FILE_EXTENSIONS.map((ext) => `.${ext}`));
    const oppositeCategory = requestedCategory === 'mesh' ? 'scene' : 'mesh';

    const readingLabel = 'Loading Archive…';
    setNativePickerPreparationState({
      active: true,
      label: readingLabel,
      detail: `Reading ${zip.name}…`,
      progress: null,
    });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });

    let extracted: File[];
    try {
      extracted = await extractFilesFromZip(zip);
    } catch (err) {
      console.error('[ZIP] Failed to read ZIP archive:', err);
      setNativePickerPreparationState({ active: false, label: '', detail: '', progress: null });
      return { meshFiles: [], sceneFiles: [] };
    }

    const meshCandidates = extracted.filter((f) => meshExts.has(getFileExtensionLower(f.name)));
    const sceneCandidates = extracted.filter((f) => sceneExts.has(getFileExtensionLower(f.name)));

    // Clear spinner before potentially showing the picker modal (or returning nothing)
    setNativePickerPreparationState({ active: false, label: '', detail: '', progress: null });

    const hasMeshCandidates = meshCandidates.length > 0;
    const hasSceneCandidates = sceneCandidates.length > 0;

    let targetCategory: 'mesh' | 'scene' | 'mixed';
    let targetCandidates: File[];

    if (hasMeshCandidates && hasSceneCandidates) {
      // Fully mixed ZIP: allow user to choose any combination of mesh/scene files.
      targetCategory = 'mixed';
      targetCandidates = [...meshCandidates, ...sceneCandidates];
    } else {
      const primaryCandidates = requestedCategory === 'mesh' ? meshCandidates : sceneCandidates;
      const oppositeCandidates = requestedCategory === 'mesh' ? sceneCandidates : meshCandidates;
      targetCategory = primaryCandidates.length === 0 && oppositeCandidates.length > 0
        ? oppositeCategory
        : requestedCategory;
      targetCandidates = targetCategory === 'mesh' ? meshCandidates : sceneCandidates;
    }

    if (targetCandidates.length === 0) {
      return { meshFiles: [], sceneFiles: [] };
    }

    const uniqueExts = new Set(targetCandidates.map((f) => getFileExtensionLower(f.name)));
    const selectedCandidates = (targetCategory !== 'mixed' && uniqueExts.size === 1)
      ? targetCandidates
      : await new Promise<File[]>((resolve) => {
          zipPickerResolveRef.current = resolve;
          setZipPickerState({
            zipName: zip.name,
            files: targetCandidates,
            category: targetCategory,
            defaultSelectionCategory: requestedCategory,
          });
        });

    const selectedMeshFiles = selectedCandidates.filter((file) => meshExts.has(getFileExtensionLower(file.name)));
    const selectedSceneFiles = selectedCandidates.filter((file) => sceneExts.has(getFileExtensionLower(file.name)));

    return {
      meshFiles: selectedMeshFiles,
      sceneFiles: selectedSceneFiles,
    };
  }, []);

  const expandPickedFilesWithZip = React.useCallback(async (
    files: File[],
    requestedCategory: 'mesh' | 'scene',
  ): Promise<{ meshFiles: File[]; sceneFiles: File[] }> => {
    const meshExts = new Set(['.stl', '.obj', '.3mf', '.step', '.stp']);
    const sceneExts = new Set(SCENE_FILE_EXTENSIONS.map((ext) => `.${ext}`));

    const meshFiles: File[] = [];
    const sceneFiles: File[] = [];

    for (const file of files) {
      const ext = getFileExtensionLower(file.name);
      if (ext === '.zip') {
        const expanded = await resolveZipFiles(file, requestedCategory);
        if (expanded.meshFiles.length > 0) meshFiles.push(...expanded.meshFiles);
        if (expanded.sceneFiles.length > 0) sceneFiles.push(...expanded.sceneFiles);
      } else if (meshExts.has(ext)) {
        meshFiles.push(file);
      } else if (sceneExts.has(ext)) {
        sceneFiles.push(file);
      }
    }

    return { meshFiles, sceneFiles };
  }, [resolveZipFiles]);

  // ─────────────────────────────────────────────────────────────────────────

  const handleImportSceneInputChange = React.useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files || e.target.files.length === 0) return;
    const files = Array.from(e.target.files);
    void importSceneFilesWithPluginWarning(files);
    e.target.value = '';
  }, [importSceneFilesWithPluginWarning]);

  const handleLoadMeshChangeWithZip = React.useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files || e.target.files.length === 0) return;
    const files = Array.from(e.target.files);
    e.target.value = '';
    const processed = await expandPickedFilesWithZip(files, 'mesh');
    if (processed.meshFiles.length > 0) {
      void loadFiles(processed.meshFiles);
    }
    if (processed.sceneFiles.length > 0) {
      await importSceneFilesWithPluginWarning(processed.sceneFiles, { resultingScenePath: null });
    }
  }, [expandPickedFilesWithZip, importSceneFilesWithPluginWarning, loadFiles]);

  const handleImportSceneChangeWithZip = React.useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files || e.target.files.length === 0) return;
    const files = Array.from(e.target.files);
    e.target.value = '';
    const processed = await expandPickedFilesWithZip(files, 'scene');
    if (processed.sceneFiles.length > 0) {
      await importSceneFilesWithPluginWarning(processed.sceneFiles, { resultingScenePath: null });
    }
    if (processed.meshFiles.length > 0) {
      void loadFiles(processed.meshFiles);
    }
  }, [expandPickedFilesWithZip, importSceneFilesWithPluginWarning, loadFiles]);

  /**
   * A mesh File that carries its on-disk path, so the native loader can read it
   * directly instead of the renderer parsing bytes in the webview.
   *
   * STL and VOXL pass no bytes: the path is the whole story, and a 4M-triangle STL
   * or a scene never enters webview memory. OBJ and 3MF still pass their bytes,
   * because the renderer's own loaders remain the fallback until the native loader
   * has proven itself on every file they accept.
   */
  const createPathBackedMeshFile = React.useCallback((sourcePath: string, name: string, sizeBytes?: number | null, bytes?: ArrayBuffer): File => {
    const file = new File(bytes ? [new Uint8Array(bytes)] : [], name, {
      type: getDroppedFileMimeType(name),
      lastModified: Date.now(),
    });
    (file as File & { filePath?: string }).filePath = sourcePath;
    // A byte-less file holds no data, so its own `size` is 0 — which is how
    // every readout of an STL imported on desktop said "0 B". The native picker
    // reports only the path, so the length comes from the core's metadata command.
    // Read it here rather than at the display, because `size` is what the model is
    // built from.
    if (typeof sizeBytes === 'number' && Number.isFinite(sizeBytes) && sizeBytes > 0) {
      Object.defineProperty(file, 'size', { value: sizeBytes });
    }
    return file;
  }, []);

  const handleReopenRecentFile = React.useCallback(async (entryId: string) => {
    const entry = recentOpenedFiles.find((item) => item.id === entryId);
    if (!entry) return false;

    if (entry.kind === 'scene' && getPluginImportWarningForFileName(entry.name)) {
      const proceed = await maybeConfirmPluginImportWarning([
        new File([], entry.name, { type: 'application/octet-stream' }),
      ]);
      if (!proceed) return false;
    }

    const sourcePath = typeof entry.sourcePath === 'string' && entry.sourcePath.trim().length > 0
      ? entry.sourcePath.trim()
      : null;

    // Preferred path for desktop: reload from the original source file so the
    // editing session can resume with an overwrite-capable scene path.
    if (entry.kind === 'scene' && sourcePath) {
      const reopened = await attemptAsync(async () => {
        let restoredFile: File | null = null;
        if (getFileExtensionLower(entry.name.trim()) === '.voxl') {
          const sizeBytes = await readNativeFileSize(sourcePath);
          if (sizeBytes) restoredFile = createPathBackedMeshFile(sourcePath, entry.name, sizeBytes);
        } else {
          const sourceBytes = await readPrintArtifactBytesFromPath(sourcePath);
          if (sourceBytes && sourceBytes.length > 0) {
            restoredFile = new File([Uint8Array.from(sourceBytes)], entry.name, {
              type: getDroppedFileMimeType(entry.name),
              lastModified: Date.now(),
            });
          }
        }
        if (restoredFile) {
          const importedFromSource = await importSceneFilesWithPluginWarning([restoredFile], {
            resultingScenePath: sourcePath,
            sourcePaths: [sourcePath],
            pluginWarningConfirmed: true,
          });

          if (importedFromSource) {
            return true;
          }
        }
        return false;
      });
      if (!reopened.ok) {
        console.warn('[RecentFiles] Failed reopening scene from original source path; falling back to cached copy.', reopened.error);
      } else if (reopened.value) {
        return true;
      }
    }

    const reopened = await reopenRecentOpenedFile(entryId);
    if (reopened && entry.kind === 'scene') {
      setActiveSceneFilePath(normalizeActiveVoxlScenePath(sourcePath));
      if (entry.name.trim().toLowerCase().endsWith('.voxl')) {
        setLoadedSceneSaveSource({
          name: entry.name,
          path: normalizeActiveVoxlScenePath(sourcePath),
        });
        // Preserve the reopened .voxl's format on autosave; a 2.2 file stays 2.2.
        setSceneFormatChunked(lastLoadedVoxlFormatChunkedRef.current);
        markSceneSaveBaseline();
      } else {
        setLoadedSceneSaveSource(null);
        setSceneFormatChunked(true);
      }
    }
    return reopened;
  }, [createPathBackedMeshFile, importSceneFilesWithPluginWarning, markSceneSaveBaseline, maybeConfirmPluginImportWarning, recentOpenedFiles, reopenRecentOpenedFile, lastLoadedVoxlFormatChunkedRef, setActiveSceneFilePath, setLoadedSceneSaveSource, setSceneFormatChunked]);

  const buildSyntheticFileChangeEvent = React.useCallback((nextFiles: File[]): React.ChangeEvent<HTMLInputElement> => {
    const dt = new DataTransfer();
    nextFiles.forEach((file) => dt.items.add(file));
    const target = { files: dt.files, value: '' } as unknown as HTMLInputElement;
    return { target, currentTarget: target } as React.ChangeEvent<HTMLInputElement>;
  }, []);


  const waitForUiTick = React.useCallback(() => new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  }), []);

  const pickFilesWithNativeDialog = React.useCallback(async (category: 'mesh' | 'scene', multiple: boolean): Promise<File[] | null> => {
    if (!depsRef.current.isDesktopRuntime()) return null;

    const outcome = await attemptAsync(async () => {
      // Pass the currently available scene extensions so gated file types
      // (e.g. chitubox behind a disabled experiment) are hidden from the filter.
      const sceneExtensions = category === 'scene' ? getNativeSceneDialogExtensions() : undefined;
      const picked = await pickOpenFilesWithNativeDialog(category, multiple, sceneExtensions);
      if (!picked || picked.length === 0) return [];

      const core = await importTauriCore();
      const files: File[] = [];

      const readingLabel = category === 'scene' ? 'Loading Scene…' : 'Loading Mesh…';
      const singleNoun = category === 'scene' ? 'scene file' : 'mesh file';
      const pluralNoun = category === 'scene' ? 'scene files' : 'mesh files';

      setNativePickerPreparationState({
        active: true,
        label: readingLabel,
        detail: picked.length > 1
          ? `Reading 0/${picked.length} selected ${pluralNoun}…`
          : `Reading selected ${singleNoun}…`,
        progress: null,
      });
      await waitForUiTick();

      return withCleanupAsync(async () => {
        for (let i = 0; i < picked.length; i += 1) {
          const entry = picked[i];
          const read = await attemptAsync(async () => {
            const sourcePath = entry.path.trim();
            if (!sourcePath) return;

            const resolvedName = entry.name || getFileNameFromPath(sourcePath);
            setNativePickerPreparationState({
              active: true,
              label: readingLabel,
              detail: picked.length > 1
                ? `Reading ${i + 1}/${picked.length}: ${resolvedName}`
                : `Reading ${resolvedName}…`,
              progress: null,
          });

          const name = resolvedName;
          if (['.stl', '.step', '.stp'].includes(getFileExtensionLower(name))) {
            // Metadata only: the native loader reads these from disk; the webview never holds the file.
            files.push(createPathBackedMeshFile(sourcePath, name, await readNativeFileSize(sourcePath)));
          } else {
            const bytes = await core.invoke<ArrayBuffer>('read_print_file_bytes', { sourcePath });
            files.push(createPathBackedMeshFile(sourcePath, name, null, bytes));
          }
          });
          if (!read.ok) {
            console.warn(`[Picker] Failed reading picked file path: ${entry.path}`, read.error);
          }
        }

        return files;
      }, () => {
        setNativePickerPreparationState({
          active: false,
          label: '',
          detail: '',
          progress: null,
        });
      });
    });
    if (outcome.ok) return outcome.value;
    const { error } = outcome;
    const message = error instanceof Error ? error.message : String(error ?? '');
    const cancelled = message.toLowerCase().includes('cancel');
    if (cancelled) return [];
    console.warn(`[Picker] Native ${category} picker failed, falling back to web input.`, error);
    return null;
  }, [createPathBackedMeshFile, waitForUiTick, depsRef]);

  const pickFilesWithWebInput = React.useCallback((accept: string, multiple: boolean): Promise<File[]> => {
    return new Promise((resolve) => {
      if (typeof document === 'undefined') {
        resolve([]);
        return;
      }

      const input = document.createElement('input');
      input.type = 'file';
      // iOS WebKit greys out files whose extension it can't map to a known UTI
      // (e.g. .stl, .3mf), and it ignores MIME hints too, so drop the filter
      // there and rely on extension validation when the picked files are processed.
      input.accept = detectIsIOS() ? '' : accept;
      input.multiple = multiple;

      input.onchange = () => {
        resolve(Array.from(input.files ?? []));
      };

      input.click();
    });
  }, []);

  const pickSceneFilesWithNativeDialog = React.useCallback(async (): Promise<Array<{ file: File; sourcePath: string }> | null> => {
    if (!depsRef.current.isDesktopRuntime()) return null;

    const outcome = await attemptAsync(async () => {
      const picked = await pickOpenFilesWithNativeDialog('scene', true, getNativeSceneDialogExtensions());
      if (!picked || picked.length === 0) return [];

      const core = await importTauriCore();
      const files: Array<{ file: File; sourcePath: string }> = [];

      setNativePickerPreparationState({
        active: true,
        label: 'Loading Scene…',
        detail: picked.length > 1
          ? `Reading 0/${picked.length} selected scene files…`
          : 'Reading selected scene file…',
        progress: null,
      });
      await waitForUiTick();

      return withCleanupAsync(async () => {
        for (let i = 0; i < picked.length; i += 1) {
          const entry = picked[i];
          const read = await attemptAsync(async () => {
            const sourcePath = entry.path.trim();
            if (!sourcePath) return;

            const resolvedName = entry.name || getFileNameFromPath(sourcePath);
            setNativePickerPreparationState({
              active: true,
              label: 'Loading Scene…',
              detail: picked.length > 1
                ? `Reading ${i + 1}/${picked.length}: ${resolvedName}`
                : `Reading ${resolvedName}…`,
              progress: null,
          });

          if (getFileExtensionLower(resolvedName) === '.voxl') {
            files.push({
              file: createPathBackedMeshFile(sourcePath, resolvedName, await readNativeFileSize(sourcePath)),
              sourcePath,
            });
            return;
          }
          const bytes = await core.invoke<ArrayBuffer>('read_print_file_bytes', { sourcePath });
          const name = resolvedName;

          files.push({
            file: new File([new Uint8Array(bytes)], name, {
              type: getDroppedFileMimeType(name),
              lastModified: Date.now(),
            }),
            sourcePath,
          });
          });
          if (!read.ok) {
            console.warn(`[Picker] Failed reading picked scene file path: ${entry.path}`, read.error);
          }
        }

        return files;
      }, () => {
        setNativePickerPreparationState({
          active: false,
          label: '',
          detail: '',
          progress: null,
        });
      });
    });
    if (outcome.ok) return outcome.value;
    const { error } = outcome;
    const message = error instanceof Error ? error.message : String(error ?? '');
    const cancelled = message.toLowerCase().includes('cancel');
    if (cancelled) return [];
    console.warn('[Picker] Native scene picker failed, falling back to web input.', error);
    return null;
  }, [createPathBackedMeshFile, waitForUiTick, depsRef]);

  const handleOpenMeshDialog = React.useCallback(async () => {
    const nativeFiles = await pickFilesWithNativeDialog('mesh', true);
    if (nativeFiles) {
      if (nativeFiles.length === 0) return;
      const expanded = await expandPickedFilesWithZip(nativeFiles, 'mesh');
      if (expanded.meshFiles.length > 0) {
        void loadFiles(expanded.meshFiles);
      }
      if (expanded.sceneFiles.length > 0) {
        await importSceneFilesWithPluginWarning(expanded.sceneFiles, { resultingScenePath: null });
      }
      return;
    }

    const webFiles = await pickFilesWithWebInput('.stl,.obj,.3mf,.step,.stp,.zip', true);
    if (webFiles.length === 0) return;
    const expanded = await expandPickedFilesWithZip(webFiles, 'mesh');
    if (expanded.meshFiles.length > 0) {
      onFileChange(buildSyntheticFileChangeEvent(expanded.meshFiles));
    }
    if (expanded.sceneFiles.length > 0) {
      await importSceneFilesWithPluginWarning(expanded.sceneFiles, { resultingScenePath: null });
    }
  }, [buildSyntheticFileChangeEvent, importSceneFilesWithPluginWarning, pickFilesWithNativeDialog, pickFilesWithWebInput, expandPickedFilesWithZip, loadFiles, onFileChange]);

  // Destructured so the dependency list can name the function instead of the whole (per-render) scene.
  const loadSceneMeshFiles = loadFiles;
  const handleOpenSceneDialog = React.useCallback(async () => {
    const nativeFiles = await pickSceneFilesWithNativeDialog();
    if (nativeFiles) {
      if (nativeFiles.length === 0) return;
      const nonZip = nativeFiles.filter((e) => getFileExtensionLower(e.file.name) !== '.zip');
      const zips = nativeFiles.filter((e) => getFileExtensionLower(e.file.name) === '.zip');
      const expandedFromZips = await expandPickedFilesWithZip(zips.map((e) => e.file), 'scene');
      const sceneFiles = [...nonZip.map((e) => e.file), ...expandedFromZips.sceneFiles];

      if (sceneFiles.length > 0) {
        await importSceneFilesWithPluginWarning(
          sceneFiles,
          {
            resultingScenePath: nonZip.length === 1 && expandedFromZips.sceneFiles.length === 0
              ? nativeFiles[0]?.sourcePath ?? null
              : null,
            sourcePaths: [
              ...nonZip.map((e) => e.sourcePath),
              ...Array.from({ length: expandedFromZips.sceneFiles.length }, () => null),
            ],
          },
        );
      }

      if (expandedFromZips.meshFiles.length > 0) {
        void loadSceneMeshFiles(expandedFromZips.meshFiles);
      }
      return;
    }

    const webFiles = await pickFilesWithWebInput(getWebSceneAcceptString(), true);
    if (webFiles.length === 0) return;
    const expanded = await expandPickedFilesWithZip(webFiles, 'scene');
    if (expanded.sceneFiles.length > 0) {
      await importSceneFilesWithPluginWarning(expanded.sceneFiles, { resultingScenePath: null });
    }
    if (expanded.meshFiles.length > 0) {
      void loadSceneMeshFiles(expanded.meshFiles);
    }
  }, [importSceneFilesWithPluginWarning, pickSceneFilesWithNativeDialog, pickFilesWithWebInput, expandPickedFilesWithZip, loadSceneMeshFiles]);

  const importSceneFromLaunchEntries = React.useCallback(async (entries: LaunchSceneFileEntry[]): Promise<boolean> => {
    if (!entries || entries.length === 0) return false;

    const sceneEntries = entries.filter((entry) => {
      const name = (entry.name || getFileNameFromPath(entry.path)).trim();
      return isSceneFileName(name);
    });

    if (sceneEntries.length === 0) return false;

    const core = await importTauriCore();

    const files: File[] = [];
    for (const sceneEntry of sceneEntries) {
      const sourcePath = sceneEntry.path.trim();
      if (!sourcePath) continue;

      const name = sceneEntry.name || getFileNameFromPath(sourcePath);
      if (getFileExtensionLower(name) === '.voxl') {
        files.push(createPathBackedMeshFile(sourcePath, name, await readNativeFileSize(sourcePath)));
        continue;
      }
      const bytes = await core.invoke<ArrayBuffer>('read_print_file_bytes', { sourcePath });
      files.push(new File([new Uint8Array(bytes)], name, {
        type: getDroppedFileMimeType(name),
        lastModified: Date.now(),
      }));
    }

    if (files.length === 0) return false;
    return await importSceneFilesWithPluginWarning(files, {
      resultingScenePath: files.length === 1 ? sceneEntries[0]?.path ?? null : null,
      sourcePaths: sceneEntries.map((entry) => entry.path),
    });
  }, [createPathBackedMeshFile, importSceneFilesWithPluginWarning]);

  // Keep the ref in sync with the latest callback.
  React.useEffect(() => {
    importSceneFromLaunchEntriesRef.current = importSceneFromLaunchEntries;
  }, [importSceneFromLaunchEntries]);

  const flushQueuedLaunchSceneImports = React.useCallback(async (): Promise<void> => {
    // Entries queued while a batch imports get their own batch once it settles.
    // (A loop rather than calling itself, which the React Compiler cannot follow.)
    while (true) {
      if (!startupSceneHandoffReadyRef.current) return;
      if (launchSceneImportInFlightRef.current) return;

      const queuedEntries = queuedLaunchSceneEntriesRef.current;
      if (!queuedEntries || queuedEntries.length === 0) {
        setPendingStartupSceneHandoff(false);
        return;
      }

      queuedLaunchSceneEntriesRef.current = [];
      launchSceneImportInFlightRef.current = true;

      await withCleanupAsync(async () => {
        const outcome = await attemptAsync(async () => {
          const handler = importSceneFromLaunchEntriesRef.current;
          if (!handler) return;

          const imported = await handler(queuedEntries);
          if (!imported) {
            console.warn('[LaunchOpen] App launched with file arguments, but no supported scene file (.voxl/.lys) was found.');
          }
        });
        if (!outcome.ok) {
          console.warn('[LaunchOpen] Failed handling queued launch scene file arguments.', outcome.error);
        }
      }, () => {
        launchSceneImportInFlightRef.current = false;
        const stillQueued = queuedLaunchSceneEntriesRef.current.length > 0;
        setPendingStartupSceneHandoff(stillQueued && !startupSceneHandoffReadyRef.current);
      });

      if (queuedLaunchSceneEntriesRef.current.length === 0) return;
    }
  }, []);

  const queueLaunchSceneEntries = React.useCallback((entries: LaunchSceneFileEntry[]) => {
    if (!entries || entries.length === 0) return;

    const merged = new Map<string, LaunchSceneFileEntry>();
    for (const entry of queuedLaunchSceneEntriesRef.current) {
      const key = entry.path.trim().toLowerCase();
      if (!key) continue;
      merged.set(key, entry);
    }
    for (const entry of entries) {
      const key = entry.path.trim().toLowerCase();
      if (!key) continue;
      merged.set(key, entry);
    }

    queuedLaunchSceneEntriesRef.current = Array.from(merged.values());

    if (!startupSceneHandoffReadyRef.current) {
      setPendingStartupSceneHandoff(true);
      return;
    }

    void flushQueuedLaunchSceneImports();
  }, [flushQueuedLaunchSceneImports]);

  React.useEffect(() => {
    if (!depsRef.current.isDesktopRuntime()) {
      startupSceneHandoffReadyRef.current = true;
      return;
    }

    if (coldStartSceneHandoffTimerRef.current !== null) {
      window.clearTimeout(coldStartSceneHandoffTimerRef.current);
    }

    coldStartSceneHandoffTimerRef.current = window.setTimeout(() => {
      coldStartSceneHandoffTimerRef.current = null;
      startupSceneHandoffReadyRef.current = true;
      void flushQueuedLaunchSceneImports();
    }, COLD_START_SCENE_HANDOFF_DELAY_MS);

    return () => {
      if (coldStartSceneHandoffTimerRef.current !== null) {
        window.clearTimeout(coldStartSceneHandoffTimerRef.current);
        coldStartSceneHandoffTimerRef.current = null;
      }
      startupSceneHandoffReadyRef.current = true;
    };
  }, [flushQueuedLaunchSceneImports, depsRef]);

  // Primary-launch file loading. Uses importSceneFromLaunchEntriesRef (a
  // stable ref) so this effect only runs once on mount and is never
  // cancelled mid-flight by scene re-renders during initialization.
  React.useEffect(() => {
    if (launchSceneFilesHandledRef.current) return;
    launchSceneFilesHandledRef.current = true;

    if (!depsRef.current.isDesktopRuntime()) return;

    void (async () => {
      const outcome = await attemptAsync(async () => {
        const core = await importTauriCore();
        const launchEntries = await core.invoke<LaunchSceneFileEntry[]>('get_launch_scene_files');
        if (!launchEntries || launchEntries.length === 0) return;

        queueLaunchSceneEntries(launchEntries);
      });
      if (!outcome.ok) {
        console.warn('[LaunchOpen] Failed handling launch scene file arguments.', outcome.error);
      }
    })();
  }, [depsRef, queueLaunchSceneEntries]);

  React.useEffect(() => {
    if (!depsRef.current.isDesktopRuntime()) return;

    let disposed = false;
    let unlisten: (() => void) | null = null;

    void (async () => {
      try {
        const { listen } = await importTauriEvent();

        unlisten = await listen<SceneFileHandoffPayload>('dragonfruit://scene-file-handoff', (event) => {
          if (disposed) return;
          const paths = Array.isArray(event.payload?.paths) ? event.payload.paths : [];
          if (paths.length === 0) return;

          const entries: LaunchSceneFileEntry[] = paths
            .map((path) => {
              const trimmed = path.trim();
              if (!trimmed) return null;
              return {
                path: trimmed,
                name: getFileNameFromPath(trimmed),
              } satisfies LaunchSceneFileEntry;
            })
            .filter((entry): entry is LaunchSceneFileEntry => Boolean(entry));

          queueLaunchSceneEntries(entries);
        });
      } catch (error) {
        if (!disposed) {
          console.warn('[LaunchOpen] Failed subscribing to scene-file handoff events.', error);
        }
      }
    })();

    return () => {
      disposed = true;
      if (unlisten) {
        try {
          unlisten();
        } catch {
          // noop
        }
      }
    };
  }, [queueLaunchSceneEntries, depsRef]);

  const handleTopBarOpenScene = React.useCallback(() => {
    void handleOpenSceneDialog();
  }, [handleOpenSceneDialog]);

  const handleDroppedPrepareFiles = React.useCallback(async (
    files: File[],
    options?: { prearmedLoadingUi?: boolean },
  ) => {
    if (mode !== 'prepare') return;

    const supportedFiles = files.filter((file) => isSupportedPrepareDropName(file.name));
    if (supportedFiles.length === 0) {
      console.warn('[DragDrop] No supported files dropped. Supported: .stl, .obj, .3mf, .step, .stp, .lys, .voxl');
      return;
    }

    const signature = buildDroppedFilesSignature(supportedFiles);
    const nowMs = Date.now();
    const last = lastPrepareDropRef.current;
    if (signature.length > 0 && last.signature === signature && (nowMs - last.atMs) < 1500) {
      // Tauri desktop can emit both native drag-drop and DOM drop for a single gesture.
      // Ignore near-identical repeat payloads to prevent duplicate imports.
      return;
    }
    lastPrepareDropRef.current = { signature, atMs: nowMs };

    const meshFiles = supportedFiles.filter((file) => {
      const ext = getFileExtension(file.name);
      return ext === '.stl' || ext === '.obj' || ext === '.3mf' || ext === '.step' || ext === '.stp';
    });
    const sceneFiles = supportedFiles.filter((file) => isSceneFileName(file.name));

    const buildSyntheticFileChangeEvent = (nextFiles: File[]): React.ChangeEvent<HTMLInputElement> => {
      const dt = new DataTransfer();
      nextFiles.forEach((file) => dt.items.add(file));
      const target = { files: dt.files, value: '' } as unknown as HTMLInputElement;
      return { target, currentTarget: target } as React.ChangeEvent<HTMLInputElement>;
    };

    if (sceneFiles.length > 0) {
      // Match "Import Scene" button behavior: when a scene file is present,
      // treat the drop as a scene import path and don't separately load mesh files.
      // Use the same handler as the Import Scene button.
      const shouldPrearmLoadingUi = !options?.prearmedLoadingUi;

      if (shouldPrearmLoadingUi) {
        setNativePickerPreparationState({
          active: true,
          label: sceneFiles.length > 1 ? 'Loading dropped scenes…' : 'Loading dropped scene…',
          detail: sceneFiles.length > 1
            ? `Preparing ${sceneFiles.length} dropped scene files…`
            : 'Preparing dropped scene file…',
          progress: null,
        });

        await waitForUiTick();
      }

      await withCleanupAsync(async () => {
        await importSceneFilesWithPluginWarning(sceneFiles);
      }, () => {
        if (shouldPrearmLoadingUi) {
          setNativePickerPreparationState({
            active: false,
            label: '',
            detail: '',
            progress: null,
          });
        }
      });
      return;
    }

    if (meshFiles.length > 0) {
      // Use the same handler as the Load Mesh button.
      const meshEvent = buildSyntheticFileChangeEvent(meshFiles);
      onFileChange(meshEvent);
    }
  }, [importSceneFilesWithPluginWarning, waitForUiTick, mode, onFileChange]);

  const createFilesFromTauriDroppedPaths = React.useCallback(async (paths: string[]) => {
    const normalizedSupportedPaths = paths
      .map((path) => path.trim())
      .filter((path) => path.length > 0)
      .filter((path) => isSupportedPrepareDropName(getFileNameFromPath(path)));

    if (normalizedSupportedPaths.length === 0) return [] as File[];

    const outcome = await attemptAsync(async () => {
      const core = await importTauriCore();
      const files: File[] = [];

      for (const sourcePath of normalizedSupportedPaths) {
        const read = await attemptAsync(async () => {
          const name = getFileNameFromPath(sourcePath);
          if (['.stl', '.step', '.stp', '.voxl'].includes(getFileExtensionLower(name))) {
            // Metadata only: the path stays path-backed and the file is never read here.
            files.push(createPathBackedMeshFile(sourcePath, name, await readNativeFileSize(sourcePath)));
          } else {
            const bytes = await core.invoke<ArrayBuffer>('read_print_file_bytes', { sourcePath });
            files.push(createPathBackedMeshFile(sourcePath, name, null, bytes));
          }
        });
        if (!read.ok) {
          console.warn(`[DragDrop] Failed reading dropped file path: ${sourcePath}`, read.error);
        }
      }

      return files;
    });
    return outcome.ok ? outcome.value : [] as File[];
  }, [createPathBackedMeshFile]);

  const sceneModeRef = React.useRef(mode);
  const createFilesFromTauriDroppedPathsRef = React.useRef(createFilesFromTauriDroppedPaths);
  const handleDroppedPrepareFilesRef = React.useRef(handleDroppedPrepareFiles);

  React.useEffect(() => {
    sceneModeRef.current = mode;
  }, [mode]);

  React.useEffect(() => {
    createFilesFromTauriDroppedPathsRef.current = createFilesFromTauriDroppedPaths;
  }, [createFilesFromTauriDroppedPaths]);

  React.useEffect(() => {
    handleDroppedPrepareFilesRef.current = handleDroppedPrepareFiles;
  }, [handleDroppedPrepareFiles]);

  React.useEffect(() => {
    if (mode !== 'prepare') return;
    if (typeof window === 'undefined') return;

    const isLikelyDesktopRuntime =
      window.location.protocol === 'tauri:'
      || window.location.protocol === 'file:'
      || window.location.hostname === 'tauri.localhost'
      || typeof (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ !== 'undefined';

    if (!isLikelyDesktopRuntime) return;

    const unlisten: Array<() => void | Promise<void>> = [];
    let disposed = false;

    const invokeUnlistenSafely = (remove: (() => void | Promise<void>) | undefined) => {
      if (!remove) return;
      // A throwing or rejecting unlisten is ignored.
      const removed = attempt(remove);
      const result = removed.ok ? removed.value : undefined;
      if (result && typeof result.then === 'function') {
        void result.catch(() => {
          // noop
        });
      }
    };

    const registerUnlisten = (remove: () => void | Promise<void>) => {
      if (disposed) {
        invokeUnlistenSafely(remove);
        return;
      }
      unlisten.push(remove);
    };

    void (async () => {
      try {
        const { listen } = await importTauriEvent();

        const unlistenDragOver = await listen<unknown>('tauri://drag-over', (event) => {
          if (disposed || sceneModeRef.current !== 'prepare') return;
          setIsPrepareDragActive(true);

          const paths = extractTauriDroppedPaths(event.payload);
          if (paths.length === 0) {
            return;
          }

          const hasSupportedPath = paths.some((path) => {
            const fileName = getFileNameFromPath(path);
            return isSupportedPrepareDropName(fileName);
          });
          setIsPrepareDragUnsupported(!hasSupportedPath);
        });
        registerUnlisten(unlistenDragOver);

        const hideOverlay = () => {
          dragDepthRef.current = 0;
          setIsPrepareDragActive(false);
          setIsPrepareDragUnsupported(false);
        };

        const unlistenDragLeave = await listen('tauri://drag-leave', () => {
          if (disposed) return;
          hideOverlay();
        });
        registerUnlisten(unlistenDragLeave);

        const unlistenDragCancelled = await listen('tauri://drag-drop-cancelled', () => {
          if (disposed) return;
          hideOverlay();
        });
        registerUnlisten(unlistenDragCancelled);

        const unlistenDragDrop = await listen<unknown>('tauri://drag-drop', (event) => {
          if (disposed || sceneModeRef.current !== 'prepare') return;

          hideOverlay();

          const paths = extractTauriDroppedPaths(event.payload);
          if (paths.length === 0) return;

          const supportedPathCount = paths.filter((path) => {
            const fileName = getFileNameFromPath(path);
            return isSupportedPrepareDropName(fileName);
          }).length;

          void (async () => {
            if (supportedPathCount > 0) {
              setNativePickerPreparationState({
                active: true,
                label: 'Loading dropped files…',
                detail: supportedPathCount > 1
                  ? `Reading 0/${supportedPathCount} dropped files…`
                  : 'Reading dropped file…',
                progress: null,
              });

              await new Promise<void>((resolve) => {
                setTimeout(resolve, 0);
              });
            }

            return withCleanupAsync(async () => {
              const files = await createFilesFromTauriDroppedPathsRef.current(paths);
              if (files.length === 0) return;
              await handleDroppedPrepareFilesRef.current(files, { prearmedLoadingUi: true });
            }, () => {
              if (supportedPathCount > 0) {
                setNativePickerPreparationState({
                  active: false,
                  label: '',
                  detail: '',
                  progress: null,
                });
              }
            });
          })();
        });
        registerUnlisten(unlistenDragDrop);
      } catch {
        // Ignore in non-Tauri environments or when listeners are unavailable.
      }
    })();

    return () => {
      disposed = true;
      while (unlisten.length > 0) {
        const remove = unlisten.pop();
        invokeUnlistenSafely(remove);
      }
    };
  }, [mode]);

  const handlePrepareDragEnter = React.useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (mode !== 'prepare') return;
    if (!isLikelyFileDragPayload(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    const supportState = getPrepareDropSupportStateFromDataTransfer(e.dataTransfer);
    if (supportState === 'unsupported') {
      setIsPrepareDragUnsupported(true);
    } else if (supportState === 'supported') {
      setIsPrepareDragUnsupported(false);
    }
    setIsPrepareDragActive(true);
  }, [mode]);

  const handlePrepareDragOver = React.useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (mode !== 'prepare') return;
    if (!isLikelyFileDragPayload(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    const supportState = getPrepareDropSupportStateFromDataTransfer(e.dataTransfer);
    if (supportState === 'unsupported') {
      setIsPrepareDragUnsupported(true);
    } else if (supportState === 'supported') {
      setIsPrepareDragUnsupported(false);
    }
    e.dataTransfer.dropEffect = supportState === 'unsupported' ? 'none' : 'copy';
    setIsPrepareDragActive(true);
  }, [mode]);

  const handlePrepareDragLeave = React.useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (mode !== 'prepare') return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsPrepareDragActive(false);
      setIsPrepareDragUnsupported(false);
    }
  }, [mode]);

  const handlePrepareDrop = React.useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (mode !== 'prepare') return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setIsPrepareDragActive(false);
    setIsPrepareDragUnsupported(false);
    const files = Array.from(e.dataTransfer.files ?? []);
    if (files.length === 0) return;

    const supportedFileCount = files.filter((file) => isSupportedPrepareDropName(file.name)).length;

    if (supportedFileCount > 0) {
      void (async () => {
        setNativePickerPreparationState({
          active: true,
          label: 'Loading dropped files…',
          detail: supportedFileCount > 1
            ? `Preparing ${supportedFileCount} dropped files…`
            : 'Preparing dropped file…',
          progress: null,
        });

        await new Promise<void>((resolve) => {
          setTimeout(resolve, 0);
        });

        return withCleanupAsync(async () => {
          await handleDroppedPrepareFiles(files, { prearmedLoadingUi: true });
        }, () => {
          setNativePickerPreparationState({
            active: false,
            label: '',
            detail: '',
            progress: null,
          });
        });
      })();
      return;
    }

    void handleDroppedPrepareFiles(files);
  }, [handleDroppedPrepareFiles, mode]);

  /**
   * Runs the canvas's shot, with the selection and slice layer set up for a clean picture.
   *
   * `volumeBoundsOverride` is passed through: the slicing panel frames the bed it is slicing, so a
   * batch's files each carry their own bed rather than whichever one is active.
   */
  const runExportThumbnailCapture = React.useCallback(async (volumeBoundsOverride?: THREE.Box3 | null) => {
    const capture = exportThumbnailCaptureRef.current;
    if (!capture) return null;

    const previousLayerIndex = depsRef.current.slicing.layerIndex;
    const previousActiveModelId = activeModelId;
    const previousSelectedModelIds = selectedModelIds;
    const previousSelectAllActive = depsRef.current.isSelectAllModelsActive;
    const visibleModelIds = models.filter((model) => model.visible).map((model) => model.id);
    const forcedActiveModelId = visibleModelIds[0] ?? null;

    const sameSelection = (
      previousSelectedModelIds.length === visibleModelIds.length
      && previousSelectedModelIds.every((id, index) => id === visibleModelIds[index])
    );

    const shouldResetLayer = previousLayerIndex !== 0;
    const shouldSetSelection = visibleModelIds.length > 0 && !sameSelection;
    const shouldSetActive = forcedActiveModelId !== previousActiveModelId;
    const shouldSetSelectAllVisual = !previousSelectAllActive;

    return withCleanupAsync(async () => {
      // Ensure export thumbnail shows full geometry (no cross-section clipping)
      // and equivalent to Ctrl+A model visibility context.
      if (shouldResetLayer) {
        depsRef.current.slicing.setLayerIndex(0);
      }

      if (visibleModelIds.length > 0) {
        if (shouldSetSelection) {
          setSelectedModelIds(visibleModelIds);
        }
        if (shouldSetActive) {
          setActiveModelId(forcedActiveModelId);
        }
        if (shouldSetSelectAllVisual) {
          depsRef.current.setIsSelectAllModelsActive(true);
        }
      }

      if (shouldResetLayer || shouldSetSelection || shouldSetActive || shouldSetSelectAllVisual) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      }

      return await capture(volumeBoundsOverride);
    }, () => {
      if (shouldResetLayer) {
        depsRef.current.slicing.setLayerIndex(previousLayerIndex);
      }
      if (shouldSetSelection) {
        setSelectedModelIds(previousSelectedModelIds);
      }
      if (shouldSetActive) {
        setActiveModelId(previousActiveModelId);
      }
      if (shouldSetSelectAllVisual) {
        depsRef.current.setIsSelectAllModelsActive(previousSelectAllActive);
      }
    });
  }, [
    activeModelId,
    models,
    selectedModelIds,
    setActiveModelId,
    setSelectedModelIds,
    depsRef,
  ]);

  React.useEffect(() => {
    exportThumbnailCaptureRunnerRef.current = runExportThumbnailCapture;
  }, [runExportThumbnailCapture]);

  return {
    isPrepareDragActive,
    setIsPrepareDragActive,
    isPrepareDragUnsupported,
    setIsPrepareDragUnsupported,
    exportThumbnailCaptureRunnerRef,
    handleRegisterExportThumbnailCapture,
    captureExportThumbnailPng,
    runExportThumbnailCapture,
    zipPickerState,
    setZipPickerState,
    zipPickerResolveRef,
    nativePickerPreparationState,
    setNativePickerPreparationState,
    pendingStartupSceneHandoff,
    setPendingStartupSceneHandoff,
    handleTopBarOpenScene,
    handleImportSceneInputChange,
    handleLoadMeshChangeWithZip,
    handleImportSceneChangeWithZip,
    handleReopenRecentFile,
    handleOpenMeshDialog,
    handleOpenSceneDialog,
    importSceneFilesWithPluginWarning,
    handleDroppedPrepareFiles,
    handlePrepareDragEnter,
    handlePrepareDragOver,
    handlePrepareDragLeave,
    handlePrepareDrop,
  };
}
