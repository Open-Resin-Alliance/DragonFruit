//! IslandTracker — Aggregate Root managing cross-layer island ID propagation.
//!
//! Ported from `IslandScan/islandTracker.ts`.
//! Owns all `Island` entities; enforces merge invariants and parent-child topology.

use std::collections::{HashMap, HashSet};

use crate::model::*;
use crate::rle::{compute_mask_component_moments, rle_label_components, ComponentMoments};

/// Internal representation of a pending merge awaiting finalization.
struct PendingMerge {
    merge_layer: u32,
    candidate_ids: Vec<IslandId>,
    merged_island_id: IslandId,
    overlap_counts: HashMap<IslandId, u64>,
    pre_merge_labels: RleLabels,
}

/// Aggregate Root for island tracking across layers.
///
/// All island creation, update, and merge logic flows through this type.
/// External code only reads islands via `get_islands()`.
pub struct IslandTracker {
    islands: HashMap<IslandId, Island>,
    next_id: u32,
    px_mm: f64,
    min_overlap_px: i32,
    overlap_neighborhood_px: i32,
    cantilever_neighborhood_px: i32,
    connectivity: Connectivity,
    pending_merges: Vec<PendingMerge>,
    merge_eval_window: u32,
    grounded_islands: HashSet<IslandId>,
    layer_height_mm: f64,
    is_bbox_on_plate: bool,
}

impl IslandTracker {
    pub fn new(px_mm: f64, min_overlap_px: i32, overlap_neighborhood_px: i32) -> Self {
        Self::with_connectivity(
            px_mm,
            min_overlap_px,
            overlap_neighborhood_px,
            Connectivity::Eight,
        )
    }

    pub fn with_connectivity(
        px_mm: f64,
        min_overlap_px: i32,
        overlap_neighborhood_px: i32,
        connectivity: Connectivity,
    ) -> Self {
        Self::with_candidate_reach(
            px_mm,
            min_overlap_px,
            overlap_neighborhood_px,
            overlap_neighborhood_px,
            connectivity,
        )
    }

    pub fn with_candidate_reach(
        px_mm: f64,
        min_overlap_px: i32,
        overlap_neighborhood_px: i32,
        cantilever_neighborhood_px: i32,
        connectivity: Connectivity,
    ) -> Self {
        Self {
            islands: HashMap::new(),
            next_id: 1,
            px_mm,
            min_overlap_px: min_overlap_px.max(1),
            overlap_neighborhood_px: overlap_neighborhood_px.max(0),
            cantilever_neighborhood_px: cantilever_neighborhood_px.max(0),
            connectivity,
            pending_merges: Vec::new(),
            merge_eval_window: 30,
            grounded_islands: HashSet::new(),
            layer_height_mm: 0.05,
            is_bbox_on_plate: true,
        }
    }

    pub fn with_plate_z(mut self, bbox_min_z: f64, plate_z: f64) -> Self {
        self.is_bbox_on_plate = (bbox_min_z - plate_z).abs() <= self.layer_height_mm + 0.15;
        self
    }

    /// Process a new layer and return island-labeled RLE for that layer.
    pub fn process_layer(
        &mut self,
        layer_index: u32,
        current_labels: &RleLabels,
        current_components: &[ComponentInfo],
        prev_island_labels: Option<&RleLabels>,
        solid_mask: &RleMask,
        candidate_only: bool,
    ) -> RleLabels {
        let width = current_labels.width;
        let height = current_labels.height;

        if candidate_only {
            match prev_island_labels {
                None => self.process_first_layer(
                    layer_index,
                    current_labels,
                    current_components,
                    width,
                    height,
                ),
                Some(prev) => self.process_subsequent_layer_candidates(
                    layer_index,
                    current_labels,
                    current_components,
                    prev,
                    width,
                    height,
                ),
            }
        } else {
            match prev_island_labels {
                None => self.process_first_layer(
                    layer_index,
                    current_labels,
                    current_components,
                    width,
                    height,
                ),
                Some(prev) => self.process_subsequent_layer(
                    layer_index,
                    current_labels,
                    current_components,
                    prev,
                    solid_mask,
                    width,
                    height,
                ),
            }
        }
    }

    fn process_first_layer(
        &mut self,
        layer_index: u32,
        current_labels: &RleLabels,
        current_components: &[ComponentInfo],
        width: i32,
        height: i32,
    ) -> RleLabels {
        let mut comp_to_island: HashMap<i32, IslandId> = HashMap::new();

        for comp in current_components {
            let area_mm2 = comp.area_px as f64 * self.px_mm * self.px_mm;
            let island_id = self.create_new_island(layer_index, area_mm2, Some(comp));
            if layer_index == 0 && self.is_bbox_on_plate {
                self.grounded_islands.insert(island_id);
            }
            comp_to_island.insert(comp.id, island_id);
        }

        self.map_labels_to_islands(current_labels, &comp_to_island, width, height)
    }

    #[allow(clippy::too_many_arguments)]
    fn process_subsequent_layer(
        &mut self,
        layer_index: u32,
        _current_labels: &RleLabels,
        _current_components: &[ComponentInfo],
        prev_island_labels: &RleLabels,
        solid_mask: &RleMask,
        width: i32,
        height: i32,
    ) -> RleLabels {
        // 1. Label connected solid components & snapshot Active islands at layer entry
        let (solid_labels, solid_comps) = rle_label_components(solid_mask, self.connectivity);

        let mut active_at_layer_start: HashSet<IslandId> = self
            .islands
            .iter()
            .filter(|(_, island)| island.status == IslandStatus::Active)
            .map(|(&id, _)| id)
            .collect();

        // 2. Collect initial prev_ids & active_prev_ids without mutating island state
        struct SolidCompInput {
            comp_idx: usize,
            area_mm2: f64,
            prev_ids: HashSet<IslandId>,
            active_prev_ids: HashSet<IslandId>,
        }

        let all_overlaps = Self::count_all_overlapping_labels(
            &solid_comps,
            &solid_labels,
            prev_island_labels,
            self.overlap_neighborhood_px,
            false,
        );
        let mut comp_inputs: Vec<SolidCompInput> = Vec::with_capacity(solid_comps.len());
        for (comp_idx, component) in solid_comps.iter().enumerate() {
            let mut prev_ids: HashSet<IslandId> = HashSet::new();
            for &(id, count) in &all_overlaps[comp_idx] {
                if count >= self.min_overlap_px as u64 {
                    prev_ids.insert(id);
                }
            }

            // Filter for active islands (resolving finalized placeholders / indirect chains)
            let active_prev_ids: HashSet<IslandId> = prev_ids
                .iter()
                .copied()
                .filter(|id| active_at_layer_start.contains(&self.resolve_parent(*id)))
                .collect();

            let area_mm2 = component.area_px as f64 * self.px_mm * self.px_mm;
            comp_inputs.push(SolidCompInput {
                comp_idx,
                area_mm2,
                prev_ids,
                active_prev_ids,
            });
        }

        let mut solid_comp_to_island: HashMap<i32, IslandId> = HashMap::new();
        let mut updated_this_layer: HashSet<IslandId> = HashSet::new();

        // 3. Fixpoint pre-flush: finalize any open PendingMerge whose placeholder participates
        // directly or indirectly in a genuine multi-target merge (resolved.len() >= 2).
        loop {
            let mut to_flush: HashSet<IslandId> = HashSet::new();
            for input in &comp_inputs {
                if input.active_prev_ids.len() >= 2 {
                    let resolved: HashSet<IslandId> = input
                        .active_prev_ids
                        .iter()
                        .map(|&id| self.resolve_parent(id))
                        .collect();
                    if resolved.len() >= 2 {
                        for pending in &self.pending_merges {
                            if resolved.contains(&pending.merged_island_id) {
                                to_flush.insert(pending.merged_island_id);
                            }
                        }
                    }
                }
            }
            if to_flush.is_empty() {
                break;
            }
            let mut i = 0;
            while i < self.pending_merges.len() {
                if to_flush.contains(&self.pending_merges[i].merged_island_id) {
                    let p = self.pending_merges.remove(i);
                    let merged_id = p.merged_island_id;
                    let parent_id = self.finalize_pending_merge(p);
                    if active_at_layer_start.contains(&merged_id) {
                        active_at_layer_start.insert(parent_id);
                    }
                    if updated_this_layer.contains(&merged_id) {
                        updated_this_layer.insert(parent_id);
                    }
                } else {
                    i += 1;
                }
            }
        }

        // 4. Pass 1: create new islands immediately; classify continuations vs merges
        let mut continuations: Vec<(usize, IslandId, f64)> = Vec::new();
        let mut merges: Vec<(usize, HashSet<IslandId>, f64)> = Vec::new();

        for input in &comp_inputs {
            let component = &solid_comps[input.comp_idx];
            if input.active_prev_ids.is_empty() {
                if input.prev_ids.is_empty() {
                    let new_id =
                        self.create_new_island(layer_index, input.area_mm2, Some(component));
                    updated_this_layer.insert(new_id);
                    solid_comp_to_island.insert(component.id, new_id);
                } else {
                    // Overlaps only non-active islands — resolve to parent chain.
                    // Pick the smallest id for determinism (HashSet order is not).
                    let first = *input.prev_ids.iter().min_by_key(|id| id.0).unwrap();
                    let target = self.resolve_parent(first);
                    continuations.push((input.comp_idx, target, input.area_mm2));
                }
            } else {
                let resolved: HashSet<IslandId> = input
                    .active_prev_ids
                    .iter()
                    .map(|&id| self.resolve_parent(id))
                    .collect();
                if resolved.len() == 1 {
                    let target = *resolved.iter().next().unwrap();
                    continuations.push((input.comp_idx, target, input.area_mm2));
                } else {
                    merges.push((input.comp_idx, resolved, input.area_mm2));
                }
            }
        }

        // 5. Pass 2a: execute ALL continuations first
        for (comp_idx, target, area_mm2) in continuations {
            let component = &solid_comps[comp_idx];
            self.update_island(target, layer_index, area_mm2, Some(component));
            updated_this_layer.insert(target);
            solid_comp_to_island.insert(component.id, target);
        }

        // 6. Pass 2b: execute merges (preserving islands updated on this layer)
        for (comp_idx, orig_resolved, area_mm2) in merges {
            let component = &solid_comps[comp_idx];
            let mut resolved: HashSet<IslandId> = orig_resolved
                .iter()
                .map(|&id| self.resolve_parent(id))
                .collect();

            if resolved.len() >= 2 {
                loop {
                    let mut to_flush: HashSet<IslandId> = HashSet::new();
                    for pending in &self.pending_merges {
                        if resolved.contains(&pending.merged_island_id) {
                            to_flush.insert(pending.merged_island_id);
                        }
                    }
                    if to_flush.is_empty() {
                        break;
                    }
                    let mut i = 0;
                    while i < self.pending_merges.len() {
                        if to_flush.contains(&self.pending_merges[i].merged_island_id) {
                            let mut p = self.pending_merges.remove(i);
                            let pre_merge_overlaps = Self::count_all_overlapping_labels(
                                &solid_comps,
                                &solid_labels,
                                &p.pre_merge_labels,
                                self.overlap_neighborhood_px,
                                false,
                            );
                            for overlaps in pre_merge_overlaps {
                                for (id, count) in overlaps {
                                    if p.overlap_counts.contains_key(&id) {
                                        *p.overlap_counts.entry(id).or_insert(0) += count;
                                    }
                                }
                            }
                            let merged_id = p.merged_island_id;
                            let parent_id = self.finalize_pending_merge(p);
                            if updated_this_layer.contains(&merged_id) {
                                updated_this_layer.insert(parent_id);
                            }
                            for mapped in solid_comp_to_island.values_mut() {
                                if *mapped == merged_id {
                                    *mapped = parent_id;
                                }
                            }
                        } else {
                            i += 1;
                        }
                    }
                    resolved = resolved.iter().map(|&id| self.resolve_parent(id)).collect();
                    if resolved.len() < 2 {
                        break;
                    }
                }
            }

            let assigned_id = if resolved.len() == 1 {
                let target = *resolved.iter().next().unwrap();
                self.update_island(target, layer_index, area_mm2, Some(component));
                updated_this_layer.insert(target);
                target
            } else {
                let mut sorted_resolved: Vec<IslandId> = resolved.iter().copied().collect();
                sorted_resolved.sort_by_key(|id| id.0);
                let mut grounded: Vec<IslandId> = Vec::new();
                let mut ungrounded: Vec<IslandId> = Vec::new();
                for id in sorted_resolved {
                    if self.grounded_islands.contains(&id) {
                        grounded.push(id);
                    } else {
                        ungrounded.push(id);
                    }
                }

                if grounded.len() == 1 {
                    let gp = grounded[0];
                    for uid in &ungrounded {
                        if let Some(u) = self.islands.get_mut(uid) {
                            u.parent_id = Some(gp);
                            if !updated_this_layer.contains(uid)
                                && !u.per_layer_area_mm2.contains_key(&layer_index)
                            {
                                u.status = IslandStatus::Complete;
                                if layer_index > 0 {
                                    u.last_layer = layer_index - 1;
                                }
                            }
                        }
                        if let Some(g) = self.islands.get_mut(&gp) {
                            if !g.child_ids.contains(uid) {
                                g.child_ids.push(*uid);
                            }
                        }
                    }
                    self.update_island(gp, layer_index, area_mm2, Some(component));
                    updated_this_layer.insert(gp);
                    gp
                } else if grounded.len() >= 2 {
                    let grounded_set: HashSet<IslandId> = grounded.iter().copied().collect();
                    let merged_id = self.merge_islands(
                        layer_index,
                        &grounded_set,
                        prev_island_labels,
                        area_mm2,
                        Some(component),
                        &updated_this_layer,
                    );
                    self.grounded_islands.insert(merged_id);
                    updated_this_layer.insert(merged_id);
                    for uid in &ungrounded {
                        if let Some(u) = self.islands.get_mut(uid) {
                            u.parent_id = Some(merged_id);
                            if !updated_this_layer.contains(uid)
                                && !u.per_layer_area_mm2.contains_key(&layer_index)
                            {
                                u.status = IslandStatus::Complete;
                                if layer_index > 0 {
                                    u.last_layer = layer_index - 1;
                                }
                            }
                        }
                        if let Some(m) = self.islands.get_mut(&merged_id) {
                            if !m.child_ids.contains(uid) {
                                m.child_ids.push(*uid);
                            }
                        }
                    }
                    merged_id
                } else {
                    let merged_id = self.merge_islands(
                        layer_index,
                        &resolved,
                        prev_island_labels,
                        area_mm2,
                        Some(component),
                        &updated_this_layer,
                    );
                    updated_this_layer.insert(merged_id);
                    merged_id
                }
            };

            solid_comp_to_island.insert(component.id, assigned_id);
        }

        // Track overlaps for pending merges after all component assignments
        self.track_pending_merge_overlaps(&solid_comps, &solid_labels, prev_island_labels);

        // Check and finalize pending merges
        self.evaluate_pending_merges(layer_index);

        self.map_labels_to_islands(&solid_labels, &solid_comp_to_island, width, height)
    }

    fn process_subsequent_layer_candidates(
        &mut self,
        layer_index: u32,
        current_labels: &RleLabels,
        current_components: &[ComponentInfo],
        prev_island_labels: &RleLabels,
        width: i32,
        height: i32,
    ) -> RleLabels {
        if current_components.is_empty() {
            return RleLabels {
                rows: Vec::new(),
                width,
                height,
            };
        }
        let mut comp_to_island: HashMap<i32, IslandId> =
            HashMap::with_capacity(current_components.len());
        let mut continuations: Vec<(IslandId, f64, &ComponentInfo)> = Vec::new();
        let mut merges: Vec<(IslandId, Vec<IslandId>, f64, &ComponentInfo)> = Vec::new();

        let all_overlaps = Self::count_all_overlapping_labels(
            current_components,
            current_labels,
            prev_island_labels,
            self.cantilever_neighborhood_px,
            true,
        );

        for (comp_idx, component) in current_components.iter().enumerate() {
            let area_mm2 = component.area_px as f64 * self.px_mm * self.px_mm;

            if component.is_detached {
                let assigned_id = self.create_new_island(layer_index, area_mm2, Some(component));
                comp_to_island.insert(component.id, assigned_id);
                continue;
            }

            let mut prev_ids: Vec<IslandId> = Vec::new();
            let mut active_prev_ids: Vec<IslandId> = Vec::new();
            let min_overlap = self.min_overlap_px as u64;
            for &(id, count) in &all_overlaps[comp_idx] {
                if count >= min_overlap {
                    prev_ids.push(id);
                    if self
                        .islands
                        .get(&id)
                        .is_some_and(|isl| isl.status == IslandStatus::Active)
                    {
                        active_prev_ids.push(id);
                    }
                }
            }

            if active_prev_ids.is_empty() {
                if !prev_ids.is_empty() {
                    // Overlaps only non-active islands — resolve to parent chain.
                    // Pick the smallest id for determinism.
                    let first = prev_ids.iter().copied().min_by_key(|id| id.0).unwrap();
                    let target = self.resolve_parent(first);
                    comp_to_island.insert(component.id, target);
                    continuations.push((target, area_mm2, component));
                } else {
                    let assigned_id =
                        self.create_new_island(layer_index, area_mm2, Some(component));
                    comp_to_island.insert(component.id, assigned_id);
                }
            } else if active_prev_ids.len() == 1 {
                let target = active_prev_ids[0];
                comp_to_island.insert(component.id, target);
                continuations.push((target, area_mm2, component));
            } else {
                // Direct saddle completion in candidate mode (no PendingMerge placeholders):
                // resolve parents and pick deterministic surviving ancestor min by
                // (first_layer, id.0). Final sibling completion is deferred until after all
                // continuations and merges on this layer have been recorded.
                let mut resolved: Vec<IslandId> = active_prev_ids
                    .iter()
                    .map(|&id| self.resolve_parent(id))
                    .collect();
                resolved.sort_unstable_by_key(|id| id.0);
                resolved.dedup();
                let ancestor = *resolved
                    .iter()
                    .min_by_key(|id| {
                        let first_layer = self.islands.get(id).map_or(u32::MAX, |i| i.first_layer);
                        (first_layer, id.0)
                    })
                    .unwrap();

                comp_to_island.insert(component.id, ancestor);
                merges.push((ancestor, resolved, area_mm2, component));
            }
        }

        let mut updated_this_layer: HashSet<IslandId> = HashSet::new();
        let mut absorbed_this_layer: HashSet<IslandId> = HashSet::new();

        for (target, area_mm2, component) in continuations {
            self.update_island(target, layer_index, area_mm2, Some(component));
            updated_this_layer.insert(target);
        }

        for (ancestor, resolved, area_mm2, component) in merges {
            if resolved.len() > 1 {
                if let Some(island) = self.islands.get_mut(&ancestor) {
                    island.has_saddle_merged = true;
                }
                for &id in &resolved {
                    if id != ancestor {
                        absorbed_this_layer.insert(id);
                    }
                }
            }
            self.update_island(ancestor, layer_index, area_mm2, Some(component));
            updated_this_layer.insert(ancestor);
        }

        for id in absorbed_this_layer {
            if !updated_this_layer.contains(&id) {
                if let Some(island) = self.islands.get_mut(&id) {
                    island.has_saddle_merged = true;
                    island.status = IslandStatus::Complete;
                    island.parent_id = None;
                    if layer_index > 0 {
                        island.last_layer = layer_index - 1;
                    }
                }
            }
        }

        self.map_labels_to_islands(current_labels, &comp_to_island, width, height)
    }

