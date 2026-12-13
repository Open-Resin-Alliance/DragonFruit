/**
 * GPU Picking System - Provider Component
 * 
 * Wraps the scene and provides the picking context to all children.
 * Manages registrations, configuration, and coordinates the picking renderer.
 */

"use client";

import React, { useState, useCallback, useRef, useMemo, useEffect } from 'react';
import * as THREE from 'three';
import { useThree } from '@react-three/fiber';
import { PickingContext, EMPTY_PICK_RESULT } from './PickingContext';
import { PickingRenderer } from './PickingRenderer';
import { DEFAULT_PICKING_CONFIG, PICK_ID, GIZMO_PICK_IDS, GIZMO_PICK_ID_TO_HANDLE } from './constants';
import { isGizmoPickId } from './pickingUtils';
import { reportPickingRegistrations, reportPickingRuntimeState } from './pickingDiagnostics';
import type { 
  PickingConfig, 
  PickingResult, 
  PickableRegistration, 
  GizmoHandleType,
  PickingContextValue 
} from './types';
import { assignFields } from '@/utils/compilerControlFlow';

interface PickingProviderProps {
  children: React.ReactNode;
  /** Initial configuration overrides */
  initialConfig?: Partial<PickingConfig>;
  /** Enable debug mode (shows pick info overlay) */
  debug?: boolean;
}

/**
 * PickingProvider - Main provider component for the GPU picking system.
 * 
 * Place this inside your R3F Canvas to enable GPU picking for all children.
 * 
 * @example
 * <Canvas>
 *   <PickingProvider debug>
 *     <YourScene />
 *   </PickingProvider>
 * </Canvas>
 */