    // -----------------------------------------------------------------------
    // Island lifecycle
    // -----------------------------------------------------------------------

    fn create_new_island(
        &mut self,
        layer: u32,
        area_mm2: f64,
        comp: Option<&ComponentInfo>,
    ) -> IslandId {
        let id = IslandId(self.next_id);
        self.next_id += 1;
        let island = Island::new(id, layer, area_mm2, comp);
        self.islands.insert(id, island);
        id
    }

    fn update_island(
        &mut self,
        id: IslandId,
        layer: u32,
        area_mm2: f64,
        comp: Option<&ComponentInfo>,
    ) {
        if let Some(island) = self.islands.get_mut(&id) {
            island.update(layer, area_mm2, comp);
        }
    }

    fn merge_islands(
        &mut self,
        layer: u32,
        prev_ids: &HashSet<IslandId>,
        prev_island_labels: &RleLabels,
        area_mm2: f64,
        comp: Option<&ComponentInfo>,
        updated_this_layer: &HashSet<IslandId>,
    ) -> IslandId {
        // Deep copy pre-merge labels, remapping any finalized/parented IDs to current roots
        let pre_merge_labels = RleLabels {
            width: prev_island_labels.width,
            height: prev_island_labels.height,
            rows: prev_island_labels
                .rows
                .iter()
                .map(|row| {
                    row.iter()
                        .map(|run| {
                            if run.id > 0 {
                                let resolved = self.resolve_parent(IslandId(run.id as u32));
                                RleLabelRun {
                                    start: run.start,
                                    length: run.length,
                                    id: resolved.0 as i32,
                                }
                            } else {
                                run.clone()
                            }
                        })
                        .collect()
                })
                .collect(),
        };

        // Mark merging islands as complete (unless already updated on this layer)
        for &id in prev_ids {
            if updated_this_layer.contains(&id) {
                continue;
            }
            if let Some(island) = self.islands.get_mut(&id) {
                if island.per_layer_area_mm2.contains_key(&layer) {
                    continue;
                }
                island.status = IslandStatus::Complete;
                if layer > 0 {
                    island.last_layer = layer - 1;
                }
            }
        }

        // Create merged placeholder
        let merged_id = self.create_new_island(layer, area_mm2, comp);
        if let Some(island) = self.islands.get_mut(&merged_id) {
            island.is_merged_placeholder = true;
        }

        let mut overlap_counts = HashMap::new();
        for &id in prev_ids {
            overlap_counts.insert(id, 0);
        }

        self.pending_merges.push(PendingMerge {
            merge_layer: layer,
            // Sort for deterministic iteration (child_ids order, parent selection).
            candidate_ids: {
                let mut ids: Vec<IslandId> = prev_ids.iter().copied().collect();
                ids.sort_by_key(|id| id.0);
                ids
            },
            merged_island_id: merged_id,
            overlap_counts,
            pre_merge_labels,
        });

        merged_id
    }

    fn finalize_pending_merge(&mut self, pending: PendingMerge) -> IslandId {
        // Determine parent = non-placeholder candidate with highest overlap count.
        // Ties break deterministically by smallest id.0.
        let mut resolved_counts: HashMap<IslandId, u64> = HashMap::new();
        for (&raw_id, &count) in &pending.overlap_counts {
            let resolved = self.resolve_parent(raw_id);
            let is_placeholder = self
                .islands
                .get(&resolved)
                .is_none_or(|i| i.is_merged_placeholder);
            if !is_placeholder {
                *resolved_counts.entry(resolved).or_insert(0) += count;
            }
        }

        let has_grounded = resolved_counts
            .keys()
            .any(|id| self.grounded_islands.contains(id));

        let parent_id = resolved_counts
            .iter()
            .filter(|(id, _)| !has_grounded || self.grounded_islands.contains(id))
            .max_by(|(id_a, count_a), (id_b, count_b)| {
                count_a.cmp(count_b).then_with(|| id_b.0.cmp(&id_a.0))
            })
            .map(|(&id, _)| id)
            .unwrap_or_else(|| {
                pending
                    .candidate_ids
                    .iter()
                    .map(|&cid| self.resolve_parent(cid))
                    .find(|id| {
                        self.islands
                            .get(id)
                            .is_some_and(|i| !i.is_merged_placeholder)
                    })
                    .unwrap_or(IslandId(0))
            });

        // Set parent on non-parent candidates
        for &candidate_id in &pending.candidate_ids {
            if candidate_id != parent_id {
                if let Some(child) = self.islands.get_mut(&candidate_id) {
                    child.parent_id = Some(parent_id);
                }
            }
        }

        // Reparent any existing islands whose parent was the merged placeholder
        for island in self.islands.values_mut() {
            if island.parent_id == Some(pending.merged_island_id) && island.id != parent_id {
                island.parent_id = Some(parent_id);
            }
        }

        // Read merged active state BEFORE completing the placeholder
        let merged_was_active =
            if let Some(merged) = self.islands.get_mut(&pending.merged_island_id) {
                let was_active = merged.status == IslandStatus::Active;
                merged.parent_id = Some(parent_id);
                merged.status = IslandStatus::Complete;
                was_active
            } else {
                false
            };

        // Merge data into parent
        let merged_data = self.islands.get(&pending.merged_island_id).cloned();

        if let (Some(parent), Some(merged)) =
            (self.islands.get_mut(&parent_id), merged_data.as_ref())
        {
            for &candidate_id in &pending.candidate_ids {
                if candidate_id != parent_id && !parent.child_ids.contains(&candidate_id) {
                    parent.child_ids.push(candidate_id);
                }
            }
            if !parent.child_ids.contains(&pending.merged_island_id) {
                parent.child_ids.push(pending.merged_island_id);
            }
            for &child_id in &merged.child_ids {
                if child_id != parent_id && !parent.child_ids.contains(&child_id) {
                    parent.child_ids.push(child_id);
                }
            }

            let prev_parent_last_layer = parent.last_layer;
            parent.last_layer = parent.last_layer.max(merged.last_layer);
            parent.status = if merged_was_active || parent.status == IslandStatus::Active {
                IslandStatus::Active
            } else {
                IslandStatus::Complete
            };

            for (&layer, &area_mm2) in &merged.per_layer_area_mm2 {
                parent.last_layer = parent.last_layer.max(layer);
                let entry = parent.per_layer_area_mm2.entry(layer).or_insert(0.0);
                *entry += area_mm2;
                let layer_area = *entry;
                parent.total_area_mm2 += area_mm2;
                if parent.max_area_mm2.is_none_or(|m| layer_area > m) {
                    parent.max_area_mm2 = Some(layer_area);
                    parent.max_area_layer = Some(layer);
                }
            }

            if merged.centroid_count > 0 {
                parent.centroid_sum_x += merged.centroid_sum_x;
                parent.centroid_sum_y += merged.centroid_sum_y;
                parent.centroid_sum_z += merged.centroid_sum_z;
                parent.centroid_count += merged.centroid_count;
            }

            if merged.last_layer >= prev_parent_last_layer {
                if let Some(ref llc) = merged.last_layer_centroid {
                    parent.last_layer_centroid = Some(*llc);
                }
            }
        }

        if self.grounded_islands.contains(&pending.merged_island_id)
            || pending
                .candidate_ids
                .iter()
                .any(|cid| self.grounded_islands.contains(cid))
        {
            self.grounded_islands.insert(parent_id);
        }

        parent_id
    }

    fn evaluate_pending_merges(&mut self, current_layer: u32) {
        let mut i = 0;
        while i < self.pending_merges.len() {
            if current_layer.saturating_sub(self.pending_merges[i].merge_layer)
                >= self.merge_eval_window
            {
                let pending = self.pending_merges.remove(i);
                self.finalize_pending_merge(pending);
            } else {
                i += 1;
            }
        }
    }

    // -----------------------------------------------------------------------
    // Overlap detection
    // -----------------------------------------------------------------------

    /// Count overlapping previous-layer island pixels within a Euclidean L2
    /// disk of radius `neighborhood` for every non-skipped component in one
    /// pass over `solid_labels` using monotonic per-row cursors on
    /// `prev_island_labels`.
    fn count_all_overlapping_labels(
        components: &[ComponentInfo],
        solid_labels: &RleLabels,
        prev_island_labels: &RleLabels,
        neighborhood: i32,
        skip_detached: bool,
    ) -> Vec<Vec<(IslandId, u64)>> {
        let mut per_comp: Vec<Vec<(IslandId, u64)>> = vec![Vec::new(); components.len()];
        if components.is_empty()
            || neighborhood < 0
            || solid_labels.height <= 0
            || solid_labels.rows.is_empty()
            || prev_island_labels.height <= 0
            || prev_island_labels.rows.is_empty()
        {
            return per_comp;
        }
        let max_id = components.iter().map(|c| c.id).max().unwrap_or(0);
        let dense_ok = max_id >= 0
            && (max_id as usize) <= components.len().saturating_mul(2).saturating_add(64);
        let mut dense_slot: Vec<usize> = if dense_ok {
            vec![usize::MAX; max_id as usize + 1]
        } else {
            Vec::new()
        };
        let mut sparse_slot: HashMap<i32, usize> = if dense_ok {
            HashMap::new()
        } else {
            HashMap::with_capacity(components.len())
        };
        let mut any_wanted = false;
        for (idx, comp) in components.iter().enumerate() {
            if skip_detached && comp.is_detached {
                continue;
            }
            if comp.id <= 0 {
                continue;
            }
            any_wanted = true;
            if dense_ok {
                dense_slot[comp.id as usize] = idx;
            } else {
                sparse_slot.insert(comp.id, idx);
            }
        }
        if !any_wanted {
            return per_comp;
        }

        let r = neighborhood.max(0);
        let rr = r as i64;
        let height = solid_labels.height.min(solid_labels.rows.len() as i32);
        let prev_height = prev_island_labels
            .height
            .min(prev_island_labels.rows.len() as i32);

        let dx_by_abs_dy: Vec<i32> = (0..=r)
            .map(|dy| {
                ((rr * rr - (dy as i64) * (dy as i64)) as f64)
                    .sqrt()
                    .floor() as i32
            })
            .collect();
        let mut cursors: Vec<usize> = Vec::with_capacity((2 * r + 1) as usize);

        for y in 0..height {
            let solid_row = &solid_labels.rows[y as usize];
            if solid_row.is_empty() {
                continue;
            }
            let y_start = y.saturating_sub(r).max(0);
            let y_end = y.saturating_add(r).min(prev_height - 1);
            if y_end < y_start {
                continue;
            }
            let span_rows = (y_end - y_start + 1) as usize;
            cursors.clear();
            cursors.resize(span_rows, 0);

            for run in solid_row {
                if run.id <= 0 {
                    continue;
                }
                let slot = if dense_ok {
                    let uid = run.id as usize;
                    if uid < dense_slot.len() {
                        dense_slot[uid]
                    } else {
                        usize::MAX
                    }
                } else {
                    sparse_slot.get(&run.id).copied().unwrap_or(usize::MAX)
                };
                if slot == usize::MAX {
                    continue;
                }

                let start = run.start;
                let end = start + run.length;
                let out = &mut per_comp[slot];

                for py in y_start..=y_end {
                    let p_row = &prev_island_labels.rows[py as usize];
                    if p_row.is_empty() {
                        continue;
                    }
                    let dy = (py - y).unsigned_abs() as usize;
                    let dx = dx_by_abs_dy[dy];
                    let search_start = start.saturating_sub(dx);
                    let search_end = end.saturating_add(dx);

                    let cursor = &mut cursors[(py - y_start) as usize];
                    while *cursor < p_row.len()
                        && p_row[*cursor].start + p_row[*cursor].length <= search_start
                    {
                        *cursor += 1;
                    }
                    let mut pi = *cursor;
                    while pi < p_row.len() {
                        let p_run = &p_row[pi];
                        let p_start = p_run.start;
                        if p_start >= search_end {
                            break;
                        }
                        let p_end = p_start + p_run.length;
                        let p_id = p_run.id;
                        if p_id > 0 {
                            let overlap_start = search_start.max(p_start);
                            let overlap_end = search_end.min(p_end);
                            if overlap_start < overlap_end {
                                let overlap_px = (overlap_end - overlap_start) as u64;
                                let pid = IslandId(p_id as u32);
                                if let Some(entry) = out.iter_mut().find(|(eid, _)| *eid == pid) {
                                    entry.1 += overlap_px;
                                } else {
                                    out.push((pid, overlap_px));
                                }
                            }
                        }
                        pi += 1;
                    }
                }
            }
        }

        per_comp
    }

    fn track_pending_merge_overlaps(
        &mut self,
        solid_comps: &[ComponentInfo],
        solid_labels: &RleLabels,
        _prev_island_labels: &RleLabels,
    ) {
        if self.pending_merges.is_empty() || solid_comps.is_empty() {
            return;
        }

        let neighborhood = self.overlap_neighborhood_px;
        type OverlapUpdates = Vec<(usize, Vec<Vec<(IslandId, u64)>>)>;
        let updates: OverlapUpdates = self
            .pending_merges
            .iter()
            .enumerate()
            .map(|(i, pending)| {
                let overlaps = Self::count_all_overlapping_labels(
                    solid_comps,
                    solid_labels,
                    &pending.pre_merge_labels,
                    neighborhood,
                    false,
                );
                (i, overlaps)
            })
            .collect();

        for (i, per_comp_overlaps) in updates {
            let pending = &mut self.pending_merges[i];
            for overlaps in per_comp_overlaps {
                for (id, count) in overlaps {
                    if pending.overlap_counts.contains_key(&id) {
                        *pending.overlap_counts.entry(id).or_insert(0) += count;
                    }
                }
            }
        }
    }

    // -----------------------------------------------------------------------
    // Parent resolution
    // -----------------------------------------------------------------------

    fn resolve_parent(&self, start_id: IslandId) -> IslandId {
        let mut current = start_id;
        for _ in 0..16 {
            match self.islands.get(&current).and_then(|i| i.parent_id) {
                Some(parent) => current = parent,
                None => return current,
            }
        }
        let mut visited = HashSet::new();
        visited.insert(start_id);
        loop {
            if !visited.insert(current) {
                break;
            }
            match self.islands.get(&current).and_then(|i| i.parent_id) {
                Some(parent) => current = parent,
                None => break,
            }
        }
        current
    }

    // -----------------------------------------------------------------------
    // Label mapping
    // -----------------------------------------------------------------------

    fn map_labels_to_islands(
        &self,
        source_labels: &RleLabels,
        comp_to_island: &HashMap<i32, IslandId>,
        width: i32,
        height: i32,
    ) -> RleLabels {
        if comp_to_island.is_empty() || source_labels.rows.is_empty() {
            return RleLabels {
                rows: Vec::new(),
                width,
                height,
            };
        }
        let max_id = comp_to_island
            .keys()
            .copied()
            .filter(|&k| k >= 0)
            .max()
            .unwrap_or(0);
        let use_dense =
            (max_id as usize) <= comp_to_island.len().saturating_mul(2).saturating_add(64);
        let dense_map: Vec<i32> = if use_dense {
            let mut tbl = vec![0i32; max_id as usize + 1];
            for (&cid, &iid) in comp_to_island {
                if cid >= 0 && iid.0 > 0 {
                    tbl[cid as usize] = iid.0 as i32;
                }
            }
            tbl
        } else {
            Vec::new()
        };

        let row_limit = (height.max(0) as usize).min(source_labels.rows.len());
        let mut rows = Vec::with_capacity(row_limit);
        for y in 0..row_limit {
            let row = &source_labels.rows[y];
            if row.is_empty() {
                rows.push(Vec::new());
                continue;
            }
            let mut new_row = Vec::with_capacity(row.len());
            for run in row {
                let mapped_id = if use_dense {
                    let uid = run.id as usize;
                    if run.id >= 0 && uid < dense_map.len() {
                        dense_map[uid]
                    } else {
                        0
                    }
                } else {
                    comp_to_island.get(&run.id).map_or(0, |iid| iid.0 as i32)
                };
                if mapped_id > 0 {
                    new_row.push(RleLabelRun {
                        start: run.start,
                        length: run.length,
                        id: mapped_id,
                    });
                }
            }
            rows.push(new_row);
        }
        RleLabels {
            rows,
            width,
            height,
        }
    }

    // -----------------------------------------------------------------------
    // Public accessors
    // -----------------------------------------------------------------------

    /// Compute final centroids and return all islands.
    pub fn get_islands(&mut self) -> Vec<Island> {
        for island in self.islands.values_mut() {
            island.compute_centroid();
        }
        self.islands.values().cloned().collect()
    }

    pub fn finalize_islands(&mut self, _final_layer: u32) {
        let pending = std::mem::take(&mut self.pending_merges);
        for p in pending {
            self.finalize_pending_merge(p);
        }
    }
}

// ---------------------------------------------------------------------------
// SolidBranchTracker Sidecar — O(1)-slice-RAM RLE Reeb graph over solid_mask
// ---------------------------------------------------------------------------

struct ActiveSliceRecord {
    env: SubVolumeSliceEnvelope,
    i_xx_mm4: f64,
    i_yy_mm4: f64,
    mu_xy_world_mm4: f64,
    major_axis_xy: [f64; 2],
}

struct ActiveSolidBranch {
    id_num: u32,
    id: String,
    birth_layer: u32,
    z_birth_mm: f64,
    c_birth_xy: [f64; 2],
    grounded: bool,
    bottom_anchored: bool,
    split_from_parent: bool,
    parent_branch_id: Option<String>,
    vol_mm3: f64,
    slices: Vec<ActiveSliceRecord>,
    bulk_streak: u32,
    jump_slice_idx: Option<usize>,
    jump_layer: Option<u32>,
}

struct PrevBranchItem {
    branch_idx: usize,
    area_mm2: f64,
    c_xy: [f64; 2],
    major_axis_xy: [f64; 2],
    weak_axis_xy: [f64; 2],
    half_major_mm: f64,
    half_minor_mm: f64,
}

struct PrevBranchSlice {
    layer: u32,
    z_mm: f64,
    labels: RleLabels,
    items: Vec<PrevBranchItem>,
}