export function PickingProvider({ 
  children, 
  initialConfig,
  debug = false,
}: PickingProviderProps) {
  const isSameHitIdentity = React.useCallback((
    a: PickingResult,
    b: PickingResult,
  ): boolean => {
    const aParentId = 'parentId' in a ? a.parentId : undefined;
    const bParentId = 'parentId' in b ? b.parentId : undefined;
    const aGizmoHandle = 'gizmoHandle' in a ? a.gizmoHandle : undefined;
    const bGizmoHandle = 'gizmoHandle' in b ? b.gizmoHandle : undefined;

    return a.pickId === b.pickId
      && a.category === b.category
      && a.objectId === b.objectId
      && aParentId === bParentId
      && aGizmoHandle === bGizmoHandle;
  }, []);

  // Configuration state
  const [config, setConfigState] = useState<PickingConfig>(() => ({
    ...DEFAULT_PICKING_CONFIG,
    ...initialConfig,
    debug,
  }));
  
  // Current pick result
  const [hit, setHit] = useState<PickingResult>(EMPTY_PICK_RESULT);
  
  // Pause state
  const [isPaused, setIsPaused] = useState(false);
  
  // Drag state
  const [isDragging, setIsDragging] = useState(false);

  /**
   * Whether the right mouse button is held, which is the app's orbit gesture.
   * GPU picking is display-truth for hover/click and irrelevant mid-orbit; the
   * first right-drag after a mode switch otherwise runs a pick pass whose shader
   * programs are compiled lazily, which is the short stutter before orbiting
   * becomes smooth. Left-button selection keeps picking normally.
   */
  const [rightButtonDown, setRightButtonDown] = useState(false);
  
  // Registration map (pickId -> registration)
  const [registrations] = useState(() => new Map<number, PickableRegistration>());
  
  // Next available dynamic pick ID
  const nextPickIdRef = useRef<number>(PICK_ID.DYNAMIC_START);
  
  // Mouse position in NDC (updated by pointer move handler)
  const mouseNDCRef = useRef<{ x: number; y: number } | null>(null);
  
  // Get the GL context for coordinate conversion
  const { gl } = useThree();

  useEffect(() => {
    const canvas = gl.domElement;
    const handlePointerDown = (event: PointerEvent) => {
      if (event.button === 2) setRightButtonDown(true);
    };
    const handlePointerUp = (event: PointerEvent) => {
      if (event.button === 2) setRightButtonDown(false);
    };
    const handleBlur = () => setRightButtonDown(false);
    canvas.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('pointerup', handlePointerUp, true);
    window.addEventListener('pointercancel', handlePointerUp, true);
    window.addEventListener('blur', handleBlur);
    return () => {
      canvas.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('pointerup', handlePointerUp, true);
      window.removeEventListener('pointercancel', handlePointerUp, true);
      window.removeEventListener('blur', handleBlur);
    };
  }, [gl]);
  
  /**
   * Register a pickable object.
   * Returns the assigned pick ID.
   */
  const register = useCallback((
    registration: Omit<PickableRegistration, 'pickId'>
  ): number => {
    let pickId: number;
    
    // Gizmo handles use fixed IDs
    if (registration.category === 'gizmo' && registration.gizmoHandle) {
      pickId = GIZMO_PICK_IDS[registration.gizmoHandle];
    } 
    // Model uses fixed ID
    else if (registration.category === 'model') {
      pickId = PICK_ID.MODEL;
    }
    // Dynamic objects get incrementing IDs
    else {
      pickId = nextPickIdRef.current++;
    }
    
    const fullRegistration: PickableRegistration = {
      ...registration,
      pickId,
    };
    
    registrations.set(pickId, fullRegistration);
    reportPickingRegistrations(registrations);
    
    // Debug logging disabled - uncomment if needed
    // if (config.debug) {
    //   console.log('[Picking] Registered:', fullRegistration);
    // }
    
    return pickId;
  }, [registrations]);
  
  /**
   * Unregister a pickable object.
   */
  const unregister = useCallback((pickId: number) => {
    registrations.delete(pickId);
    reportPickingRegistrations(registrations);
  }, [registrations]);
  
  /**
   * Update configuration.
   */
  const setConfig = useCallback((updates: Partial<PickingConfig>) => {
    setConfigState(prev => ({ ...prev, ...updates }));
    if (updates.enabled === false) {
      setHit((previous) => {
        if (previous.category === 'none' && previous.pickId === 0) return previous;
        return {
          pickId: 0,
          category: 'none',
          objectId: null,
          screenPosition: { x: 0, y: 0 },
          timestamp: performance.now(),
        };
      });
    }
  }, []);
  
  /**
   * Handle pick result from the renderer.
   */
  const handlePick = useCallback((pickId: number, ndcX: number, ndcY: number) => {
    // Debug: Log picking results occasionally (e.g. if not none)
    if (config.debug && pickId !== PICK_ID.NONE) {
       console.log('[Picking] Picked ID:', pickId);
    }

    const timestamp = performance.now();
    const screenPosition = { x: ndcX, y: ndcY };
    
    let nextHit: PickingResult;

    // No hit
    if (pickId === PICK_ID.NONE) {
      nextHit = {
        pickId: PICK_ID.NONE,
        category: 'none',
        objectId: null,
        screenPosition,
        timestamp,
      };
    }
    // Model hit
    else if (pickId === PICK_ID.MODEL) {
      nextHit = {
        pickId,
        category: 'model',
        objectId: null,
        screenPosition,
        timestamp,
      };
    }
    // Gizmo hit
    else if (isGizmoPickId(pickId)) {
      const handleType = GIZMO_PICK_ID_TO_HANDLE[pickId] as GizmoHandleType | undefined;
      nextHit = {
        pickId,
        category: 'gizmo',
        objectId: null,
        gizmoHandle: handleType,
        screenPosition,
        timestamp,
      };
    }
    // Dynamic object hit - look up registration
    else {
      const registration = registrations.get(pickId);
      if (registration) {
        nextHit = {
          pickId,
          category: registration.category,
          objectId: registration.objectId,
          parentId: registration.parentId,
          gizmoHandle: registration.gizmoHandle,
          screenPosition,
          timestamp,
        };
      } else {
        // Unknown ID - treat as nothing
        if (config.debug) {
          console.warn('[Picking] Unknown pick ID:', pickId);
        }
        nextHit = {
          pickId: PICK_ID.NONE,
          category: 'none',
          objectId: null,
          screenPosition,
          timestamp,
        };
      }
    }

    setHit((previous) => (isSameHitIdentity(previous, nextHit) ? previous : nextHit));
  }, [config.debug, isSameHitIdentity, registrations]);
  
  /**
   * Drag state handlers.
   */
  const onDragStart = useCallback(() => {
    setIsDragging(true);
  }, []);
  
  const onDragEnd = useCallback(() => {
    setIsDragging(false);
  }, []);
  
  /**
   * Pause/resume handlers.
   */
  const pause = useCallback(() => {
    setIsPaused(true);
  }, []);
  
  const resume = useCallback(() => {
    setIsPaused(false);
  }, []);
  
  /**
   * Context value - memoized to prevent unnecessary re-renders.
   */
  const effectiveHit = config.enabled ? hit : EMPTY_PICK_RESULT;
  const contextValue: PickingContextValue = useMemo(() => ({
    hit: effectiveHit,
    register,
    unregister,
    setConfig,
    config,
    onDragStart,
    onDragEnd,
    pause,
    resume,
    isPaused,
    isDragging, // Exposed
  }), [effectiveHit, register, unregister, setConfig, config, onDragStart, onDragEnd, pause, resume, isPaused, isDragging]);

  React.useEffect(() => {
    reportPickingRuntimeState({
      enabled: config.enabled,
      isPaused,
      isDragging,
    });
  }, [config.enabled, isPaused, isDragging]);

  React.useEffect(() => {
    reportPickingRegistrations(registrations);
  }, [registrations]);
  
  return (
    <PickingContext.Provider value={contextValue}>
      {/* Pointer move handler to track mouse position */}
      <PointerTracker
        mouseNDCRef={mouseNDCRef}
        gl={gl}
        onPointerLeave={() => {
          setHit({
            pickId: 0,
            category: 'none',
            objectId: null,
            screenPosition: { x: 0, y: 0 },
            timestamp: performance.now(),
          });
        }}
      />
      
      {/* The picking renderer (invisible, runs in background) */}
      <PickingRenderer
        registrations={registrations}
        config={config}
        isPaused={isPaused}
        isDragging={isDragging || rightButtonDown}
        onPick={handlePick}
        mouseNDC={mouseNDCRef}
      />
      
      {children}
    </PickingContext.Provider>
  );
}

/**
 * PointerTracker - Tracks mouse position and updates the NDC ref.
 * Separated to avoid re-rendering the entire provider on mouse move.
 */
function PointerTracker({ 
  mouseNDCRef, 
  gl,
  onPointerLeave,
}: { 
  mouseNDCRef: React.MutableRefObject<{ x: number; y: number } | null>;
  gl: THREE.WebGLRenderer;
  onPointerLeave?: () => void;
}) {
  React.useEffect(() => {
    const canvas = gl.domElement;

    if (typeof canvas.tabIndex !== 'number') {
      assignFields(canvas, { tabIndex: 0 });
    }

    const focusCanvas = () => {
      if (typeof canvas.focus === 'function') {
        canvas.focus();
      }
    };
    
    const handlePointerMove = (e: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      const x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      const y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      mouseNDCRef.current = { x, y };
    };
    
    const handlePointerLeave = () => {
      mouseNDCRef.current = null;
      onPointerLeave?.();
    };
    
    canvas.addEventListener('pointermove', handlePointerMove);
    canvas.addEventListener('pointerenter', focusCanvas);
    canvas.addEventListener('pointerdown', focusCanvas);
    canvas.addEventListener('pointerleave', handlePointerLeave);
    
    return () => {
      canvas.removeEventListener('pointermove', handlePointerMove);
      canvas.removeEventListener('pointerenter', focusCanvas);
      canvas.removeEventListener('pointerdown', focusCanvas);
      canvas.removeEventListener('pointerleave', handlePointerLeave);
    };
  }, [gl, mouseNDCRef, onPointerLeave]);
  
  return null;
}