/// Sidecar Reeb-graph tracker running over `solid_mask` at ~0.25 mm Z-stride.
/// Holds only the previous sampled slice (`O(1)` slice RAM) and emits
/// `SubVolumeBranch` records without altering `IslandTracker` output.
pub struct SolidBranchTracker {
    grid: GridRef,
    layer_height_mm: f64,
    bbox_min_z: f64,
    plate_z: f64,
    connectivity: Connectivity,
    num_layers: u32,
    stride: u32,
    next_branch_id: u32,
    active: Vec<Option<ActiveSolidBranch>>,
    prev: Option<PrevBranchSlice>,
    mid_mask: Option<(u32, RleMask)>,
    finished: Vec<SubVolumeBranch>,
}

impl SolidBranchTracker {
    pub fn new(
        grid: GridRef,
        layer_height_mm: f64,
        bbox_min_z: f64,
        connectivity: Connectivity,
        num_layers: u32,
    ) -> Self {
        let stride = if layer_height_mm > 0.0 && layer_height_mm.is_finite() {
            ((0.25 / layer_height_mm).round() as u32).max(1)
        } else {
            1
        };
        Self {
            grid,
            layer_height_mm,
            bbox_min_z,
            plate_z: 0.0,
            connectivity,
            num_layers,
            stride,
            next_branch_id: 1,
            active: Vec::new(),
            prev: None,
            mid_mask: None,
            finished: Vec::new(),
        }
    }

    pub fn with_plate_z(mut self, plate_z: f64) -> Self {
        self.plate_z = plate_z;
        self
    }

    #[inline]
    fn is_layer_on_plate(&self, layer: u32) -> bool {
        layer == 0 && (self.bbox_min_z - self.plate_z).abs() <= self.layer_height_mm + 0.15
    }

    #[inline]
    pub fn should_sample(&self, layer: u32) -> bool {
        if self.num_layers == 0 {
            return false;
        }
        layer == 0 || layer + 1 == self.num_layers || layer.is_multiple_of(self.stride)
    }

    #[inline]
    fn sample_z_mm(&self, layer: u32) -> f64 {
        self.bbox_min_z + (layer as f64 + 1.0) * self.layer_height_mm + 1e-6
    }

    pub fn process_layer(&mut self, layer: u32, solid_mask: &RleMask) {
        if !self.should_sample(layer) {
            if let Some(prev_s) = &self.prev {
                if layer == prev_s.layer + (self.stride / 2).max(1) {
                    self.mid_mask = Some((layer, solid_mask.clone()));
                }
            }
            return;
        }
        let mid_mask = self.mid_mask.take();
        let z_curr = self.sample_z_mm(layer);
        let (curr_labels, _curr_comps, curr_moments) =
            compute_mask_component_moments(solid_mask, &self.grid, self.connectivity);

        let Some(prev_state) = self.prev.take() else {
            let items = self.spawn_all_unlinked(layer, z_curr, &curr_moments);
            self.prev = Some(PrevBranchSlice {
                layer,
                z_mm: z_curr,
                labels: curr_labels,
                items,
            });
            return;
        };

        if prev_state.items.is_empty() || curr_moments.is_empty() {
            for item in &prev_state.items {
                self.finalize_branch_idx(item.branch_idx, prev_state.z_mm, false);
            }
            let items = self.spawn_all_unlinked(layer, z_curr, &curr_moments);
            self.prev = Some(PrevBranchSlice {
                layer,
                z_mm: z_curr,
                labels: curr_labels,
                items,
            });
            return;
        }

        let prev_count = prev_state.items.len();
        let curr_count = curr_moments.len();
        let px2 = self.grid.px_mm * self.grid.px_mm;

        // Step 1: Direct RLE XY run overlap across previous and current sampled slices
        let overlap_map = count_component_pair_overlaps(&prev_state.labels, &curr_labels);
        let mut outgoing: Vec<Vec<(usize, f64)>> = vec![Vec::new(); prev_count];
        let mut p_claimed_direct = vec![false; prev_count];
        let mut c_claimed_direct = vec![false; curr_count];
        for ((p_idx, c_idx), ov_px) in overlap_map {
            if p_idx < prev_count && c_idx < curr_count && ov_px > 0 {
                outgoing[p_idx].push((c_idx, ov_px as f64 * px2));
                p_claimed_direct[p_idx] = true;
                c_claimed_direct[c_idx] = true;
            }
        }
        for edges in &mut outgoing {
            edges.sort_unstable_by_key(|&(c_idx, _)| c_idx);
        }

        // Step 2: Proximity fallback ONLY for unmatched parents & unmatched children
        // (never stealing any component already claimed by direct overlap)
        let dz_eff = (layer.saturating_sub(prev_state.layer)) as f64 * self.layer_height_mm;
        let r_link = dz_eff * 68_f64.to_radians().tan() + 0.15;
        let unmatched_p: Vec<usize> = (0..prev_count).filter(|&i| !p_claimed_direct[i]).collect();
        let unmatched_c: Vec<usize> = (0..curr_count).filter(|&i| !c_claimed_direct[i]).collect();

        if !unmatched_p.is_empty() && !unmatched_c.is_empty() {
            let check_mid = dz_eff > 2.0 * self.grid.px_mm;
            let active_mid_mask = mid_mask
                .as_ref()
                .filter(|(ml, _)| *ml > prev_state.layer && *ml < layer)
                .map(|(_, m)| m);
            let mid_ok = |pm: &PrevBranchItem, cm: &ComponentMoments| -> bool {
                if !check_mid {
                    return true;
                }
                let Some(mm) = active_mid_mask else {
                    return true;
                };
                let mx = 0.5 * (pm.c_xy[0] + cm.c_xy[0]);
                let my = 0.5 * (pm.c_xy[1] + cm.c_xy[1]);
                mask_has_solid_near(mm, &self.grid, mx, my, 2)
            };

            let mut prox_edges: Vec<(usize, usize)> = Vec::new();
            for &c_idx in &unmatched_c {
                let cm = &curr_moments[c_idx];
                let mut best: Option<(f64, f64, usize)> = None;
                for &p_idx in &unmatched_p {
                    let pm = &prev_state.items[p_idx];
                    let (obb_d, cent_d) = obb_proximity(pm, cm, r_link);
                    if obb_d <= r_link && mid_ok(pm, cm) {
                        let cand = (obb_d, cent_d, p_idx);
                        if best.is_none_or(|b| cmp_prox(cand, b).is_lt()) {
                            best = Some(cand);
                        }
                    }
                }
                if let Some((_, _, p_idx)) = best {
                    prox_edges.push((p_idx, c_idx));
                }
            }
            for &p_idx in &unmatched_p {
                let pm = &prev_state.items[p_idx];
                let mut best: Option<(f64, f64, usize)> = None;
                for &c_idx in &unmatched_c {
                    let cm = &curr_moments[c_idx];
                    let (obb_d, cent_d) = obb_proximity(pm, cm, r_link);
                    if obb_d <= r_link && mid_ok(pm, cm) {
                        let cand = (obb_d, cent_d, c_idx);
                        if best.is_none_or(|b| cmp_prox(cand, b).is_lt()) {
                            best = Some(cand);
                        }
                    }
                }
                if let Some((_, _, c_idx)) = best {
                    prox_edges.push((p_idx, c_idx));
                }
            }
            prox_edges.sort_unstable();
            prox_edges.dedup();
            for (p_idx, c_idx) in prox_edges {
                if !outgoing[p_idx].iter().any(|&(c, _)| c == c_idx) {
                    outgoing[p_idx].push((c_idx, 0.0));
                }
            }
        }

        // Step 3: Resolve 1 -> k splits per parent
        let mut continuing_child: Vec<Option<usize>> = vec![None; prev_count];
        let mut c_split_origin = vec![false; curr_count];
        for p_idx in 0..prev_count {
            let edges = &outgoing[p_idx];
            if edges.len() == 1 {
                continuing_child[p_idx] = Some(edges[0].0);
            } else if edges.len() >= 2 {
                let parent_area = prev_state.items[p_idx].area_mm2;
                let mut ranked: Vec<(usize, f64, f64)> = edges
                    .iter()
                    .map(|&(c_idx, ov_mm2)| {
                        let c_area = curr_moments[c_idx].area_mm2;
                        let score = if ov_mm2 > 0.0 { ov_mm2 } else { c_area };
                        (c_idx, score, c_area)
                    })
                    .collect();
                ranked.sort_by(|a, b| {
                    b.1.total_cmp(&a.1)
                        .then_with(|| b.2.total_cmp(&a.2))
                        .then_with(|| a.0.cmp(&b.0))
                });
                let (best_c, best_score, _) = ranked[0];
                let second_score = ranked[1].1;
                let unique_best = (best_score - second_score) > 1e-9 * best_score.max(1e-12);
                let meets_ratio = best_score >= 0.35 * parent_area;
                if unique_best && meets_ratio {
                    continuing_child[p_idx] = Some(best_c);
                    for &(other_c, _, _) in &ranked[1..] {
                        c_split_origin[other_c] = true;
                    }
                } else {
                    for &(c_idx, _, _) in &ranked {
                        c_split_origin[c_idx] = true;
                    }
                }
            }
        }

        // Step 4: Group continuations by child -> 0->1, 1->1, k->1 / 1->2->1
        let mut incoming_parents: Vec<Vec<usize>> = vec![Vec::new(); curr_count];
        for (p_idx, opt_c) in continuing_child.iter().enumerate() {
            if let Some(c_idx) = *opt_c {
                incoming_parents[c_idx].push(p_idx);
            }
        }
        let prev_branch_ids: Vec<String> = prev_state
            .items
            .iter()
            .map(|item| {
                self.active[item.branch_idx]
                    .as_ref()
                    .map(|b| b.id.clone())
                    .unwrap_or_default()
            })
            .collect();

        let mut next_items = Vec::with_capacity(curr_count);
        for c_idx in 0..curr_count {
            let cm = &curr_moments[c_idx];
            let parents = &incoming_parents[c_idx];
            let slice_rec = moment_to_slice_record(cm, z_curr);

            let branch_idx = if parents.is_empty() {
                let (grounded, bottom_anchored, split_from_parent, parent_branch_id) =
                    if c_split_origin[c_idx] {
                        let mut best_parent: Option<(f64, f64, usize)> = None;
                        for (p_idx, (p_item, p_outgoing)) in prev_state
                            .items
                            .iter()
                            .take(prev_count)
                            .zip(outgoing.iter())
                            .enumerate()
                        {
                            if let Some(&(_, ov_mm2)) =
                                p_outgoing.iter().find(|&&(c, _)| c == c_idx)
                            {
                                let p_area = p_item.area_mm2;
                                let score = if ov_mm2 > 0.0 { ov_mm2 } else { p_area };
                                let better = best_parent.is_none_or(|(bs, ba, bp)| {
                                    score
                                        .total_cmp(&bs)
                                        .then_with(|| p_area.total_cmp(&ba))
                                        .then_with(|| bp.cmp(&p_idx))
                                        .is_gt()
                                });
                                if better {
                                    best_parent = Some((score, p_area, p_idx));
                                }
                            }
                        }
                        let pid = best_parent
                            .map(|(_, _, p_idx)| prev_branch_ids[p_idx].clone())
                            .filter(|s| !s.is_empty());
                        (false, true, true, pid)
                    } else {
                        let on_plate = self.is_layer_on_plate(layer);
                        (on_plate, on_plate, false, None)
                    };
                self.spawn_branch(
                    layer,
                    z_curr,
                    slice_rec,
                    grounded,
                    bottom_anchored,
                    split_from_parent,
                    parent_branch_id,
                )
            } else if parents.len() == 1 {
                let p_idx = parents[0];
                let b_idx = prev_state.items[p_idx].branch_idx;
                self.extend_branch(b_idx, layer, slice_rec);
                b_idx
            } else {
                // k -> 1 merge: grounded, bulk dominance, axial continuation cost & tie-breakers
                let env_is_bulk = slice_is_bulk(&slice_rec.env);
                let mut dom_p = parents[0];
                for &cand_p in &parents[1..] {
                    let ba = self.active[prev_state.items[dom_p].branch_idx]
                        .as_ref()
                        .expect("active branch present");
                    let bb = self.active[prev_state.items[cand_p].branch_idx]
                        .as_ref()
                        .expect("active branch present");
                    if compare_merge_dominance(bb, ba, &slice_rec.env, env_is_bulk, z_curr).is_gt()
                    {
                        dom_p = cand_p;
                    }
                }
                let dom_b_idx = prev_state.items[dom_p].branch_idx;
                self.extend_branch(dom_b_idx, layer, slice_rec);

                for &minor_p in parents {
                    if minor_p != dom_p {
                        let minor_b_idx = prev_state.items[minor_p].branch_idx;
                        self.finalize_branch_idx(minor_b_idx, z_curr, true);
                    }
                }
                dom_b_idx
            };

            next_items.push(prev_item_from_moment(branch_idx, cm));
        }

        // Step 5: Finalize any unmatched/non-continuing parent branches (1->0 / symmetric split end)
        for (p_idx, continuing) in continuing_child.iter().enumerate().take(prev_count) {
            if continuing.is_none() {
                let b_idx = prev_state.items[p_idx].branch_idx;
                self.finalize_branch_idx(b_idx, prev_state.z_mm, false);
            }
        }

        self.prev = Some(PrevBranchSlice {
            layer,
            z_mm: z_curr,
            labels: curr_labels,
            items: next_items,
        });
    }

    pub fn finalize(mut self) -> Vec<SubVolumeBranch> {
        if let Some(prev_state) = self.prev.take() {
            for item in &prev_state.items {
                self.finalize_branch_idx(item.branch_idx, prev_state.z_mm, false);
            }
        }
        for slot in (0..self.active.len()).collect::<Vec<_>>() {
            if self.active[slot].is_some() {
                let z_last = self.active[slot]
                    .as_ref()
                    .and_then(|b| b.slices.last().map(|s| s.env.z_mm))
                    .unwrap_or(self.bbox_min_z);
                self.finalize_branch_idx(slot, z_last, false);
            }
        }

        let mut out: Vec<SubVolumeBranch> = self
            .finished
            .into_iter()
            .filter(|b| {
                (b.h_span_mm >= 3.5 && b.vol_mm3 >= 0.8)
                    || (b.arc_length_mm >= 3.0
                        && b.thickness_minor_mm >= 0.20
                        && (b.arc_length_mm / b.thickness_minor_mm.max(1e-3)) >= 6.0
                        && b.vol_mm3 >= 0.12)
            })
            .collect();
        out.sort_by(|a, b| {
            a.z_birth_mm
                .total_cmp(&b.z_birth_mm)
                .then_with(|| a.c_birth_xy[0].total_cmp(&b.c_birth_xy[0]))
                .then_with(|| a.c_birth_xy[1].total_cmp(&b.c_birth_xy[1]))
                .then_with(|| a.id.cmp(&b.id))
        });
        out
    }

    fn spawn_all_unlinked(
        &mut self,
        layer: u32,
        z_curr: f64,
        moments: &[ComponentMoments],
    ) -> Vec<PrevBranchItem> {
        let on_plate = self.is_layer_on_plate(layer);
        let mut items = Vec::with_capacity(moments.len());
        for cm in moments {
            let slice_rec = moment_to_slice_record(cm, z_curr);
            let b_idx =
                self.spawn_branch(layer, z_curr, slice_rec, on_plate, on_plate, false, None);
            items.push(prev_item_from_moment(b_idx, cm));
        }
        items
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_branch(
        &mut self,
        layer: u32,
        z_curr: f64,
        first_slice: ActiveSliceRecord,
        grounded: bool,
        bottom_anchored: bool,
        split_from_parent: bool,
        parent_branch_id: Option<String>,
    ) -> usize {
        let id_num = self.next_branch_id;
        self.next_branch_id += 1;
        let idx = self.active.len();
        self.active.push(Some(ActiveSolidBranch {
            id_num,
            id: format!("svb_{id_num}"),
            birth_layer: layer,
            z_birth_mm: z_curr,
            c_birth_xy: first_slice.env.c_xy,
            grounded,
            bottom_anchored,
            split_from_parent,
            parent_branch_id,
            vol_mm3: 0.0,
            slices: vec![first_slice],
            bulk_streak: 0,
            jump_slice_idx: None,
            jump_layer: None,
        }));
        idx
    }

    fn extend_branch(&mut self, branch_idx: usize, layer: u32, curr_slice: ActiveSliceRecord) {
        let sample_dz_mm = (self.stride as f64 * self.layer_height_mm).max(1e-6);
        let needed_streak = (0.60 / sample_dz_mm).ceil().max(2.0) as u32;

        let mut checkpoint_prefix: Option<(ActiveSolidBranch, f64)> = None;
        if let Some(branch) = self.active.get_mut(branch_idx).and_then(|s| s.as_mut()) {
            let mut jump_cond = false;
            if !branch.grounded && !branch.slices.is_empty() {
                let prefix_end = branch.jump_slice_idx.unwrap_or(branch.slices.len());
                if prefix_end >= 1 {
                    let prefix = &branch.slices[..prefix_end];
                    let z_jump = branch
                        .slices
                        .get(prefix_end)
                        .map(|s| s.env.z_mm)
                        .unwrap_or(curr_slice.env.z_mm);
                    let prefix_z_span = (z_jump - prefix[0].env.z_mm).max(0.0);
                    let pre_jump_minor_p50 =
                        2.0 * percentile_of(prefix.iter().map(|s| s.env.half_minor_mm), 0.50);
                    let pre_jump_area_p50 =
                        percentile_of(prefix.iter().map(|s| s.env.area_mm2), 0.50);
                    if prefix_z_span >= 2.5
                        && pre_jump_minor_p50 < 3.8
                        && curr_slice.env.area_mm2 >= 4.0 * pre_jump_area_p50
                        && 2.0 * curr_slice.env.half_minor_mm >= 4.5
                    {
                        jump_cond = true;
                        if branch.jump_slice_idx.is_none() {
                            branch.jump_slice_idx = Some(branch.slices.len());
                            branch.jump_layer = Some(layer);
                        }
                        branch.bulk_streak += 1;
                    }
                }
            }
            if !jump_cond {
                branch.bulk_streak = 0;
                branch.jump_slice_idx = None;
                branch.jump_layer = None;
            }

            if let Some(prev) = branch.slices.last() {
                let dz = (curr_slice.env.z_mm - prev.env.z_mm).max(0.0);
                branch.vol_mm3 += 0.5 * (prev.env.area_mm2 + curr_slice.env.area_mm2) * dz;
            }
            branch.slices.push(curr_slice);

            if jump_cond && branch.bulk_streak >= needed_streak {
                if let Some(jump_idx) = branch.jump_slice_idx {
                    if jump_idx > 0 && jump_idx < branch.slices.len() {
                        let tail_slices = branch.slices.split_off(jump_idx);
                        let z_merge = tail_slices[0].env.z_mm;
                        let prefix_vol = trapezoidal_volume(&branch.slices);
                        let tail_vol = trapezoidal_volume(&tail_slices);
                        let new_id_num = self.next_branch_id;
                        self.next_branch_id += 1;
                        let tail_branch = ActiveSolidBranch {
                            id_num: new_id_num,
                            id: format!("svb_{new_id_num}"),
                            birth_layer: branch.jump_layer.unwrap_or(layer),
                            z_birth_mm: tail_slices[0].env.z_mm,
                            c_birth_xy: tail_slices[0].env.c_xy,
                            grounded: false,
                            bottom_anchored: true,
                            split_from_parent: false,
                            parent_branch_id: None,
                            vol_mm3: tail_vol,
                            slices: tail_slices,
                            bulk_streak: 0,
                            jump_slice_idx: None,
                            jump_layer: None,
                        };
                        branch.vol_mm3 = prefix_vol;
                        branch.bulk_streak = 0;
                        branch.jump_slice_idx = None;
                        branch.jump_layer = None;
                        let prefix_branch = std::mem::replace(branch, tail_branch);
                        checkpoint_prefix = Some((prefix_branch, z_merge));
                    }
                }
            }
        }

        if let Some((prefix_branch, z_merge)) = checkpoint_prefix {
            self.finalize_active_branch(prefix_branch, z_merge, true);
        }
    }

    fn finalize_branch_idx(&mut self, branch_idx: usize, z_merge_mm: f64, merged_into_root: bool) {
        let Some(branch) = self.active.get_mut(branch_idx).and_then(|s| s.take()) else {
            return;
        };
        self.finalize_active_branch(branch, z_merge_mm, merged_into_root);
    }

    fn finalize_active_branch(
        &mut self,
        mut branch: ActiveSolidBranch,
        z_merge_mm: f64,
        merged_into_root: bool,
    ) {
        if branch.slices.is_empty() {
            return;
        }
        if merged_into_root {
            if let Some(last) = branch.slices.last() {
                let dz = (z_merge_mm - last.env.z_mm).max(0.0);
                branch.vol_mm3 += last.env.area_mm2 * dz;
            }
        }
        let h_span_mm = (z_merge_mm - branch.z_birth_mm).max(0.0);
        let n = branch.slices.len();

        let last_slice_z = branch.slices[n - 1].env.z_mm;
        let c_merge_xy = branch.slices[n - 1].env.c_xy;
        let dx_all = c_merge_xy[0] - branch.c_birth_xy[0];
        let dy_all = c_merge_xy[1] - branch.c_birth_xy[1];
        let dz_axis = if (last_slice_z - branch.z_birth_mm) > 1e-12 {
            last_slice_z - branch.z_birth_mm
        } else {
            h_span_mm
        };
        let norm_all = (dx_all * dx_all + dy_all * dy_all + dz_axis * dz_axis).sqrt();
        let axis_unit = if norm_all > 1e-12 {
            [dx_all / norm_all, dy_all / norm_all, dz_axis / norm_all]
        } else {
            [0.0, 0.0, 1.0]
        };

        // 1. Smooth slice centroids over |z_j - z_k| <= 0.35 mm and sum 3D chord lengths -> arc_length_mm
        let mut smooth_xy: Vec<[f64; 2]> = Vec::with_capacity(n);
        for k in 0..n {
            let zk = branch.slices[k].env.z_mm;
            let mut sx = 0.0;
            let mut sy = 0.0;
            let mut cnt = 0.0;
            for s in &branch.slices {
                if (s.env.z_mm - zk).abs() <= 0.35 {
                    sx += s.env.c_xy[0];
                    sy += s.env.c_xy[1];
                    cnt += 1.0;
                }
            }
            if cnt > 0.0 {
                smooth_xy.push([sx / cnt, sy / cnt]);
            } else {
                smooth_xy.push(branch.slices[k].env.c_xy);
            }
        }

        let mut arc_len = 0.0;
        for k in 0..n.saturating_sub(1) {
            let dx = smooth_xy[k + 1][0] - smooth_xy[k][0];
            let dy = smooth_xy[k + 1][1] - smooth_xy[k][1];
            let dz = branch.slices[k + 1].env.z_mm - branch.slices[k].env.z_mm;
            arc_len += (dx * dx + dy * dy + dz * dz).sqrt();
        }

        // 2. Local unit 3D tangent over ~+-0.35 mm in Z + J_perp moment projection
        let mut last_az_eff = axis_unit[2].abs().max(0.35);
        let mut projected_slices: Vec<SubVolumeSliceEnvelope> = Vec::with_capacity(n);
        for k in 0..n {
            let zk = branch.slices[k].env.z_mm;
            let mut lo = k;
            while lo > 0 && (zk - branch.slices[lo - 1].env.z_mm) <= 0.35 {
                lo -= 1;
            }
            if lo == k && k > 0 {
                lo = k - 1;
            }
            let mut hi = k;
            while hi + 1 < n && (branch.slices[hi + 1].env.z_mm - zk) <= 0.35 {
                hi += 1;
            }
            if hi == k && k + 1 < n {
                hi = k + 1;
            }

            let t_k = if hi > lo {
                let dx = smooth_xy[hi][0] - smooth_xy[lo][0];
                let dy = smooth_xy[hi][1] - smooth_xy[lo][1];
                let dz = branch.slices[hi].env.z_mm - branch.slices[lo].env.z_mm;
                let len = (dx * dx + dy * dy + dz * dz).sqrt();
                if len > 1e-9 {
                    [dx / len, dy / len, dz / len]
                } else {
                    axis_unit
                }
            } else {
                axis_unit
            };

            let az_eff = t_k[2].abs().max(0.35);
            if k + 1 == n {
                last_az_eff = az_eff;
            }
            let h_xy = t_k[0].hypot(t_k[1]);
            let rec = &branch.slices[k];
            let mut env = rec.env.clone();

            if h_xy > 1e-6 && env.area_mm2 > 1e-9 {
                let q1 = [-t_k[1] / h_xy, t_k[0] / h_xy];
                let ut = [t_k[0] / h_xy, t_k[1] / h_xy];
                let inv_a = 1.0 / env.area_mm2;
                let sig_xx = rec.i_yy_mm4 * inv_a;
                let sig_yy = rec.i_xx_mm4 * inv_a;
                let sig_xy = rec.mu_xy_world_mm4 * inv_a;

                let q1_s_q1 = q1[0] * (sig_xx * q1[0] + sig_xy * q1[1])
                    + q1[1] * (sig_xy * q1[0] + sig_yy * q1[1]);
                let ut_s_ut = ut[0] * (sig_xx * ut[0] + sig_xy * ut[1])
                    + ut[1] * (sig_xy * ut[0] + sig_yy * ut[1]);
                let q1_s_ut = q1[0] * (sig_xx * ut[0] + sig_xy * ut[1])
                    + q1[1] * (sig_xy * ut[0] + sig_yy * ut[1]);

                let s11 = q1_s_q1.max(0.0);
                let s22 = (az_eff * az_eff * ut_s_ut).max(0.0);
                let s12 = az_eff * q1_s_ut;

                let a_perp = az_eff * env.area_mm2;
                let radius = (a_perp / std::f64::consts::PI).sqrt();
                let trace_half = 0.5 * (s11 + s22);
                let diff_half = 0.5 * (s11 - s22);
                let disc = diff_half.hypot(s12);
                let lmax = (trace_half + disc).max(0.0);
                let lmin = (trace_half - disc).max(0.0);

                let (e_maj, e_min) = if disc <= 1e-18 * trace_half.max(1e-18) {
                    ([1.0, 0.0], [0.0, 1.0])
                } else {
                    let phi = 0.5 * (2.0 * s12).atan2(s11 - s22);
                    ([phi.cos(), phi.sin()], [-phi.sin(), phi.cos()])
                };

                // Map weak eigenvector back to world XY unit direction
                let wx_raw = e_min[0] * q1[0] + e_min[1] * ut[0];
                let wy_raw = e_min[0] * q1[1] + e_min[1] * ut[1];
                let w_norm = wx_raw.hypot(wy_raw);
                let weak_xy = if w_norm > 1e-12 {
                    [wx_raw / w_norm, wy_raw / w_norm]
                } else {
                    env.weak_axis_xy
                };

                // 2x2 OBB ellipse metric under J_perp: support along e in (q1, ut)
                let maj_orig = rec.major_axis_xy;
                let weak_orig = rec.env.weak_axis_xy;
                let hmaj_orig = rec.env.half_major_mm;
                let hmin_orig = rec.env.half_minor_mm;

                let g_maj = [
                    e_maj[0] * q1[0] + e_maj[1] * az_eff * ut[0],
                    e_maj[0] * q1[1] + e_maj[1] * az_eff * ut[1],
                ];
                let g_min = [
                    e_min[0] * q1[0] + e_min[1] * az_eff * ut[0],
                    e_min[0] * q1[1] + e_min[1] * az_eff * ut[1],
                ];
                let ext_maj = (hmaj_orig * (maj_orig[0] * g_maj[0] + maj_orig[1] * g_maj[1]))
                    .hypot(hmin_orig * (weak_orig[0] * g_maj[0] + weak_orig[1] * g_maj[1]));
                let ext_min = (hmaj_orig * (maj_orig[0] * g_min[0] + maj_orig[1] * g_min[1]))
                    .hypot(hmin_orig * (weak_orig[0] * g_min[0] + weak_orig[1] * g_min[1]));

                env.area_mm2 = a_perp;
                env.radius_mm = radius;
                env.i_max_mm4 = a_perp * lmax;
                env.i_min_mm4 = a_perp * lmin;
                env.half_major_mm = ext_maj.max(ext_min);
                env.half_minor_mm = ext_maj.min(ext_min);
                env.weak_axis_xy = weak_xy;
            }

            projected_slices.push(env);
        }

        if merged_into_root && z_merge_mm > last_slice_z {
            arc_len += (z_merge_mm - last_slice_z) / last_az_eff;
        }
        let arc_length_mm = arc_len.max(h_span_mm);

        let birth_area_mm2 = projected_slices[0].area_mm2;
        let min_area_mm2 = projected_slices
            .iter()
            .map(|s| s.area_mm2)
            .fold(f64::INFINITY, f64::min);
        let area_p50_mm2 = percentile_of(projected_slices.iter().map(|s| s.area_mm2), 0.50);
        let i_min_p10_mm4 = percentile_of(projected_slices.iter().map(|s| s.i_min_mm4), 0.10);
        let i_max_p50_mm4 = percentile_of(projected_slices.iter().map(|s| s.i_max_mm4), 0.50);
        let width_major_mm =
            2.0 * percentile_of(projected_slices.iter().map(|s| s.half_major_mm), 0.50);
        let thickness_minor_mm =
            2.0 * percentile_of(projected_slices.iter().map(|s| s.half_minor_mm), 0.50);
        let radius_p50_mm = percentile_of(projected_slices.iter().map(|s| s.radius_mm), 0.50);
        let has_interior_hole = projected_slices.iter().any(|s| s.has_hole);
        let weak_axis_xy = average_weak_axis(&projected_slices);

        self.finished.push(SubVolumeBranch {
            id: branch.id,
            z_birth_mm: branch.z_birth_mm,
            z_merge_mm,
            h_span_mm,
            arc_length_mm,
            parent_branch_id: branch.parent_branch_id,
            vol_mm3: branch.vol_mm3,
            birth_area_mm2,
            min_area_mm2,
            area_p50_mm2,
            i_min_p10_mm4,
            i_max_p50_mm4,
            width_major_mm,
            thickness_minor_mm,
            radius_p50_mm,
            grounded: branch.grounded,
            bottom_anchored: branch.bottom_anchored,
            split_from_parent: branch.split_from_parent,
            merged_into_root,
            has_interior_hole,
            c_birth_xy: branch.c_birth_xy,
            c_merge_xy,
            axis_unit,
            weak_axis_xy,
            slices: projected_slices,
        });
    }
}

#[inline]
fn slice_is_bulk(env: &SubVolumeSliceEnvelope) -> bool {
    2.0 * env.half_minor_mm >= 4.5 && env.area_mm2 >= 20.0
}

fn branch_is_bulk(b: &ActiveSolidBranch) -> bool {
    let minor_p50 = 2.0 * percentile_of(b.slices.iter().map(|s| s.env.half_minor_mm), 0.50);
    let area_p50 = percentile_of(b.slices.iter().map(|s| s.env.area_mm2), 0.50);
    minor_p50 >= 4.5 && area_p50 >= 20.0
}

fn axial_continuation_cost(
    b: &ActiveSolidBranch,
    curr_c_xy: [f64; 2],
    curr_area: f64,
    z_curr: f64,
) -> f64 {
    let n = b.slices.len();
    if n == 0 {
        return f64::INFINITY;
    }
    let s_last = &b.slices[n - 1].env;
    let back_idx = (n - 1).saturating_sub(3);
    let s_prev = &b.slices[back_idx].env;
    let dz_hist = s_last.z_mm - s_prev.z_mm;
    let pred_xy = if dz_hist > 1e-6 {
        let vx = ((s_last.c_xy[0] - s_prev.c_xy[0]) / dz_hist).clamp(-3.0, 3.0);
        let vy = ((s_last.c_xy[1] - s_prev.c_xy[1]) / dz_hist).clamp(-3.0, 3.0);
        let dz_step = (z_curr - s_last.z_mm).max(0.0);
        [s_last.c_xy[0] + vx * dz_step, s_last.c_xy[1] + vy * dz_step]
    } else {
        s_last.c_xy
    };
    let dist = (curr_c_xy[0] - pred_xy[0]).hypot(curr_c_xy[1] - pred_xy[1]);
    let area_term = 0.5 * (curr_area.max(1e-4) / s_last.area_mm2.max(1e-4)).ln().abs();
    dist + area_term
}

fn compare_merge_dominance(
    a: &ActiveSolidBranch,
    b: &ActiveSolidBranch,
    curr_env: &SubVolumeSliceEnvelope,
    env_is_bulk: bool,
    z_curr: f64,
) -> std::cmp::Ordering {
    // 1. grounded == true beats false
    let g_ord = a.grounded.cmp(&b.grounded);
    if g_ord != std::cmp::Ordering::Equal {
        return g_ord;
    }
    // 2. If merged slice is bulk, bulk branch beats non-bulk
    if env_is_bulk {
        let bulk_ord = branch_is_bulk(a).cmp(&branch_is_bulk(b));
        if bulk_ord != std::cmp::Ordering::Equal {
            return bulk_ord;
        }
    }
    // 3. Axial continuation dominance & tie-breakers
    let c_ax_a = axial_continuation_cost(a, curr_env.c_xy, curr_env.area_mm2, z_curr);
    let c_ax_b = axial_continuation_cost(b, curr_env.c_xy, curr_env.area_mm2, z_curr);
    if (a.z_birth_mm - b.z_birth_mm).abs() >= 1.5 {
        if a.z_birth_mm < b.z_birth_mm && c_ax_a <= 2.5 {
            return std::cmp::Ordering::Greater;
        }
        if b.z_birth_mm < a.z_birth_mm && c_ax_b <= 2.5 {
            return std::cmp::Ordering::Less;
        }
    }
    if (c_ax_a - c_ax_b).abs() > 0.25 {
        return c_ax_b.total_cmp(&c_ax_a);
    }
    let h_a = (z_curr - a.z_birth_mm).max(0.0);
    let h_b = (z_curr - b.z_birth_mm).max(0.0);
    h_a.total_cmp(&h_b)
        .then_with(|| a.vol_mm3.total_cmp(&b.vol_mm3))
        .then_with(|| b.birth_layer.cmp(&a.birth_layer))
        .then_with(|| b.id_num.cmp(&a.id_num))
}

fn trapezoidal_volume(slices: &[ActiveSliceRecord]) -> f64 {
    let mut vol = 0.0;
    for k in 0..slices.len().saturating_sub(1) {
        let dz = (slices[k + 1].env.z_mm - slices[k].env.z_mm).max(0.0);
        vol += 0.5 * (slices[k].env.area_mm2 + slices[k + 1].env.area_mm2) * dz;
    }
    vol
}

fn mask_has_solid_near(mask: &RleMask, grid: &GridRef, mx: f64, my: f64, radius_px: i32) -> bool {
    let col = ((mx - grid.origin_x) / grid.px_mm).floor() as i32;
    let row = ((-my - grid.origin_z) / grid.px_mm).floor() as i32;
    let max_row = mask.height.min(mask.rows.len() as i32) - 1;
    let r_lo = (row - radius_px).max(0);
    let r_hi = (row + radius_px).min(max_row);
    let c_lo = (col - radius_px).max(0);
    let c_hi = (col + radius_px).min(grid.width - 1);
    if r_lo > r_hi || c_lo > c_hi {
        return false;
    }
    for r in r_lo..=r_hi {
        for run in &mask.rows[r as usize] {
            if run.start > c_hi {
                break;
            }
            if run.start + run.length > c_lo {
                return true;
            }
        }
    }
    false
}

fn moment_to_slice_record(m: &ComponentMoments, z_mm: f64) -> ActiveSliceRecord {
    ActiveSliceRecord {
        env: SubVolumeSliceEnvelope {
            z_mm,
            c_xy: m.c_xy,
            radius_mm: m.radius_mm,
            half_major_mm: m.half_major_mm,
            half_minor_mm: m.half_minor_mm,
            area_mm2: m.area_mm2,
            i_min_mm4: m.i_min_mm4,
            i_max_mm4: m.i_max_mm4,
            has_hole: m.has_hole,
            weak_axis_xy: m.weak_axis_xy,
            contour_xy: m.contour_xy.clone(),
        },
        i_xx_mm4: m.i_xx_mm4,
        i_yy_mm4: m.i_yy_mm4,
        mu_xy_world_mm4: m.mu_xy_world_mm4,
        major_axis_xy: m.major_axis_xy,
    }
}

fn prev_item_from_moment(branch_idx: usize, m: &ComponentMoments) -> PrevBranchItem {
    PrevBranchItem {
        branch_idx,
        area_mm2: m.area_mm2,
        c_xy: m.c_xy,
        major_axis_xy: m.major_axis_xy,
        weak_axis_xy: m.weak_axis_xy,
        half_major_mm: m.half_major_mm,
        half_minor_mm: m.half_minor_mm,
    }
}

/// Single-pass RLE row sweep counting exact XY pixel overlaps `(prev_idx, curr_idx) -> px`.
fn count_component_pair_overlaps(
    prev_labels: &RleLabels,
    curr_labels: &RleLabels,
) -> HashMap<(usize, usize), u64> {
    let mut map: HashMap<(usize, usize), u64> = HashMap::new();
    let h = prev_labels
        .height
        .min(curr_labels.height)
        .min(prev_labels.rows.len() as i32)
        .min(curr_labels.rows.len() as i32)
        .max(0) as usize;

    for y in 0..h {
        let p_row = &prev_labels.rows[y];
        let c_row = &curr_labels.rows[y];
        if p_row.is_empty() || c_row.is_empty() {
            continue;
        }
        let mut pi = 0usize;
        for c_run in c_row {
            if c_run.id <= 0 {
                continue;
            }
            let c_start = c_run.start;
            let c_end = c_start + c_run.length;
            while pi < p_row.len() && p_row[pi].start + p_row[pi].length <= c_start {
                pi += 1;
            }
            let mut tpi = pi;
            while tpi < p_row.len() && p_row[tpi].start < c_end {
                let p_run = &p_row[tpi];
                if p_run.id > 0 {
                    let ov = c_end.min(p_run.start + p_run.length) - c_start.max(p_run.start);
                    if ov > 0 {
                        let key = ((p_run.id - 1) as usize, (c_run.id - 1) as usize);
                        *map.entry(key).or_insert(0) += ov as u64;
                    }
                }
                tpi += 1;
            }
        }
    }
    map
}

fn cmp_prox(a: (f64, f64, usize), b: (f64, f64, usize)) -> std::cmp::Ordering {
    a.0.total_cmp(&b.0)
        .then_with(|| a.1.total_cmp(&b.1))
        .then_with(|| a.2.cmp(&b.2))
}

fn obb_proximity(a: &PrevBranchItem, b: &ComponentMoments, r_link: f64) -> (f64, f64) {
    let dx = b.c_xy[0] - a.c_xy[0];
    let dy = b.c_xy[1] - a.c_xy[1];
    let cent_d = (dx * dx + dy * dy).sqrt();
    let max_reach = r_link + a.half_major_mm + a.half_minor_mm + b.half_major_mm + b.half_minor_mm;
    if cent_d > max_reach {
        return (cent_d, cent_d);
    }

    // 4-axis SAT overlap test
    let axes = [
        a.major_axis_xy,
        a.weak_axis_xy,
        b.major_axis_xy,
        b.weak_axis_xy,
    ];
    let mut separated = false;
    for u in axes {
        let proj_c = (dx * u[0] + dy * u[1]).abs();
        let proj_a = a.half_major_mm
            * (a.major_axis_xy[0] * u[0] + a.major_axis_xy[1] * u[1]).abs()
            + a.half_minor_mm * (a.weak_axis_xy[0] * u[0] + a.weak_axis_xy[1] * u[1]).abs();
        let proj_b = b.half_major_mm
            * (b.major_axis_xy[0] * u[0] + b.major_axis_xy[1] * u[1]).abs()
            + b.half_minor_mm * (b.weak_axis_xy[0] * u[0] + b.weak_axis_xy[1] * u[1]).abs();
        if proj_c > proj_a + proj_b {
            separated = true;
            break;
        }
    }
    if !separated {
        return (0.0, cent_d);
    }

    let corners_a = obb_corners(
        a.c_xy,
        a.major_axis_xy,
        a.weak_axis_xy,
        a.half_major_mm,
        a.half_minor_mm,
    );
    let corners_b = obb_corners(
        b.c_xy,
        b.major_axis_xy,
        b.weak_axis_xy,
        b.half_major_mm,
        b.half_minor_mm,
    );
    let mut min_d2 = f64::INFINITY;
    for pt in corners_a {
        min_d2 = min_d2.min(dist_sq_point_to_obb(
            pt,
            b.c_xy,
            b.major_axis_xy,
            b.weak_axis_xy,
            b.half_major_mm,
            b.half_minor_mm,
        ));
    }
    for pt in corners_b {
        min_d2 = min_d2.min(dist_sq_point_to_obb(
            pt,
            a.c_xy,
            a.major_axis_xy,
            a.weak_axis_xy,
            a.half_major_mm,
            a.half_minor_mm,
        ));
    }
    (min_d2.sqrt(), cent_d)
}

#[inline]
fn obb_corners(
    c: [f64; 2],
    maj: [f64; 2],
    min_ax: [f64; 2],
    hmaj: f64,
    hmin: f64,
) -> [[f64; 2]; 4] {
    let ux = maj[0] * hmaj;
    let uy = maj[1] * hmaj;
    let vx = min_ax[0] * hmin;
    let vy = min_ax[1] * hmin;
    [
        [c[0] - ux - vx, c[1] - uy - vy],
        [c[0] + ux - vx, c[1] + uy - vy],
        [c[0] + ux + vx, c[1] + uy + vy],
        [c[0] - ux + vx, c[1] - uy + vy],
    ]
}

#[inline]
fn dist_sq_point_to_obb(
    pt: [f64; 2],
    c: [f64; 2],
    maj: [f64; 2],
    min_ax: [f64; 2],
    hmaj: f64,
    hmin: f64,
) -> f64 {
    let dx = pt[0] - c[0];
    let dy = pt[1] - c[1];
    let u = dx * maj[0] + dy * maj[1];
    let v = dx * min_ax[0] + dy * min_ax[1];
    let eu = (u.abs() - hmaj).max(0.0);
    let ev = (v.abs() - hmin).max(0.0);
    eu * eu + ev * ev
}

fn percentile_of<I: Iterator<Item = f64>>(iter: I, p: f64) -> f64 {
    let mut vals: Vec<f64> = iter.collect();
    if vals.is_empty() {
        return 0.0;
    }
    vals.sort_by(f64::total_cmp);
    let idx = p.clamp(0.0, 1.0) * (vals.len() - 1) as f64;
    let lo = idx.floor() as usize;
    let hi = idx.ceil() as usize;
    let t = idx - lo as f64;
    vals[lo] * (1.0 - t) + vals[hi] * t
}

fn average_weak_axis(slices: &[SubVolumeSliceEnvelope]) -> [f64; 2] {
    if slices.is_empty() {
        return [0.0, 1.0];
    }
    let mut sum_c2 = 0.0;
    let mut sum_s2 = 0.0;
    for s in slices {
        let w = (s.i_max_mm4 - s.i_min_mm4).max(1e-12);
        let wx = s.weak_axis_xy[0];
        let wy = s.weak_axis_xy[1];
        sum_c2 += w * (wx * wx - wy * wy);
        sum_s2 += w * (2.0 * wx * wy);
    }
    if (sum_c2 * sum_c2 + sum_s2 * sum_s2).sqrt() <= 1e-12 {
        return slices[slices.len() / 2].weak_axis_xy;
    }
    let theta = 0.5 * sum_s2.atan2(sum_c2);
    [theta.cos(), theta.sin()]
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use crate::rle::rle_encode;
    use crate::scan::scan_layer;
    use crate::tracker::*;

    fn make_tracker() -> IslandTracker {
        IslandTracker::new(0.05, 1, 1)
    }

    #[test]
    fn single_island_tracked_across_layers() {
        let mut tracker = make_tracker();
        let w = 5;
        let h = 3;

        // Layer 0
        #[rustfmt::skip]
        let mask0 = rle_encode(&[
            0,1,1,0,0,
            0,1,1,0,0,
            0,0,0,0,0,
        ], w, h);
        let r0 = scan_layer(&mask0, None, 0.05, 0.1, Connectivity::Four);
        let il0 = tracker.process_layer(0, &r0.labels, &r0.components, None, &r0.solid_mask, false);

        // Layer 1 (same shape)
        let r1 = scan_layer(&mask0, Some(&mask0), 0.05, 0.1, Connectivity::Four);
        let _il1 = tracker.process_layer(
            1,
            &r1.labels,
            &r1.components,
            Some(&il0),
            &r1.solid_mask,
            false,
        );

        let islands = tracker.get_islands();
        // Everything supported after layer 0, so no new island candidates on layer 1.
        // But the tracker tracks solid components, so the original island continues.
        assert!(!islands.is_empty());
        let main = islands.iter().find(|i| i.first_layer == 0).unwrap();
        assert_eq!(main.status, IslandStatus::Active);
        assert_eq!(main.last_layer, 1);
    }

    #[test]
    fn two_separate_islands() {
        let mut tracker = make_tracker();
        let w = 10;
        let h = 1;

        // Two separated blobs
        #[rustfmt::skip]
        let data: Vec<u8> = vec![1,1,0,0,0,0,0,0,1,1];
        let mask = rle_encode(&data, w, h);
        let r = scan_layer(&mask, None, 0.05, 0.1, Connectivity::Four);
        let _il = tracker.process_layer(0, &r.labels, &r.components, None, &r.solid_mask, false);

        let islands = tracker.get_islands();
        assert_eq!(islands.len(), 2);
    }

    #[test]
    fn test_candidate_only_tracking() {
        let w = 10;
        let h = 1;

        // 1. Run with candidate_only = false (Solid bulk propagation)
        {
            let mut tracker = IslandTracker::new(0.05, 1, 0);
            // Layer 0: middle base [0,0,0,1,1,1,1,0,0,0]
            let base = rle_encode(&[0, 0, 0, 1, 1, 1, 1, 0, 0, 0], w, h);
            // Layer 1: wider overhangs on both sides [0,1,1,1,1,1,1,1,1,0]
            let wide = rle_encode(&[0, 1, 1, 1, 1, 1, 1, 1, 1, 0], w, h);

            let r0 = scan_layer(&base, None, 0.05, 0.0, Connectivity::Four);
            let il0 =
                tracker.process_layer(0, &r0.labels, &r0.components, None, &r0.solid_mask, false);

            let r1 = scan_layer(&wide, Some(&base), 0.05, 0.0, Connectivity::Four);
            let _il1 = tracker.process_layer(
                1,
                &r1.labels,
                &r1.components,
                Some(&il0),
                &r1.solid_mask,
                false,
            );

            let islands = tracker.get_islands();
            // The overhangs merge with the solid base component, so only 1 island is created
            assert_eq!(islands.len(), 1);
        }

        // 2. Run with candidate_only = true (Candidate connected components)
        {
            let mut tracker = IslandTracker::new(0.05, 1, 0);
            // Layer 0: middle base [0,0,0,1,1,1,1,0,0,0]
            let base = rle_encode(&[0, 0, 0, 1, 1, 1, 1, 0, 0, 0], w, h);
            // Layer 1: wider overhangs on both sides [0,1,1,1,1,1,1,1,1,0]
            let wide = rle_encode(&[0, 1, 1, 1, 1, 1, 1, 1, 1, 0], w, h);

            let r0 = scan_layer(&base, None, 0.05, 0.0, Connectivity::Four);
            let il0 =
                tracker.process_layer(0, &r0.labels, &r0.components, None, &r0.solid_mask, true);

            let r1 = scan_layer(&wide, Some(&base), 0.05, 0.0, Connectivity::Four);
            let _il1 = tracker.process_layer(
                1,
                &r1.labels,
                &r1.components,
                Some(&il0),
                &r1.solid_mask,
                true,
            );

            let islands = tracker.get_islands();
            // The base is 1 island. The two side overhangs do not overlap with candidates below, starting 2 new islands.
            // Total = 3 islands.
            assert_eq!(islands.len(), 3);
        }
    }

    #[test]
    fn nbr02_tracker_euclidean_disk_overlap_search() {
        let w = 12;
        let h = 12;
        let mut tracker = IslandTracker::new(1.0, 1, 5);

        // Layer 0: single pixel at (5, 5)
        let mut d0 = vec![0u8; (w * h) as usize];
        d0[(5 * w + 5) as usize] = 1;
        let m0 = rle_encode(&d0, w, h);
        let r0 = scan_layer(&m0, None, 1.0, 0.0, Connectivity::Eight);
        let il0 = tracker.process_layer(0, &r0.labels, &r0.components, None, &r0.solid_mask, true);

        // Layer 1: (8, 9) at offset (+3, +4) [d^2=25 <= 25] and (1, 1) at offset (-4, -4) [d^2=32 > 25]
        let mut d1 = vec![0u8; (w * h) as usize];
        d1[(9 * w + 8) as usize] = 1;
        d1[(w + 1) as usize] = 1;
        let m1 = rle_encode(&d1, w, h);
        let mut r1 = scan_layer(&m1, Some(&m0), 1.0, 0.0, Connectivity::Eight);
        // Exercise CantileverFringe L2 overlap reach directly on synthetic non-detached components
        for c in &mut r1.components {
            c.is_detached = false;
        }
        let _il1 = tracker.process_layer(
            1,
            &r1.labels,
            &r1.components,
            Some(&il0),
            &r1.solid_mask,
            true,
        );

        let islands = tracker.get_islands();
        assert_eq!(islands.len(), 2);
        let base = islands.iter().find(|i| i.first_layer == 0).unwrap();
        let outside = islands.iter().find(|i| i.first_layer == 1).unwrap();
        assert_eq!(base.last_layer, 1);
        assert_eq!(outside.last_layer, 1);
        let seed = outside.seed_voxel.expect("outside seed voxel present");
        assert!((seed.x - 1.0).abs() < 1e-6 && (seed.y - 1.0).abs() < 1e-6);

        // dy/dx asymmetry check: (dy=0, dx=5) overlaps r=5 while (dy=1, dx=5) [d^2=26>25] does NOT
        let mut tracker_asym = IslandTracker::new(1.0, 1, 5);
        let asym_l0 =
            tracker_asym.process_layer(0, &r0.labels, &r0.components, None, &r0.solid_mask, true);
        let mut d_asym = vec![0u8; (w * h) as usize];
        d_asym[(5 * w + 10) as usize] = 1; // (10,5): dx=+5, dy=0 -> 25 <= 25 (continues)
        d_asym[(6 * w) as usize] = 1; // (0,6): dx=-5, dy=+1 -> 26 > 25 (new island)
        let m_asym = rle_encode(&d_asym, w, h);
        let mut r_asym = scan_layer(&m_asym, Some(&m0), 1.0, 0.0, Connectivity::Eight);
        for c in &mut r_asym.components {
            c.is_detached = false;
        }
        let _il_asym = tracker_asym.process_layer(
            1,
            &r_asym.labels,
            &r_asym.components,
            Some(&asym_l0),
            &r_asym.solid_mask,
            true,
        );
        let asym_islands = tracker_asym.get_islands();
        assert_eq!(
            asym_islands.len(),
            2,
            "(0,5) hits while (-5,+1) misses Euclidean r=5"
        );
        let asym_outside = asym_islands.iter().find(|i| i.first_layer == 1).unwrap();
        let asym_seed = asym_outside.seed_voxel.unwrap();
        assert!((asym_seed.x - 0.0).abs() < 1e-6 && (asym_seed.y - 6.0).abs() < 1e-6);

        // Mismatched prev_island_labels.height < solid_labels.height never panics
        let small_prev_mask = rle_encode(&[1u8; 4 * 2], 4, 2);
        let r_small = scan_layer(&small_prev_mask, None, 1.0, 0.0, Connectivity::Eight);
        let mut t_mismatch = IslandTracker::new(1.0, 1, 2);
        let il_small = t_mismatch.process_layer(
            0,
            &r_small.labels,
            &r_small.components,
            None,
            &r_small.solid_mask,
            true,
        );
        let tall_mask = rle_encode(&[1u8; 4 * 6], 4, 6);
        let mut r_tall = scan_layer(
            &tall_mask,
            Some(&rle_encode(&[0u8; 4 * 6], 4, 6)),
            1.0,
            0.0,
            Connectivity::Eight,
        );
        for c in &mut r_tall.components {
            c.is_detached = false;
        }
        let _ = t_mismatch.process_layer(
            1,
            &r_tall.labels,
            &r_tall.components,
            Some(&il_small),
            &r_tall.solid_mask,
            true,
        );
        assert_eq!(t_mismatch.get_islands().len(), 1);
    }

    #[test]
    fn nbr03_tracker_default_new_uses_eight_connectivity_in_solid_mode() {
        let w = 20;
        let h = 4;
        let mut tracker = IslandTracker::new(0.05, 1, 0);

        // Layer 0: [0, 10) at row 1
        let mut d0 = vec![0u8; (w * h) as usize];
        for x in 0..10 {
            d0[w as usize + x] = 1;
        }
        let m0 = rle_encode(&d0, w, h);
        let r0 = scan_layer(&m0, None, 0.05, 0.0, Connectivity::Eight);
        let il0 = tracker.process_layer(0, &r0.labels, &r0.components, None, &r0.solid_mask, false);

        // Layer 1: [0, 10) at row 1 AND [10, 20) at row 2 (diagonal corner at (9,1)-(10,2))
        let mut d1 = d0;
        for x in 10..20 {
            d1[2 * w as usize + x] = 1;
        }
        let m1 = rle_encode(&d1, w, h);
        let r1 = scan_layer(&m1, Some(&m0), 0.05, 0.0, Connectivity::Eight);
        let _il1 = tracker.process_layer(
            1,
            &r1.labels,
            &r1.components,
            Some(&il0),
            &r1.solid_mask,
            false,
        );

        let islands = tracker.get_islands();
        assert_eq!(islands.len(), 1);
        assert_eq!(islands[0].first_layer, 0);
        assert_eq!(islands[0].last_layer, 1);
    }

    #[test]
    fn nbr03_solid_mode_with_connectivity_respects_four_and_eight() {
        let w = 20;
        let h = 4;

        let mut d0 = vec![0u8; (w * h) as usize];
        for x in 0..10 {
            d0[w as usize + x] = 1;
        }
        let m0 = rle_encode(&d0, w, h);

        let mut d1 = d0;
        for x in 10..20 {
            d1[2 * w as usize + x] = 1;
        }
        let m1 = rle_encode(&d1, w, h);

        for (conn, expected_islands) in [(Connectivity::Four, 2), (Connectivity::Eight, 1)] {
            let mut tracker = IslandTracker::with_connectivity(0.05, 1, 0, conn);
            let r0 = scan_layer(&m0, None, 0.05, 0.0, conn);
            let il0 =
                tracker.process_layer(0, &r0.labels, &r0.components, None, &r0.solid_mask, false);
            let r1 = scan_layer(&m1, Some(&m0), 0.05, 0.0, conn);
            let _il1 = tracker.process_layer(
                1,
                &r1.labels,
                &r1.components,
                Some(&il0),
                &r1.solid_mask,
                false,
            );
            assert_eq!(tracker.get_islands().len(), expected_islands);
        }
    }

    #[test]
    fn nbr01_candidate_moat_chains_sloped_cantilever_across_layers() {
        let w = 64;
        let h = 4;
        let px_mm = 0.05;
        let support_buffer_mm = 0.25; // B = 5 -> moat radius = 6
        let job = IslandScanJob {
            px_mm,
            support_buffer_mm,
            connectivity: Connectivity::Eight,
            min_island_area_mm2: 0.0001,
            layer_height_mm: 0.05,
            grid: GridRef {
                origin_x: 0.0,
                origin_z: 0.0,
                width: w,
                height: h,
                px_mm,
            },
            num_layers: 5,
            min_overlap_px: 1,
            overlap_neighborhood_px: 1,
            candidate_only: true,
            bbox_min_z: 0.0,
            plate_z: 0.0,
        };

        let mut tracker = IslandTracker::with_candidate_reach(
            job.px_mm,
            job.min_overlap_px,
            job.overlap_neighborhood_px,
            job.cantilever_overlap_neighborhood_px(),
            job.connectivity,
        );
        let mut prev_mask: Option<RleMask> = None;
        let mut prev_il: Option<RleLabels> = None;
        for l in 0..5i32 {
            let mut data = vec![0u8; (w * h) as usize];
            let x_start = l * 6;
            let x_end = x_start + 12;
            for y in 1..3 {
                for x in x_start..x_end {
                    data[(y * w + x) as usize] = 1;
                }
            }
            let mask = rle_encode(&data, w, h);
            let r = scan_layer(
                &mask,
                prev_mask.as_ref(),
                px_mm,
                support_buffer_mm,
                job.connectivity,
            );
            let il = tracker.process_layer(
                l as u32,
                &r.labels,
                &r.components,
                prev_il.as_ref(),
                &r.solid_mask,
                true,
            );
            prev_mask = Some(mask);
            prev_il = Some(il);
        }

        let islands = tracker.get_islands();
        assert_eq!(islands.len(), 1);
        assert_eq!(islands[0].first_layer, 0);
        assert_eq!(islands[0].last_layer, 4);
    }

    #[test]
    fn c2_detached_needle_within_cantilever_reach_is_not_absorbed_by_neighbor() {
        let w = 24;
        let h = 24;
        let px_mm = 0.05;
        let support_buffer_mm = 0.25; // B = 5 -> cantilever reach = 6

        let mut d0 = vec![0u8; (w * h) as usize];
        for y in 2..4 {
            for x in 4..8 {
                d0[(y * w + x) as usize] = 1;
            }
        }
        let m0 = rle_encode(&d0, w, h);
        let m1 = m0.clone(); // Layer 1 wall straight up -> C_1 empty

        // Layer 2: attached cantilever steps out to y=4..10 (C_2 at y=9, 6px from y=3)
        let mut d2 = d0.clone();
        for y in 4..10 {
            for x in 4..8 {
                d2[(y * w + x) as usize] = 1;
            }
        }
        let m2 = rle_encode(&d2, w, h);

        // Layer 3: detached needle at y=15..17 (6px from y=9 -> outside B=5, inside B+1=6)
        let mut d3 = d2.clone();
        for y in 15..17 {
            for x in 4..8 {
                d3[(y * w + x) as usize] = 1;
            }
        }
        let m3 = rle_encode(&d3, w, h);

        let mut tracker = IslandTracker::with_connectivity(px_mm, 1, 6, Connectivity::Eight);
        let mut prev_mask: Option<RleMask> = None;
        let mut prev_il: Option<RleLabels> = None;
        for (l, m) in [m0, m1, m2, m3].iter().enumerate() {
            let r = scan_layer(
                m,
                prev_mask.as_ref(),
                px_mm,
                support_buffer_mm,
                Connectivity::Eight,
            );
            let il = tracker.process_layer(
                l as u32,
                &r.labels,
                &r.components,
                prev_il.as_ref(),
                &r.solid_mask,
                true,
            );
            prev_mask = Some(m.clone());
            prev_il = Some(il);
        }

        let islands = tracker.get_islands();
        assert_eq!(
            islands.len(),
            3,
            "expected wall(L0), cantilever(L2), and detached needle(L3); got {:?}",
            islands
                .iter()
                .map(|i| (i.id.0, i.first_layer, i.last_layer))
                .collect::<Vec<_>>()
        );
        let cantilever = islands.iter().find(|i| i.first_layer == 2).unwrap();
        let needle = islands.iter().find(|i| i.first_layer == 3).unwrap();
        assert!(!cantilever.is_detached);
        assert!(needle.is_detached);
    }

    #[test]
    fn c2_candidate_same_layer_split_and_saddle_merge_is_order_invariant() {
        let w = 16;
        let h = 12;
        let px_mm = 0.05;

        let build_to_layer_1 = || {
            let mut tracker = IslandTracker::with_connectivity(px_mm, 1, 1, Connectivity::Four);

            // Layer 0: island A at x=2..4, y=4..6 (4px)
            let mut d0 = vec![0u8; (w * h) as usize];
            for y in 4..6 {
                for x in 2..4 {
                    d0[(y * w + x) as usize] = 1;
                }
            }
            let m0 = rle_encode(&d0, w, h);
            let r0 = scan_layer(&m0, None, px_mm, 0.0, Connectivity::Four);
            let il0 =
                tracker.process_layer(0, &r0.labels, &r0.components, None, &r0.solid_mask, true);

            // Layer 1: A continues at x=4..5, y=4..6; B starts at x=8..10, y=4..6
            let mut d1 = d0.clone();
            for y in 4..6 {
                d1[(y * w + 4) as usize] = 1;
                for x in 8..10 {
                    d1[(y * w + x) as usize] = 1;
                }
            }
            let m1 = rle_encode(&d1, w, h);
            let r1 = scan_layer(&m1, Some(&m0), px_mm, 0.0, Connectivity::Four);
            let il1 = tracker.process_layer(
                1,
                &r1.labels,
                &r1.components,
                Some(&il0),
                &r1.solid_mask,
                true,
            );
            (tracker, d1, m1, il1)
        };

        // Layer 2 synthetic components:
        // - C_branch (id=1): x=9..11, y=2..4 -> overlaps ONLY B (within neighborhood 1)
        // - C_merge  (id=2): x=4..9,  y=6..8 -> overlaps BOTH A and B (within neighborhood 1)
        let mut l2_grid = vec![0i32; (w * h) as usize];
        for y in 2..4 {
            for x in 9..11 {
                l2_grid[(y * w + x) as usize] = 1;
            }
        }
        for y in 6..8 {
            for x in 4..9 {
                l2_grid[(y * w + x) as usize] = 2;
            }
        }
        let mut l2_rows = Vec::with_capacity(h as usize);
        for y in 0..h as usize {
            let mut spans = Vec::new();
            let row_off = y * w as usize;
            let mut run_start: i32 = -1;
            let mut cur_id: i32 = 0;
            for x in 0..w as usize {
                let id = l2_grid[row_off + x];
                if id != cur_id {
                    if cur_id > 0 {
                        spans.push(RleLabelRun {
                            start: run_start,
                            length: x as i32 - run_start,
                            id: cur_id,
                        });
                    }
                    cur_id = id;
                    run_start = x as i32;
                }
            }
            if cur_id > 0 {
                spans.push(RleLabelRun {
                    start: run_start,
                    length: w - run_start,
                    id: cur_id,
                });
            }
            l2_rows.push(spans);
        }
        let l2_labels = RleLabels {
            rows: l2_rows,
            width: w,
            height: h,
        };
        let c_branch = ComponentInfo {
            id: 1,
            label: 1,
            area_px: 4,
            size: 4,
            centroid_sum_x: 38.0,
            centroid_sum_y: 10.0,
            is_detached: false,
        };
        let c_merge = ComponentInfo {
            id: 2,
            label: 2,
            area_px: 10,
            size: 10,
            centroid_sum_x: 60.0,
            centroid_sum_y: 65.0,
            is_detached: false,
        };
        let empty_solid = RleMask {
            rows: vec![Vec::new(); h as usize],
            width: w,
            height: h,
        };

        let run_order = |comps: Vec<ComponentInfo>| {
            let (mut tracker, d1, _m1, il1) = build_to_layer_1();
            let il2 = tracker.process_layer(2, &l2_labels, &comps, Some(&il1), &empty_solid, true);

            let islands_l2 = tracker.get_islands();
            let a_l2 = islands_l2
                .iter()
                .find(|i| i.first_layer == 0)
                .unwrap()
                .clone();
            let b_l2 = islands_l2
                .iter()
                .find(|i| i.first_layer == 1)
                .unwrap()
                .clone();

            assert_eq!(a_l2.status, IslandStatus::Active);
            assert_eq!(a_l2.last_layer, 2);
            assert!(a_l2.has_saddle_merged);
            assert_eq!(
                b_l2.status,
                IslandStatus::Active,
                "split sibling B continuing via C_branch must stay Active"
            );
            assert_eq!(
                b_l2.last_layer, 2,
                "split sibling B with layer-2 labels must not rewind last_layer < 2"
            );

            // Layer 3: C_branch continues upward at x=10..12, y=1..3 (overlaps C_branch in il2)
            let mut d3 = d1;
            for y in 2..4 {
                for x in 9..11 {
                    d3[(y * w + x) as usize] = 1;
                }
            }
            for y in 6..8 {
                for x in 4..9 {
                    d3[(y * w + x) as usize] = 1;
                }
            }
            let m2 = rle_encode(&d3, w, h);
            let mut d3_next = d3.clone();
            for y in 1..3 {
                for x in 10..12 {
                    d3_next[(y * w + x) as usize] = 1;
                }
            }
            let m3 = rle_encode(&d3_next, w, h);
            let r3 = scan_layer(&m3, Some(&m2), px_mm, 0.0, Connectivity::Four);
            let _il3 = tracker.process_layer(
                3,
                &r3.labels,
                &r3.components,
                Some(&il2),
                &r3.solid_mask,
                true,
            );

            let islands_l3 = tracker.get_islands();
            let b_l3 = islands_l3
                .iter()
                .find(|i| i.first_layer == 1)
                .unwrap()
                .clone();
            assert_eq!(b_l3.status, IslandStatus::Active);
            assert_eq!(b_l3.last_layer, 3);
            (il2.rows, b_l2, b_l3)
        };

        let (rows_branch_first, b_l2_bf, b_l3_bf) =
            run_order(vec![c_branch.clone(), c_merge.clone()]);
        let (rows_merge_first, b_l2_mf, b_l3_mf) = run_order(vec![c_merge, c_branch]);

        assert_eq!(rows_branch_first, rows_merge_first);
        assert_eq!(b_l2_bf.last_layer, b_l2_mf.last_layer);
        assert_eq!(b_l2_bf.status, b_l2_mf.status);
        assert_eq!(b_l2_bf.has_saddle_merged, b_l2_mf.has_saddle_merged);
        assert_eq!(
            b_l2_bf.pre_merge_max_area_mm2,
            b_l2_mf.pre_merge_max_area_mm2
        );
        assert_eq!(b_l3_bf.last_layer, b_l3_mf.last_layer);
    }

    fn paint_box(buf: &mut [u8], w: i32, x0: i32, x1: i32, y0: i32, y1: i32) {
        for y in y0..y1 {
            for x in x0..x1 {
                buf[(y * w + x) as usize] = 1;
            }
        }
    }

    fn run_solid_masks(masks: &[RleMask], finalize: bool) -> (IslandTracker, Vec<RleLabels>) {
        let mut tracker = IslandTracker::new(0.1, 1, 1);
        let mut prev_mask: Option<RleMask> = None;
        let mut prev_il: Option<RleLabels> = None;
        let mut out_labels = Vec::with_capacity(masks.len());

        for (l, mask) in masks.iter().enumerate() {
            let r = scan_layer(mask, prev_mask.as_ref(), 0.1, 0.1, Connectivity::Eight);
            let il = tracker.process_layer(
                l as u32,
                &r.labels,
                &r.components,
                prev_il.as_ref(),
                &r.solid_mask,
                false,
            );
            prev_mask = Some(mask.clone());
            prev_il = Some(il.clone());
            out_labels.push(il);
        }
        if finalize && !masks.is_empty() {
            tracker.finalize_islands((masks.len() - 1) as u32);
        }
        (tracker, out_labels)
    }

    #[test]
    fn fld05_grounded_body_immediately_absorbs_hanging_fold_without_pending_merge() {
        let w = 24;
        let h = 12;
        let num_layers = 36usize;
        let mut masks = Vec::with_capacity(num_layers);

        // L0: small grounded body at x=2..4, y=2..4 (4 px)
        let mut d0 = vec![0u8; (w * h) as usize];
        paint_box(&mut d0, w, 2, 4, 2, 4);
        masks.push(rle_encode(&d0, w, h));

        // L1: grounded body + huge hanging fold at x=10..20, y=2..8 (60 px)
        let mut d1 = d0.clone();
        paint_box(&mut d1, w, 10, 20, 2, 8);
        masks.push(rle_encode(&d1, w, h));

        // L2..35: upper overhang connects body and fold, heavily leaning over fold's XY footprint
        let mut d_upper = vec![0u8; (w * h) as usize];
        paint_box(&mut d_upper, w, 2, 20, 3, 4);
        paint_box(&mut d_upper, w, 10, 20, 2, 8);
        let m_upper = rle_encode(&d_upper, w, h);
        for _ in 2..num_layers {
            masks.push(m_upper.clone());
        }

        let (mut tracker, labels) = run_solid_masks(&masks, true);
        let islands = tracker.get_islands();

        assert!(
            islands.iter().all(|i| !i.is_merged_placeholder),
            "grounded+ungrounded merge must not open a PendingMerge placeholder"
        );
        let body = islands.iter().find(|i| i.first_layer == 0).unwrap();
        let fold = islands.iter().find(|i| i.first_layer == 1).unwrap();

        assert_eq!(body.status, IslandStatus::Active);
        assert_eq!(body.last_layer, 35);
        assert_eq!(body.parent_id, None);
        assert!(body.child_ids.contains(&fold.id));

        assert_eq!(fold.status, IslandStatus::Complete);
        assert_eq!(fold.last_layer, 1);
        assert_eq!(fold.parent_id, Some(body.id));

        for (l, il) in labels.iter().enumerate().skip(2) {
            let ids: Vec<i32> = il
                .rows
                .iter()
                .flat_map(|r| r.iter().map(|run| run.id))
                .collect();
            assert!(
                !ids.is_empty() && ids.iter().all(|&id| id == body.id.0 as i32),
                "layer {l} had {:?}",
                ids
            );
        }
    }

    #[test]
    fn fld05_two_grounded_bodies_absorb_fold_and_reparent_on_finalize() {
        let w = 24;
        let h = 10;
        let num_layers = 10usize;
        let mut masks = Vec::with_capacity(num_layers);

        // L0: two grounded pillars G1 (x=1..4) and G2 (x=15..19)
        let mut d0 = vec![0u8; (w * h) as usize];
        paint_box(&mut d0, w, 1, 4, 2, 6);
        paint_box(&mut d0, w, 15, 19, 2, 6);
        masks.push(rle_encode(&d0, w, h));

        // L1: G1, G2, plus hanging fold F (x=7..12)
        let mut d1 = d0.clone();
        paint_box(&mut d1, w, 7, 12, 2, 6);
        masks.push(rle_encode(&d1, w, h));

        // L2..9: all three connect into one bar
        let mut d_bar = vec![0u8; (w * h) as usize];
        paint_box(&mut d_bar, w, 1, 19, 2, 6);
        let m_bar = rle_encode(&d_bar, w, h);
        for _ in 2..num_layers {
            masks.push(m_bar.clone());
        }

        // Before finalize: F must already be Complete and reparented to the grounded placeholder
        let (mut pre_fin, _) = run_solid_masks(&masks, false);
        let pre_islands = pre_fin.get_islands();
        let pre_fold = pre_islands
            .iter()
            .find(|i| i.first_layer == 1 && !i.is_merged_placeholder)
            .unwrap();
        let placeholder = pre_islands
            .iter()
            .find(|i| i.is_merged_placeholder)
            .unwrap();
        assert_eq!(pre_fold.status, IslandStatus::Complete);
        assert_eq!(pre_fold.last_layer, 1);
        assert_eq!(pre_fold.parent_id, Some(placeholder.id));

        // After finalize: F must be reparented directly to the winning grounded pillar (G2 has more px)
        pre_fin.finalize_islands((num_layers - 1) as u32);
        let post_islands = pre_fin.get_islands();
        let winner = post_islands
            .iter()
            .find(|i| i.first_layer == 0 && i.parent_id.is_none())
            .unwrap();
        let other_grounded = post_islands
            .iter()
            .find(|i| i.first_layer == 0 && i.id != winner.id)
            .unwrap();
        let fold = post_islands.iter().find(|i| i.id == pre_fold.id).unwrap();
        let post_placeholder = post_islands
            .iter()
            .find(|i| i.id == placeholder.id)
            .unwrap();

        assert_eq!(post_placeholder.status, IslandStatus::Complete);
        assert_eq!(post_placeholder.parent_id, Some(winner.id));
        assert_eq!(fold.parent_id, Some(winner.id));
        assert_eq!(other_grounded.parent_id, Some(winner.id));
        assert!(winner.child_ids.contains(&fold.id));
        assert!(winner.child_ids.contains(&other_grounded.id));
    }

    #[test]
    fn fld05_floating_first_layer_with_none_prev_at_l_gt_0_remains_ungrounded() {
        let w = 24;
        let h = 10;
        let mut tracker = IslandTracker::new(0.1, 1, 1);

        // First call at layer_index = 1 with prev_island_labels = None (floating mesh)
        let mut d1 = vec![0u8; (w * h) as usize];
        paint_box(&mut d1, w, 1, 3, 2, 4); // small A (4 px)
        paint_box(&mut d1, w, 10, 18, 2, 6); // large B (32 px)
        let m1 = rle_encode(&d1, w, h);
        let r1 = scan_layer(&m1, None, 0.1, 0.1, Connectivity::Eight);
        let il1 = tracker.process_layer(1, &r1.labels, &r1.components, None, &r1.solid_mask, false);

        // Merge at layer 2 over both footprints -> should open PendingMerge (not grounded immunity)
        let mut d2 = vec![0u8; (w * h) as usize];
        paint_box(&mut d2, w, 1, 18, 2, 6);
        let m2 = rle_encode(&d2, w, h);
        let r2 = scan_layer(&m2, Some(&m1), 0.1, 0.1, Connectivity::Eight);
        let _il2 = tracker.process_layer(
            2,
            &r2.labels,
            &r2.components,
            Some(&il1),
            &r2.solid_mask,
            false,
        );

        let islands = tracker.get_islands();
        assert!(
            islands.iter().any(|i| i.is_merged_placeholder),
            "layer_index > 0 floating islands must remain ungrounded and use PendingMerge"
        );
    }

    #[test]
    fn fld05_floating_post_window_placeholder_complete_and_single_parent_resolves_at_31_plus() {
        use crate::pipeline::postprocess_with_mode;

        let w = 20;
        let h = 10;
        let num_layers = 36usize;
        let mut masks = Vec::with_capacity(num_layers);

        // L0 empty so L1 islands are ungrounded
        masks.push(rle_encode(&vec![0u8; (w * h) as usize], w, h));

        // L1: floating A (x=1..7, y=2..6 = 24 px) and B (x=12..14, y=2..4 = 4 px)
        let mut d1 = vec![0u8; (w * h) as usize];
        paint_box(&mut d1, w, 1, 7, 2, 6);
        paint_box(&mut d1, w, 12, 14, 2, 4);
        masks.push(rle_encode(&d1, w, h));

        // L2..35: merged bar spanning A and B
        let mut d_bar = vec![0u8; (w * h) as usize];
        paint_box(&mut d_bar, w, 1, 14, 2, 6);
        let m_bar = rle_encode(&d_bar, w, h);
        for _ in 2..num_layers {
            masks.push(m_bar.clone());
        }

        let (mut tracker, labels) = run_solid_masks(&masks, false);
        let islands = tracker.get_islands();
        let placeholder = islands.iter().find(|i| i.is_merged_placeholder).unwrap();
        let winner = islands
            .iter()
            .find(|i| !i.is_merged_placeholder && i.parent_id.is_none())
            .unwrap();

        assert_eq!(placeholder.status, IslandStatus::Complete);
        assert_eq!(placeholder.parent_id, Some(winner.id));
        assert_eq!(winner.status, IslandStatus::Active);
        assert_eq!(winner.last_layer, 35);
        for l in 33..=35u32 {
            assert!(
                winner.per_layer_area_mm2.contains_key(&l),
                "winner must receive post-window layer {l} area"
            );
        }

        let winner_id = winner.id;
        let grid = GridRef {
            origin_x: 0.0,
            origin_z: 0.0,
            width: w,
            height: h,
            px_mm: 0.1,
        };
        let res = postprocess_with_mode(grid, islands, labels, 0.1, 0.0001, false);
        let post_winner = res.islands.iter().find(|i| i.id == winner_id).unwrap();
        assert_eq!(post_winner.last_layer, 35);
        assert!(post_winner.volume_mm3.unwrap() > 0.0);
    }

    #[test]
    fn fld05_chained_floating_merges_within_window_flush_placeholder_and_remap_pre_merge() {
        use crate::pipeline::postprocess_with_mode;

        let w = 24;
        let h = 10;
        let num_layers = 37usize;
        let mut masks = Vec::with_capacity(num_layers);

        // L0 empty
        masks.push(rle_encode(&vec![0u8; (w * h) as usize], w, h));

        // L1: A (x=1..7, y=2..6 = 24px), B (x=9..11, y=2..4 = 4px), C (x=16..20, y=2..5 = 12px)
        let mut d1 = vec![0u8; (w * h) as usize];
        paint_box(&mut d1, w, 1, 7, 2, 6);
        paint_box(&mut d1, w, 9, 11, 2, 4);
        paint_box(&mut d1, w, 16, 20, 2, 5);
        masks.push(rle_encode(&d1, w, h));

        // L2..4: A+B merge into P1 (x=1..11, y=2..6), C separate (x=16..20, y=2..5)
        let mut d2 = vec![0u8; (w * h) as usize];
        paint_box(&mut d2, w, 1, 11, 2, 6);
        paint_box(&mut d2, w, 16, 20, 2, 5);
        let m2 = rle_encode(&d2, w, h);
        for _ in 2..=4 {
            masks.push(m2.clone());
        }

        // L5..36: P1 merges with C (< 30 layers after L2 merge!)
        let mut d5 = vec![0u8; (w * h) as usize];
        paint_box(&mut d5, w, 1, 20, 2, 6);
        let m5 = rle_encode(&d5, w, h);
        for _ in 5..num_layers {
            masks.push(m5.clone());
        }

        let (mut tracker, labels) = run_solid_masks(&masks, true);
        let islands = tracker.get_islands();

        let placeholders: Vec<&Island> =
            islands.iter().filter(|i| i.is_merged_placeholder).collect();
        assert_eq!(placeholders.len(), 2);
        for p in &placeholders {
            assert_eq!(p.status, IslandStatus::Complete);
            let pid = p.parent_id.expect("placeholder must have parent");
            let parent = islands.iter().find(|i| i.id == pid).unwrap();
            assert!(
                !parent.is_merged_placeholder,
                "placeholder {} must never win election as parent of {}",
                pid.0, p.id.0
            );
        }

        // A had 24 px vs B's 4 px and C's 12 px, so A must be the sole surviving root
        let roots: Vec<&Island> = islands
            .iter()
            .filter(|i| !i.is_merged_placeholder && i.parent_id.is_none())
            .collect();
        assert_eq!(roots.len(), 1);
        let winner = roots[0];
        let winner_id = winner.id;
        assert_eq!(winner.last_layer, 36);
        assert_eq!(winner.status, IslandStatus::Active);
        assert!(winner.per_layer_area_mm2.get(&1).copied().unwrap_or(0.0) > 0.20); // A (24*0.01 = 0.24)

        let grid = GridRef {
            origin_x: 0.0,
            origin_z: 0.0,
            width: w,
            height: h,
            px_mm: 0.1,
        };
        let res = postprocess_with_mode(grid, islands, labels, 0.1, 0.0001, false);
        assert_eq!(res.islands.len(), 3); // A, B, C (no placeholders)
        let post_winner = res.islands.iter().find(|i| i.id == winner_id).unwrap();
        assert_eq!(post_winner.last_layer, 36);
        // Every layer >= 2 must have solid pixels mapped to winner (not dropped to 0)
        for (l, il) in res.island_labels_per_layer.iter().enumerate().skip(5) {
            let px: i32 = il
                .rows
                .iter()
                .flat_map(|r| {
                    r.iter()
                        .filter(|run| run.id == winner_id.0 as i32)
                        .map(|run| run.length)
                })
                .sum();
            assert!(px > 0, "layer {l} lost pixels after postprocess");
        }
    }

    #[test]
    fn fld05_top_30_finalize_islands_resolves_open_merges() {
        use crate::pipeline::postprocess_with_mode;

        let w = 20;
        let h = 10;
        let num_layers = 11usize; // L0..10 (< 30 layers after merge at L2)
        let mut masks = Vec::with_capacity(num_layers);

        masks.push(rle_encode(&vec![0u8; (w * h) as usize], w, h));

        let mut d1 = vec![0u8; (w * h) as usize];
        paint_box(&mut d1, w, 1, 7, 2, 6); // A: 24 px
        paint_box(&mut d1, w, 12, 14, 2, 4); // B: 4 px
        masks.push(rle_encode(&d1, w, h));

        let mut d_bar = vec![0u8; (w * h) as usize];
        paint_box(&mut d_bar, w, 1, 14, 2, 6);
        let m_bar = rle_encode(&d_bar, w, h);
        for _ in 2..num_layers {
            masks.push(m_bar.clone());
        }

        let (mut tracker, labels) = run_solid_masks(&masks, true);
        let islands = tracker.get_islands();
        let placeholder = islands.iter().find(|i| i.is_merged_placeholder).unwrap();
        let winner = islands
            .iter()
            .find(|i| !i.is_merged_placeholder && i.parent_id.is_none())
            .unwrap();

        assert_eq!(placeholder.status, IslandStatus::Complete);
        assert_eq!(placeholder.parent_id, Some(winner.id));
        assert_eq!(winner.last_layer, 10);

        let winner_id = winner.id;
        let grid = GridRef {
            origin_x: 0.0,
            origin_z: 0.0,
            width: w,
            height: h,
            px_mm: 0.1,
        };
        let res = postprocess_with_mode(grid, islands, labels, 0.1, 0.0001, false);
        let post_winner = res.islands.iter().find(|i| i.id == winner_id).unwrap();
        assert_eq!(post_winner.last_layer, 10);
        assert!(post_winner.volume_mm3.unwrap() > 0.0);
        for (l, il) in res.island_labels_per_layer.iter().enumerate().skip(2) {
            let any_winner = il
                .rows
                .iter()
                .any(|r| r.iter().any(|run| run.id == winner_id.0 as i32));
            assert!(
                any_winner,
                "layer {l} must retain winner label after postprocess"
            );
        }
    }

    #[test]
    fn phase_d_indirect_placeholder_reference_flushes_pending_merge_before_next_merge() {
        use crate::pipeline::postprocess_with_mode;

        let w = 44;
        let h = 14;
        let num_layers = 11usize;
        let mut masks = Vec::with_capacity(num_layers);

        // L0: three grounded pillars G1 (x=9..14, y=8..12 = 20px), G2 (x=18..22, y=8..12 = 16px), G3 (x=26..32, y=1..5 = 24px)
        let mut d0 = vec![0u8; (w * h) as usize];
        paint_box(&mut d0, w, 9, 14, 8, 12);
        paint_box(&mut d0, w, 18, 22, 8, 12);
        paint_box(&mut d0, w, 26, 32, 1, 5);
        masks.push(rle_encode(&d0, w, h));

        // L1: G1, G2, G3 + ungrounded U (x=1..5, y=1..12 = 44px)
        let mut d1 = d0.clone();
        paint_box(&mut d1, w, 1, 5, 1, 12);
        masks.push(rle_encode(&d1, w, h));

        // L2: comp_branch continues U at top-left (x=1..5, y=1..4 = 12px);
        // G3 continues at top-right (x=26..32, y=1..5 = 24px);
        // comp_merge connects U, G1, G2 at bottom (x=1..22, y=8..12 = 84px) -> creates P1, sets U.parent_id = P1
        let mut d2 = vec![0u8; (w * h) as usize];
        paint_box(&mut d2, w, 1, 5, 1, 4);
        paint_box(&mut d2, w, 26, 32, 1, 5);
        paint_box(&mut d2, w, 1, 22, 8, 12);
        masks.push(rle_encode(&d2, w, h));

        // L3..10: comp_ug3 merges {U (comp_branch), G3} at top (x=1..32, y=1..5 = 124px);
        // comp_p1 continues P1 at bottom (x=9..22, y=8..12 = 52px)
        let mut d3 = vec![0u8; (w * h) as usize];
        paint_box(&mut d3, w, 1, 32, 1, 5);
        paint_box(&mut d3, w, 9, 22, 8, 12);
        let m3 = rle_encode(&d3, w, h);
        for _ in 3..num_layers {
            masks.push(m3.clone());
        }

        // Run through L3 and inspect state BEFORE finalize_islands
        let (mut t_l3, _) = run_solid_masks(&masks[..=3], false);
        let isl_l3 = t_l3.get_islands();
        let u_l3 = isl_l3
            .iter()
            .find(|i| i.first_layer == 1 && !i.is_merged_placeholder)
            .unwrap();
        let g1_l3 = isl_l3
            .iter()
            .filter(|i| i.first_layer == 0 && !i.is_merged_placeholder)
            .find(|i| {
                i.per_layer_area_mm2.get(&0).copied().unwrap_or(0.0) > 0.18
                    && i.per_layer_area_mm2.get(&0).copied().unwrap_or(0.0) < 0.22
            })
            .unwrap();
        let p1_l3 = isl_l3
            .iter()
            .find(|i| i.is_merged_placeholder && i.first_layer == 2)
            .unwrap();

        assert_eq!(
            p1_l3.status,
            IslandStatus::Complete,
            "P1 must flush before {{U, G3}} merge on L=3"
        );
        assert_eq!(
            p1_l3.parent_id,
            Some(g1_l3.id),
            "P1 must finalize to G1 (not None or 0)"
        );
        assert_eq!(g1_l3.status, IslandStatus::Active);
        assert_eq!(g1_l3.last_layer, 3);
        assert_eq!(u_l3.status, IslandStatus::Active);
        assert_eq!(u_l3.last_layer, 2);
        assert_eq!(u_l3.parent_id, Some(g1_l3.id));

        // Full run + finalize_islands: verify zero double-counting, no parentId=0, exact summed area
        let expected_px: usize = [
            20 + 16 + 24,      // L0
            20 + 16 + 24 + 44, // L1
            12 + 24 + 84,      // L2
        ]
        .iter()
        .sum::<usize>()
            + (num_layers - 3) * (124 + 52);
        let expected_area_mm2 = expected_px as f64 * 0.1 * 0.1;

        let (mut tracker, labels) = run_solid_masks(&masks, true);
        let islands = tracker.get_islands();
        for p in islands.iter().filter(|i| i.is_merged_placeholder) {
            assert_eq!(p.status, IslandStatus::Complete);
            let pid = p.parent_id.expect("placeholder must have parent_id");
            assert_ne!(pid, IslandId(0), "parent_id must never be 0");
            let parent = islands.iter().find(|i| i.id == pid).unwrap();
            assert!(!parent.is_merged_placeholder);
        }

        let actual_area_mm2: f64 = islands
            .iter()
            .filter(|i| !i.is_merged_placeholder)
            .map(|i| i.total_area_mm2)
            .sum();
        assert!(
            (actual_area_mm2 - expected_area_mm2).abs() < 1e-6,
            "summed non-placeholder area {} must equal exact solid area {}",
            actual_area_mm2,
            expected_area_mm2
        );

        let grid = GridRef {
            origin_x: 0.0,
            origin_z: 0.0,
            width: w,
            height: h,
            px_mm: 0.1,
        };
        let res = postprocess_with_mode(grid, islands, labels, 0.1, 0.0001, false);
        assert!(res.islands.iter().all(|i| !i.is_merged_placeholder));
    }

    #[test]
    fn phase_d_collapse_u_and_p1_to_single_target_does_not_flush_p1_prematurely() {
        let w = 28;
        let h = 12;
        let mut masks = Vec::with_capacity(4);

        // L0: G1 (x=12..16, y=6..10) and G2 (x=19..22, y=6..10)
        let mut d0 = vec![0u8; (w * h) as usize];
        paint_box(&mut d0, w, 12, 16, 6, 10);
        paint_box(&mut d0, w, 19, 22, 6, 10);
        masks.push(rle_encode(&d0, w, h));

        // L1: G1, G2 + U (x=1..9, y=1..7)
        let mut d1 = d0.clone();
        paint_box(&mut d1, w, 1, 9, 1, 7);
        masks.push(rle_encode(&d1, w, h));

        // L2: comp_branch continues U (x=1..4, y=1..3); comp_merge connects {U, G1, G2} (x=7..22, y=5..10) -> P1, U.parent_id = P1
        let mut d2 = vec![0u8; (w * h) as usize];
        paint_box(&mut d2, w, 1, 4, 1, 3);
        paint_box(&mut d2, w, 7, 22, 5, 10);
        masks.push(rle_encode(&d2, w, h));

        // L3: single bridge overlapping both U and P1 -> resolves to {P1} (len == 1)
        let mut d3 = vec![0u8; (w * h) as usize];
        paint_box(&mut d3, w, 1, 22, 1, 10);
        masks.push(rle_encode(&d3, w, h));

        let (mut tracker, _) = run_solid_masks(&masks, false);
        let islands = tracker.get_islands();
        let p1 = islands
            .iter()
            .find(|i| i.is_merged_placeholder && i.first_layer == 2)
            .unwrap();
        assert_eq!(
            p1.status,
            IslandStatus::Active,
            "{{U, P1}} collapsing to {{P1}} must NOT prematurely flush P1"
        );
        assert_eq!(p1.parent_id, None);
        assert_eq!(p1.last_layer, 3);
    }

    #[test]
    fn phase_d_same_layer_split_and_flush_preserves_winner_last_layer_and_volume() {
        use crate::pipeline::postprocess_with_mode;

        let w = 32;
        let h = 12;
        let mut masks = Vec::with_capacity(4);

        // L0: empty (all L1 islands ungrounded)
        masks.push(rle_encode(&vec![0u8; (w * h) as usize], w, h));

        // L1: A (x=1..7, y=2..8 = 36px), B (x=10..12, y=6..8 = 4px), C (x=18..28, y=6..10 = 40px)
        let mut d1 = vec![0u8; (w * h) as usize];
        paint_box(&mut d1, w, 1, 7, 2, 8);
        paint_box(&mut d1, w, 10, 12, 6, 8);
        paint_box(&mut d1, w, 18, 28, 6, 10);
        masks.push(rle_encode(&d1, w, h));

        // L2: {A, B} merge -> P1 (x=1..15, y=2..8); C continues (x=18..28, y=6..10)
        let mut d2 = vec![0u8; (w * h) as usize];
        paint_box(&mut d2, w, 1, 15, 2, 8);
        paint_box(&mut d2, w, 18, 28, 6, 10);
        masks.push(rle_encode(&d2, w, h));

        // L3: comp_1 continues P1 (x=1..6, y=2..4 = 10px);
        // comp_2 flushes P1 -> A and merges {A, C} (x=12..28, y=6..10 = 64px, heavily overlapping C)
        let mut d3 = vec![0u8; (w * h) as usize];
        paint_box(&mut d3, w, 1, 6, 2, 4);
        paint_box(&mut d3, w, 12, 28, 6, 10);
        masks.push(rle_encode(&d3, w, h));

        let (mut tracker, labels) = run_solid_masks(&masks, true);
        let islands = tracker.get_islands();

        // A started at L1 with 36px (area 0.36 at L1)
        let a = islands
            .iter()
            .find(|i| {
                i.first_layer == 1
                    && !i.is_merged_placeholder
                    && (i.per_layer_area_mm2.get(&1).copied().unwrap_or(0.0) - 0.36).abs() < 1e-9
            })
            .unwrap();
        assert_eq!(
            a.last_layer, 3,
            "A.last_layer must stay 3 after same-layer split + flush"
        );
        assert!(a.per_layer_area_mm2.contains_key(&3));
        assert_eq!(
            a.last_layer,
            *a.per_layer_area_mm2.keys().max().unwrap(),
            "last_layer must match max(per_layer_area_mm2.keys)"
        );

        let a_id = a.id;
        let grid = GridRef {
            origin_x: 0.0,
            origin_z: 0.0,
            width: w,
            height: h,
            px_mm: 0.1,
        };
        let res = postprocess_with_mode(grid, islands, labels, 0.1, 0.0001, false);
        let post_a = res.islands.iter().find(|i| i.id == a_id).unwrap();
        assert_eq!(post_a.last_layer, 3);
        let expected_a_vol = post_a.per_layer_area_mm2.values().sum::<f64>() * 0.1;
        assert!((post_a.volume_mm3.unwrap() - expected_a_vol).abs() < 1e-9);
    }

    #[test]
    fn phase_d_same_layer_sibling_split_keeps_continuing_branch_active() {
        let w = 24;
        let h = 12;
        let mut masks = Vec::with_capacity(3);

        // L0: A (x=1..5, y=2..6 = 16px), B (x=10..15, y=2..10 = 40px), C (x=18..22, y=7..10 = 12px)
        let mut d0 = vec![0u8; (w * h) as usize];
        paint_box(&mut d0, w, 1, 5, 2, 6);
        paint_box(&mut d0, w, 10, 15, 2, 10);
        paint_box(&mut d0, w, 18, 22, 7, 10);
        masks.push(rle_encode(&d0, w, h));

        // L1: comp_merge at TOP (x=1..15, y=2..5) bridges {A, B};
        // comp_branch at BOTTOM (x=10..15, y=7..10) continues {B}; C continues at (x=18..22, y=7..10)
        let mut d1 = vec![0u8; (w * h) as usize];
        paint_box(&mut d1, w, 1, 15, 2, 5);
        paint_box(&mut d1, w, 10, 15, 7, 10);
        paint_box(&mut d1, w, 18, 22, 7, 10);
        masks.push(rle_encode(&d1, w, h));

        let (mut t_l1, _) = run_solid_masks(&masks[..=1], false);
        let isl_l1 = t_l1.get_islands();
        let b_l1 = isl_l1
            .iter()
            .find(|i| {
                i.first_layer == 0
                    && !i.is_merged_placeholder
                    && (i.per_layer_area_mm2.get(&0).copied().unwrap_or(0.0) - 0.40).abs() < 1e-9
            })
            .unwrap();
        let a_l1 = isl_l1
            .iter()
            .find(|i| {
                i.first_layer == 0
                    && !i.is_merged_placeholder
                    && (i.per_layer_area_mm2.get(&0).copied().unwrap_or(0.0) - 0.16).abs() < 1e-9
            })
            .unwrap();

        assert_eq!(
            b_l1.status,
            IslandStatus::Active,
            "sibling B continuing on L=1 must stay Active even when {{A, B}} merges"
        );
        assert_eq!(b_l1.last_layer, 1);
        assert_eq!(a_l1.status, IslandStatus::Complete);
        assert_eq!(a_l1.last_layer, 0);

        // L2: bridge {B, C} at (x=10..22, y=7..10) + continue P1 at (x=1..15, y=2..5)
        let mut d2 = vec![0u8; (w * h) as usize];
        paint_box(&mut d2, w, 1, 15, 2, 5);
        paint_box(&mut d2, w, 10, 22, 7, 10);
        masks.push(rle_encode(&d2, w, h));

        let (mut t_l2, _) = run_solid_masks(&masks, false);
        let isl_l2 = t_l2.get_islands();
        let placeholders_l2: Vec<&Island> =
            isl_l2.iter().filter(|i| i.is_merged_placeholder).collect();
        assert_eq!(
            placeholders_l2.len(),
            2,
            "L=2 bridge between active branch B and C must open second PendingMerge"
        );
    }

    #[test]
    fn opt_a_solid_branch_tracker_proximity_only_thin_blade_and_non_stealing() {
        let px_mm = 0.05;
        let layer_h = 0.05;
        let w = 240; // 12.0 mm
        let h = 80; // 4.0 mm
        let num_layers = 100; // 5.0 mm
        let grid = GridRef {
            origin_x: 0.0,
            origin_z: -(h as f64) * px_mm,
            width: w,
            height: h,
            px_mm,
        };

        let mut bt =
            SolidBranchTracker::new(grid, layer_h, 0.0, Connectivity::Eight, num_layers as u32);

        let paint_rect = |d: &mut [u8], x0_mm: f64, x1_mm: f64, y0_mm: f64, y1_mm: f64| {
            let c0 = ((x0_mm / px_mm).floor() as i32).max(0);
            let c1 = ((x1_mm / px_mm).ceil() as i32).min(w);
            let r0 = ((y0_mm / px_mm).floor() as i32).max(0);
            let r1 = ((y1_mm / px_mm).ceil() as i32).min(h);
            for r in r0..r1 {
                for c in c0..c1 {
                    d[(r * w + c) as usize] = 1;
                }
            }
        };

        // Thin 2-px (0.10 mm) tilted blade (length 2.0 mm in Y => 0.20 mm^2/slice => vol ~1.0 >= 0.8)
        // shifts +0.35 mm in X every 0.25 mm Z step -> ZERO direct XY overlap between sampled slices!
        // Nearby vertical column at x in [0.5, 1.5] sits 0.40 mm from blade start (within r_link ~0.77),
        // directly overlaps itself, and must NEVER steal or get stolen by proximity.
        for l in 0..num_layers {
            if !bt.should_sample(l as u32) {
                continue;
            }
            let mut d = vec![0u8; (w * h) as usize];
            paint_rect(&mut d, 0.5, 1.5, 0.5, 3.5);
            let z = l as f64 * layer_h;
            let x_blade = 1.9 + z * (0.35 / 0.25);
            paint_rect(&mut d, x_blade, x_blade + 0.10, 1.0, 3.0);
            let mask = rle_encode(&d, w, h);
            bt.process_layer(l as u32, &mask);
        }

        let branches = bt.finalize();
        assert_eq!(
            branches.len(),
            2,
            "vertical column + proximity-linked thin tilted blade"
        );
        let blade = branches
            .iter()
            .find(|b| (b.thickness_minor_mm - 0.10).abs() < 0.05)
            .expect("thin 0.10 mm tilted blade must chain via proximity");
        assert!(blade.h_span_mm >= 4.5);
        assert!(blade.vol_mm3 >= 0.8);
        assert!(!blade.merged_into_root);
    }

    #[test]
    fn opt_a_solid_branch_tracker_symmetric_split_tie_and_merge_dominance_order() {
        let px_mm = 0.05;
        let layer_h = 0.05;
        let w = 120;
        let h = 40;
        let grid = GridRef {
            origin_x: 0.0,
            origin_z: -(h as f64) * px_mm,
            width: w,
            height: h,
            px_mm,
        };

        let paint_rect = |d: &mut [u8], x0_mm: f64, x1_mm: f64, y0_mm: f64, y1_mm: f64| {
            let c0 = ((x0_mm / px_mm).floor() as i32).max(0);
            let c1 = ((x1_mm / px_mm).ceil() as i32).min(w);
            let r0 = ((y0_mm / px_mm).floor() as i32).max(0);
            let r1 = ((y1_mm / px_mm).ceil() as i32).min(h);
            for r in r0..r1 {
                for c in c0..c1 {
                    d[(r * w + c) as usize] = 1;
                }
            }
        };

        // Case 1: Symmetric 1->2 split (identical 1.0 x 1.0 mm children from 5.0 x 1.0 mm parent)
        // => parent finalizes (h_span=4.0 >= 3.5), neither child continues parent, both spawn with split_from_parent=true
        let num_layers = 170; // 8.5 mm
        let mut bt = SolidBranchTracker::new(
            grid.clone(),
            layer_h,
            0.0,
            Connectivity::Eight,
            num_layers as u32,
        );
        for l in 0..num_layers {
            if !bt.should_sample(l as u32) {
                continue;
            }
            let mut d = vec![0u8; (w * h) as usize];
            if l < 80 {
                // 0..4.0 mm parent
                paint_rect(&mut d, 0.5, 5.5, 0.5, 1.5);
            } else {
                // 4.0..8.5 mm: two identical 1.0 x 1.0 mm children (20% each < 0.35 and tied!)
                paint_rect(&mut d, 0.5, 1.5, 0.5, 1.5);
                paint_rect(&mut d, 4.5, 5.5, 0.5, 1.5);
            }
            bt.process_layer(l as u32, &rle_encode(&d, w, h));
        }
        let branches = bt.finalize();
        assert_eq!(branches.len(), 3, "parent + 2 symmetric split children");
        let parent = branches.iter().find(|b| b.grounded).unwrap();
        assert!(!parent.merged_into_root);
        assert!(parent.h_span_mm < 4.5);
        let children: Vec<_> = branches.iter().filter(|b| b.split_from_parent).collect();
        assert_eq!(children.len(), 2);
        for c in children {
            assert!(c.bottom_anchored);
            assert!(!c.grounded);
        }

        // Case 2: k->1 dominance: small grounded root (0.5x0.5, vol ~ 1.0) vs large floating branch (1.0x1.0, vol ~ 4.0)
        // => grounded root must dominate when they merge!
        let mut bt2 = SolidBranchTracker::new(grid, layer_h, 0.0, Connectivity::Eight, 120);
        for l in 0..120 {
            if !bt2.should_sample(l as u32) {
                continue;
            }
            let mut d = vec![0u8; (w * h) as usize];
            if l < 80 {
                // Small grounded branch at x in [0.5, 1.0]
                paint_rect(&mut d, 0.5, 1.0, 0.5, 1.0);
                // Larger ungrounded branch born at l=5
                if l >= 5 {
                    paint_rect(&mut d, 2.0, 3.0, 0.5, 1.5);
                }
            } else {
                // Merged block
                paint_rect(&mut d, 0.5, 3.0, 0.5, 1.5);
            }
            bt2.process_layer(l as u32, &rle_encode(&d, w, h));
        }
        let branches2 = bt2.finalize();
        assert_eq!(branches2.len(), 2);
        let root = branches2.iter().find(|b| b.grounded).unwrap();
        let floating = branches2.iter().find(|b| !b.grounded).unwrap();
        assert!(!root.merged_into_root, "grounded root must survive merge");
        assert!(
            floating.merged_into_root,
            "floating branch must merge into grounded root"
        );
    }

    #[test]
    fn o1_plate_z_grounding_k1_and_s_a4() {
        // S-A4: IslandTracker with lifted bbox_min_z=5.0 above plate_z=0.0 must NOT ground L0
        let w = 24;
        let h = 10;
        let mut d0 = vec![0u8; (w * h) as usize];
        paint_box(&mut d0, w, 2, 4, 2, 4); // L0 small box
        let m0 = rle_encode(&d0, w, h);

        let mut d1 = d0.clone();
        paint_box(&mut d1, w, 10, 20, 2, 8); // L1 large box
        let m1 = rle_encode(&d1, w, h);

        let mut d2 = vec![0u8; (w * h) as usize];
        paint_box(&mut d2, w, 2, 20, 2, 8); // L2 merge
        let m2 = rle_encode(&d2, w, h);

        let mut lifted_tracker = IslandTracker::new(0.1, 1, 1).with_plate_z(5.0, 0.0);
        let r0 = scan_layer(&m0, None, 0.1, 0.1, Connectivity::Eight);
        let il0 = lifted_tracker.process_layer(
            0,
            &r0.labels,
            &r0.components,
            None,
            &r0.solid_mask,
            false,
        );
        let r1 = scan_layer(&m1, Some(&m0), 0.1, 0.1, Connectivity::Eight);
        let il1 = lifted_tracker.process_layer(
            1,
            &r1.labels,
            &r1.components,
            Some(&il0),
            &r1.solid_mask,
            false,
        );
        let r2 = scan_layer(&m2, Some(&m1), 0.1, 0.1, Connectivity::Eight);
        let _il2 = lifted_tracker.process_layer(
            2,
            &r2.labels,
            &r2.components,
            Some(&il1),
            &r2.solid_mask,
            false,
        );
        assert!(
            lifted_tracker
                .get_islands()
                .iter()
                .any(|i| i.is_merged_placeholder),
            "lifted L0 must NOT have grounded immunity; merge must open PendingMerge"
        );

        // K1: SolidBranchTracker lifted vs on-plate
        let px_mm = 0.1;
        let layer_h = 0.05;
        let grid = GridRef {
            origin_x: 0.0,
            origin_z: -4.0,
            width: 40,
            height: 40,
            px_mm,
        };
        let mut d_sq = vec![0u8; 40 * 40];
        paint_box(&mut d_sq, 40, 10, 30, 10, 30);
        let m_sq = rle_encode(&d_sq, 40, 40);

        let mut bt_lifted =
            SolidBranchTracker::new(grid.clone(), layer_h, 5.0, Connectivity::Eight, 100)
                .with_plate_z(0.0);
        let mut bt_on_plate =
            SolidBranchTracker::new(grid, layer_h, 5.0, Connectivity::Eight, 100).with_plate_z(5.0);
        for l in 0..100u32 {
            bt_lifted.process_layer(l, &m_sq);
            bt_on_plate.process_layer(l, &m_sq);
        }
        let b_lifted = bt_lifted.finalize();
        let b_on_plate = bt_on_plate.finalize();
        assert_eq!(b_lifted.len(), 1);
        assert!(!b_lifted[0].grounded && !b_lifted[0].bottom_anchored);
        assert_eq!(b_on_plate.len(), 1);
        assert!(b_on_plate[0].grounded && b_on_plate[0].bottom_anchored);
    }

    #[test]
    fn o1_regime_jump_checkpoint_and_bulk_merge_dominance_s3() {
        let px_mm = 0.1;
        let layer_h = 0.05;
        let w = 100; // 10 mm
        let h = 100; // 10 mm
        let grid = GridRef {
            origin_x: 0.0,
            origin_z: -10.0,
            width: w,
            height: h,
            px_mm,
        };
        // Lifted model (bbox_min_z = 2.0, plate_z = 0.0):
        // z = 2.0..6.0 (layers 0..80): slender 1.0 x 1.0 mm spear (area=1.0, minor=1.0 < 3.8)
        // z = 6.0..10.5 (layers 80..170): sudden jump to 6.0 x 6.0 mm bulk torso (area=36 >= 4*1, minor=6.0 >= 4.5)
        let mut d_spear = vec![0u8; (w * h) as usize];
        paint_box(&mut d_spear, w, 45, 55, 45, 55);
        let m_spear = rle_encode(&d_spear, w, h);

        let mut d_bulk = vec![0u8; (w * h) as usize];
        paint_box(&mut d_bulk, w, 20, 80, 20, 80);
        let m_bulk = rle_encode(&d_bulk, w, h);

        let mut bt =
            SolidBranchTracker::new(grid, layer_h, 2.0, Connectivity::Eight, 170).with_plate_z(0.0);
        for l in 0..170u32 {
            if l < 80 {
                bt.process_layer(l, &m_spear);
            } else {
                bt.process_layer(l, &m_bulk);
            }
        }
        let branches = bt.finalize();
        assert_eq!(
            branches.len(),
            2,
            "expected checkpointed slender spear + upper bulk torso"
        );
        let spear = branches
            .iter()
            .find(|b| b.thickness_minor_mm < 2.0)
            .expect("slender spear");
        let torso = branches
            .iter()
            .find(|b| b.thickness_minor_mm > 4.5)
            .expect("bulk torso");
        assert!(
            spear.merged_into_root,
            "checkpointed slender prefix must set merged_into_root=true"
        );
        assert!(!spear.grounded && !spear.bottom_anchored);
        assert!(
            (spear.z_merge_mm - 6.05).abs() < 0.30,
            "spear z_merge_mm={}",
            spear.z_merge_mm
        );
        assert!(torso.bottom_anchored && !torso.grounded && !torso.split_from_parent);
    }

    #[test]
    fn o1_j_perp_60deg_blade_vs_45deg_circular_rod_and_micro_rod_s5_s6() {
        let px_mm = 0.05;
        let layer_h = 0.05;
        let w = 360; // 18 mm
        let h = 100; // 5 mm
        let grid = GridRef {
            origin_x: 0.0,
            origin_z: -(h as f64) * px_mm,
            width: w,
            height: h,
            px_mm,
        };

        // 1. 60-deg broadside blade: true perp thickness t=0.6 mm -> horiz X width = 2t = 1.2 mm, Y width = 2.0 mm
        let tan60 = 60_f64.to_radians().tan();
        let num_layers = 100u32; // 5.0 mm
        let mut bt_blade =
            SolidBranchTracker::new(grid.clone(), layer_h, 0.0, Connectivity::Eight, num_layers);
        for l in 0..num_layers {
            let z = (l as f64 + 1.0) * layer_h;
            let cx = 2.0 + z * tan60;
            let mut d = vec![0u8; (w * h) as usize];
            let c0 = (((cx - 0.6) / px_mm).floor() as i32).max(0);
            let c1 = (((cx + 0.6) / px_mm).ceil() as i32).min(w);
            let r0 = ((1.5 / px_mm).floor() as i32).max(0);
            let r1 = ((3.5 / px_mm).ceil() as i32).min(h);
            paint_box(&mut d, w, c0, c1, r0, r1);
            bt_blade.process_layer(l, &rle_encode(&d, w, h));
        }
        let blade_branches = bt_blade.finalize();
        assert_eq!(blade_branches.len(), 1);
        let blade = &blade_branches[0];
        assert!(
            (blade.thickness_minor_mm - 0.60).abs() < 0.12,
            "60-deg blade J_perp thickness_minor_mm={} expected ~0.60 (shrunk from 1.20)",
            blade.thickness_minor_mm
        );
        assert!(
            (blade.width_major_mm - 2.0).abs() < 0.15,
            "60-deg blade width_major_mm={} expected ~2.0",
            blade.width_major_mm
        );
        assert!(
            blade.arc_length_mm > blade.h_span_mm * 1.85,
            "60-deg blade arc_length_mm={} expected ~2*h_span={}",
            blade.arc_length_mm,
            blade.h_span_mm * 2.0
        );

        // 2. 45-deg circular rod: diameter d=1.0 mm (r=0.5), horiz slice is ellipse (a=r*sqrt(2), b=r)
        let mut bt_rod =
            SolidBranchTracker::new(grid.clone(), layer_h, 0.0, Connectivity::Eight, num_layers);
        let r = 0.5_f64;
        let a = r * std::f64::consts::SQRT_2;
        for l in 0..num_layers {
            let z = (l as f64 + 1.0) * layer_h;
            let cx = 2.0 + z; // tan(45) = 1.0
            let cy = 2.5;
            let mut d = vec![0u8; (w * h) as usize];
            for row in 0..h {
                let (_, wy) = grid.pixel_center_to_world_xy(0.0, row as f64);
                let dy = (wy - (-cy + 5.0)) / r; // cy in mask coords
                let dy2 = dy * dy;
                if dy2 > 1.0 {
                    continue;
                }
                for col in 0..w {
                    let (wx, _) = grid.pixel_center_to_world_xy(col as f64, row as f64);
                    let dx = (wx - cx) / a;
                    if dx * dx + dy2 <= 1.0 {
                        d[(row * w + col) as usize] = 1;
                    }
                }
            }
            bt_rod.process_layer(l, &rle_encode(&d, w, h));
        }
        let rod_branches = bt_rod.finalize();
        assert_eq!(rod_branches.len(), 1);
        let rod = &rod_branches[0];
        assert!(
            (rod.thickness_minor_mm - 1.0).abs() < 0.12,
            "45-deg circular rod J_perp d_minor={} expected ~1.0",
            rod.thickness_minor_mm
        );
        assert!(
            (rod.width_major_mm - 1.0).abs() < 0.15,
            "45-deg circular rod J_perp d_major={} expected ~1.0",
            rod.width_major_mm
        );

        // 3. Micro-rod retention (S5): 0.30 x 0.30 x 5.0 mm (vol=0.45 < 0.8, slenderness=16.7 >= 6) retained
        let mut bt_micro =
            SolidBranchTracker::new(grid, layer_h, 0.0, Connectivity::Eight, num_layers);
        let mut d_micro = vec![0u8; (w * h) as usize];
        paint_box(&mut d_micro, w, 20, 26, 20, 26); // 6px = 0.30 mm square
        let m_micro = rle_encode(&d_micro, w, h);
        for l in 0..num_layers {
            bt_micro.process_layer(l, &m_micro);
        }
        let micro_branches = bt_micro.finalize();
        assert_eq!(
            micro_branches.len(),
            1,
            "0.30x0.30x5.0 micro-rod must be retained"
        );
    }
}
