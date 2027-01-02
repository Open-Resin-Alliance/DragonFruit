//! Native frame stress solver for auto-support.
//!
//! Solves each connected support cluster directly via Minimum-Degree ordered
//! sparse `LDL^T` Cholesky factorization cached across peel layers, with a
//! matrix-free block-Jacobi PCG fallback for degenerate components or explicit
//! tiny iteration caps.

use faer::linalg::solvers::SolveCore;
use faer::sparse::linalg::solvers::{Llt, SymbolicLlt};
use faer::sparse::{SparseColMat, Triplet};
use faer::{Conj, MatMut, Side};
use rayon::prelude::*;
use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashSet};
use std::hash::{Hash, Hasher};
use std::sync::{LazyLock, Mutex};

#[derive(Clone, Debug)]
pub struct FrameSystem {
    pub free_count: usize,
    pub element_count: usize,
    /// Inverse of each free node's 6x6 diagonal stiffness block (row-major).
    pub inv_diag: Vec<f64>,
    pub free_a: Vec<i32>,
    pub free_b: Vec<i32>,
    /// 9 rotation values per element (r00..r22).
    pub rot: Vec<f64>,
    /// kAx, kTor, ei12, ei6, ei4, ei2 per element.
    pub stiff: Vec<f64>,
}

impl FrameSystem {
    pub fn validate(&self) -> Result<(), String> {
        let dof = self.free_count.checked_mul(6).ok_or("free node count overflow")?;
        if self.inv_diag.len() != self.free_count * 36 {
            return Err("inv_diag length mismatch".into());
        }
        if self.free_a.len() != self.element_count || self.free_b.len() != self.element_count {
            return Err("element endpoint length mismatch".into());
        }
        if self.rot.len() != self.element_count * 9 {
            return Err("element rotation length mismatch".into());
        }
        if self.stiff.len() != self.element_count * 6 {
            return Err("element stiffness length mismatch".into());
        }
        let _ = dof;
        Ok(())
    }
}

fn apply_k(system: &FrameSystem, vec: &[f64], out: &mut [f64]) {
    out.fill(0.0);
    let n_el = system.element_count;
    for e in 0..n_el {
        let f_a = system.free_a[e];
        let f_b = system.free_b[e];
        let ro = e * 9;
        let r00 = system.rot[ro];
        let r01 = system.rot[ro + 1];
        let r02 = system.rot[ro + 2];
        let r10 = system.rot[ro + 3];
        let r11 = system.rot[ro + 4];
        let r12 = system.rot[ro + 5];
        let r20 = system.rot[ro + 6];
        let r21 = system.rot[ro + 7];
        let r22 = system.rot[ro + 8];

        let (mut u0, mut u1, mut u2, mut u3, mut u4, mut u5) = (0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
        if f_a >= 0 {
            let base = f_a as usize * 6;
            let gx = vec[base];
            let gy = vec[base + 1];
            let gz = vec[base + 2];
            let rx = vec[base + 3];
            let ry = vec[base + 4];
            let rz = vec[base + 5];
            u0 = r00 * gx + r01 * gy + r02 * gz;
            u1 = r10 * gx + r11 * gy + r12 * gz;
            u2 = r20 * gx + r21 * gy + r22 * gz;
            u3 = r00 * rx + r01 * ry + r02 * rz;
            u4 = r10 * rx + r11 * ry + r12 * rz;
            u5 = r20 * rx + r21 * ry + r22 * rz;
        }
        let (mut u6, mut u7, mut u8, mut u9, mut u10, mut u11) = (0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
        if f_b >= 0 {
            let base = f_b as usize * 6;
            let gx = vec[base];
            let gy = vec[base + 1];
            let gz = vec[base + 2];
            let rx = vec[base + 3];
            let ry = vec[base + 4];
            let rz = vec[base + 5];
            u6 = r00 * gx + r01 * gy + r02 * gz;
            u7 = r10 * gx + r11 * gy + r12 * gz;
            u8 = r20 * gx + r21 * gy + r22 * gz;
            u9 = r00 * rx + r01 * ry + r02 * rz;
            u10 = r10 * rx + r11 * ry + r12 * rz;
            u11 = r20 * rx + r21 * ry + r22 * rz;
        }

        let so = e * 6;
        let k_ax = system.stiff[so];
        let k_tor = system.stiff[so + 1];
        let ei12 = system.stiff[so + 2];
        let ei6 = system.stiff[so + 3];
        let ei4 = system.stiff[so + 4];
        let ei2 = system.stiff[so + 5];

        let f0 = k_ax * (u0 - u6);
        let f3 = k_tor * (u3 - u9);
        let duy = u1 - u7;
        let srz = u5 + u11;
        let f1 = ei12 * duy + ei6 * srz;
        let f5 = ei6 * duy + ei4 * u5 + ei2 * u11;
        let f11 = ei6 * duy + ei2 * u5 + ei4 * u11;
        let duz = u2 - u8;
        let sry = u4 + u10;
        let f2 = ei12 * duz - ei6 * sry;
        let f4 = -ei6 * duz + ei4 * u4 + ei2 * u10;
        let f10 = -ei6 * duz + ei2 * u4 + ei4 * u10;

        if f_a >= 0 {
            let base = f_a as usize * 6;
            out[base] += r00 * f0 + r10 * f1 + r20 * f2;
            out[base + 1] += r01 * f0 + r11 * f1 + r21 * f2;
            out[base + 2] += r02 * f0 + r12 * f1 + r22 * f2;
            out[base + 3] += r00 * f3 + r10 * f4 + r20 * f5;
            out[base + 4] += r01 * f3 + r11 * f4 + r21 * f5;
            out[base + 5] += r02 * f3 + r12 * f4 + r22 * f5;
        }
        if f_b >= 0 {
            let base = f_b as usize * 6;
            out[base] -= r00 * f0 + r10 * f1 + r20 * f2;
            out[base + 1] -= r01 * f0 + r11 * f1 + r21 * f2;
            out[base + 2] -= r02 * f0 + r12 * f1 + r22 * f2;
            out[base + 3] += r00 * (-f3) + r10 * f10 + r20 * f11;
            out[base + 4] += r01 * (-f3) + r11 * f10 + r21 * f11;
            out[base + 5] += r02 * (-f3) + r12 * f10 + r22 * f11;
        }
    }
}

fn apply_precond_blocks(inv_diag: &[f64], free_count: usize, src: &[f64], dst: &mut [f64]) {
    for f_idx in 0..free_count {
        let m_off = f_idx * 36;
        let v_off = f_idx * 6;
        for row in 0..6 {
            let mut s = 0.0;
            let r_off = m_off + row * 6;
            for col in 0..6 {
                s += inv_diag[r_off + col] * src[v_off + col];
            }
            dst[v_off + row] = s;
        }
    }
}

fn invert_6x6_block(diag: &[f64], out: &mut [f64]) {
    let mut a = [0.0f64; 36];
    let mut inv = [0.0f64; 36];
    a.copy_from_slice(diag);
    for i in 0..6 {
        inv[i * 6 + i] = 1.0;
    }
    for col in 0..6 {
        let mut pivot_row = col;
        let mut max_val = a[col * 6 + col].abs();
        for row in (col + 1)..6 {
            let v = a[row * 6 + col].abs();
            if v > max_val {
                max_val = v;
                pivot_row = row;
            }
        }
        if max_val <= 1e-18 {
            out.fill(0.0);
            for i in 0..6 {
                out[i * 6 + i] = 1.0;
            }
            return;
        }
        if pivot_row != col {
            for k in 0..6 {
                a.swap(col * 6 + k, pivot_row * 6 + k);
                inv.swap(col * 6 + k, pivot_row * 6 + k);
            }
        }
        let inv_pivot = 1.0 / a[col * 6 + col];
        for k in 0..6 {
            a[col * 6 + k] *= inv_pivot;
            inv[col * 6 + k] *= inv_pivot;
        }
        for row in 0..6 {
            if row == col {
                continue;
            }
            let factor = a[row * 6 + col];
            if factor == 0.0 {
                continue;
            }
            for k in 0..6 {
                a[row * 6 + k] -= factor * a[col * 6 + k];
                inv[row * 6 + k] -= factor * inv[col * 6 + k];
            }
        }
    }
    out.copy_from_slice(&inv);
}

fn build_inv_diag_from_elements(system: &FrameSystem) -> Vec<f64> {
    let mut diag = vec![0.0f64; system.free_count * 36];
    for e in 0..system.element_count {
        let k12 = element_global_k12(system, e);
        let fa = system.free_a[e];
        let fb = system.free_b[e];
        if fa >= 0 {
            let d_off = fa as usize * 36;
            for r in 0..6 {
                for c in 0..6 {
                    diag[d_off + r * 6 + c] += k12[r * 12 + c];
                }
            }
        }
        if fb >= 0 {
            let d_off = fb as usize * 36;
            for r in 0..6 {
                for c in 0..6 {
                    diag[d_off + r * 6 + c] += k12[(6 + r) * 12 + (6 + c)];
                }
            }
        }
    }
    let mut inv = vec![0.0f64; system.free_count * 36];
    for f_idx in 0..system.free_count {
        let off = f_idx * 36;
        invert_6x6_block(&diag[off..off + 36], &mut inv[off..off + 36]);
    }
    inv
}

/// Exact 12x12 global element stiffness matrix (row-major) matching `apply_k`.
fn element_global_k12(system: &FrameSystem, e: usize) -> [f64; 144] {
    let ro = e * 9;
    let r00 = system.rot[ro];
    let r01 = system.rot[ro + 1];
    let r02 = system.rot[ro + 2];
    let r10 = system.rot[ro + 3];
    let r11 = system.rot[ro + 4];
    let r12 = system.rot[ro + 5];
    let r20 = system.rot[ro + 6];
    let r21 = system.rot[ro + 7];
    let r22 = system.rot[ro + 8];

    let so = e * 6;
    let k_ax = system.stiff[so];
    let k_tor = system.stiff[so + 1];
    let ei12 = system.stiff[so + 2];
    let ei6 = system.stiff[so + 3];
    let ei4 = system.stiff[so + 4];
    let ei2 = system.stiff[so + 5];

    let mut k = [0.0f64; 144];
    for col in 0..12 {
        let (mut u0, mut u1, mut u2, mut u3, mut u4, mut u5) = (0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
        let (mut u6, mut u7, mut u8, mut u9, mut u10, mut u11) = (0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
        match col {
            0 => { u0 = r00; u1 = r10; u2 = r20; }
            1 => { u0 = r01; u1 = r11; u2 = r21; }
            2 => { u0 = r02; u1 = r12; u2 = r22; }
            3 => { u3 = r00; u4 = r10; u5 = r20; }
            4 => { u3 = r01; u4 = r11; u5 = r21; }
            5 => { u3 = r02; u4 = r12; u5 = r22; }
            6 => { u6 = r00; u7 = r10; u8 = r20; }
            7 => { u6 = r01; u7 = r11; u8 = r21; }
            8 => { u6 = r02; u7 = r12; u8 = r22; }
            9 => { u9 = r00; u10 = r10; u11 = r20; }
            10 => { u9 = r01; u10 = r11; u11 = r21; }
            _ => { u9 = r02; u10 = r12; u11 = r22; }
        }

        let f0 = k_ax * (u0 - u6);
        let f3 = k_tor * (u3 - u9);
        let duy = u1 - u7;
        let srz = u5 + u11;
        let f1 = ei12 * duy + ei6 * srz;
        let f5 = ei6 * duy + ei4 * u5 + ei2 * u11;
        let f11 = ei6 * duy + ei2 * u5 + ei4 * u11;
        let duz = u2 - u8;
        let sry = u4 + u10;
        let f2 = ei12 * duz - ei6 * sry;
        let f4 = -ei6 * duz + ei4 * u4 + ei2 * u10;
        let f10 = -ei6 * duz + ei2 * u4 + ei4 * u10;

        let g0 = r00 * f0 + r10 * f1 + r20 * f2;
        let g1 = r01 * f0 + r11 * f1 + r21 * f2;
        let g2 = r02 * f0 + r12 * f1 + r22 * f2;
        let g3 = r00 * f3 + r10 * f4 + r20 * f5;
        let g4 = r01 * f3 + r11 * f4 + r21 * f5;
        let g5 = r02 * f3 + r12 * f4 + r22 * f5;
        let g6 = -g0;
        let g7 = -g1;
        let g8 = -g2;
        let g9 = r00 * (-f3) + r10 * f10 + r20 * f11;
        let g10 = r01 * (-f3) + r11 * f10 + r21 * f11;
        let g11 = r02 * (-f3) + r12 * f10 + r22 * f11;

        let gs = [g0, g1, g2, g3, g4, g5, g6, g7, g8, g9, g10, g11];
        for row in 0..12 {
            k[row * 12 + col] = gs[row];
        }
    }
    k
}

struct SparseLdl {
    /// Mapping from local node index `0..node_count` to global `free_idx`.
    global_nodes: Vec<usize>,
    /// Minimum-degree permutation: `perm[new_node] = old_local_node`.
    perm: Vec<usize>,
    lp: Vec<usize>,
    li: Vec<usize>,
    lx: Vec<f64>,
    d: Vec<f64>,
}

const MAX_LDL_COMPONENT_NODES: usize = 8000;
const MAX_LDL_FILL_EDGES: usize = 400_000;

fn minimum_degree_order(n: usize, edges: &[(usize, usize)]) -> Option<Vec<usize>> {
    if n <= 2 {
        return Some((0..n).collect());
    }
    if n > MAX_LDL_COMPONENT_NODES {
        return None;
    }
    let mut adj: Vec<Vec<usize>> = vec![Vec::new(); n];
    for &(u, v) in edges {
        if u != v {
            adj[u].push(v);
            adj[v].push(u);
        }
    }
    for list in &mut adj {
        list.sort_unstable();
        list.dedup();
    }
    let mut heap: BinaryHeap<Reverse<(usize, usize)>> = BinaryHeap::with_capacity(n);
    for (u, list) in adj.iter().enumerate() {
        heap.push(Reverse((list.len(), u)));
    }
    let mut alive = vec![true; n];
    let mut perm = Vec::with_capacity(n);
    let mut fill_edges = edges.len();

    while perm.len() < n {
        let mut best_u = usize::MAX;
        while let Some(Reverse((deg, u))) = heap.pop() {
            if alive[u] && adj[u].len() == deg {
                best_u = u;
                break;
            }
        }
        if best_u == usize::MAX {
            break;
        }
        alive[best_u] = false;
        perm.push(best_u);

        let nbrs = std::mem::take(&mut adj[best_u]);
        // Remove best_u from neighbors' adjacency lists.
        for &w in &nbrs {
            if let Ok(pos) = adj[w].binary_search(&best_u) {
                adj[w].remove(pos);
            }
        }
        // Connect remaining clique neighbors of best_u (exact graph elimination step).
        let len = nbrs.len();
        if len > 1 {
            fill_edges += (len * (len - 1)) / 2;
            if fill_edges > MAX_LDL_FILL_EDGES {
                return None;
            }
            for i in 0..len {
                let u = nbrs[i];
                for &v in &nbrs[i + 1..] {
                    if let Err(pos) = adj[u].binary_search(&v) {
                        adj[u].insert(pos, v);
                    }
                    if let Err(pos) = adj[v].binary_search(&u) {
                        adj[v].insert(pos, u);
                    }
                }
            }
        }
        for &w in &nbrs {
            if alive[w] {
                heap.push(Reverse((adj[w].len(), w)));
            }
        }
    }
    Some(perm)
}

impl SparseLdl {
    fn try_build(
        system: &FrameSystem,
        global_nodes: Vec<usize>,
        comp_elements: &[usize],
        local_of_global: &[usize],
    ) -> Option<Self> {
        let n_nodes = global_nodes.len();
        if n_nodes == 0 {
            return None;
        }
        let mut raw_edges: Vec<(usize, usize)> = Vec::with_capacity(comp_elements.len());
        let mut block_pairs: HashSet<(usize, usize)> = HashSet::new();
        for ni in 0..n_nodes {
            block_pairs.insert((ni, ni));
        }
        for &e in comp_elements {
            let fa = system.free_a[e];
            let fb = system.free_b[e];
            if fa >= 0 && fb >= 0 {
                let la = local_of_global[fa as usize];
                let lb = local_of_global[fb as usize];
                if la != lb {
                    let (lo, hi) = if la < lb { (la, lb) } else { (lb, la) };
                    if block_pairs.insert((lo, hi)) {
                        raw_edges.push((lo, hi));
                    }
                }
            }
        }

        let perm = minimum_degree_order(n_nodes, &raw_edges)?;
        let mut inv_perm = vec![0usize; n_nodes];
        for (new_idx, &old_idx) in perm.iter().enumerate() {
            inv_perm[old_idx] = new_idx;
        }

        // Build symmetric upper-triangle permuted block graph in node space,
        // then expand to scalar CSC upper triangle of dimension `dof = n_nodes * 6`.
        let mut permuted_upper_blocks: Vec<Vec<usize>> = vec![Vec::new(); n_nodes];
        for (u, v) in block_pairs {
            let pu = inv_perm[u];
            let pv = inv_perm[v];
            let (row_b, col_b) = if pu <= pv { (pu, pv) } else { (pv, pu) };
            permuted_upper_blocks[col_b].push(row_b);
        }
        for col_list in &mut permuted_upper_blocks {
            col_list.sort_unstable();
        }

        let dof = n_nodes * 6;
        let mut ap = Vec::with_capacity(dof + 1);
        let mut total_upper_nnz = 0usize;
        ap.push(0);
        for col_b in 0..n_nodes {
            let row_blocks = &permuted_upper_blocks[col_b];
            for local_col in 0..6 {
                let off_diag_rows = row_blocks.len().saturating_sub(1) * 6;
                // Diagonal block includes rows `0..=local_col`.
                let count = off_diag_rows + local_col + 1;
                total_upper_nnz += count;
                ap.push(total_upper_nnz);
            }
        }

        let mut ai = Vec::with_capacity(total_upper_nnz);
        for col_b in 0..n_nodes {
            let row_blocks = &permuted_upper_blocks[col_b];
            let off_diag_len = row_blocks.len().saturating_sub(1);
            for local_col in 0..6 {
                for &rb in &row_blocks[..off_diag_len] {
                    let row_base = rb * 6;
                    for lr in 0..6 {
                        ai.push(row_base + lr);
                    }
                }
                let diag_base = col_b * 6;
                for lr in 0..=local_col {
                    ai.push(diag_base + lr);
                }
            }
        }

        let mut ax = vec![0.0f64; total_upper_nnz];
        let mut max_diag = 0.0f64;
        // Scatter upper entries from elements directly into sorted CSC slots.
        let add_entry = |row_perm: usize, col_perm: usize, val: f64, ax: &mut [f64]| {
            let (r, c) = if row_perm <= col_perm {
                (row_perm, col_perm)
            } else {
                (col_perm, row_perm)
            };
            let start = ap[c];
            let end = ap[c + 1];
            if let Ok(offset) = ai[start..end].binary_search(&r) {
                ax[start + offset] += val;
            }
        };

        for &e in comp_elements {
            let fa = system.free_a[e];
            let fb = system.free_b[e];
            let k12 = element_global_k12(system, e);
            let pa = if fa >= 0 { Some(inv_perm[local_of_global[fa as usize]] * 6) } else { None };
            let pb = if fb >= 0 { Some(inv_perm[local_of_global[fb as usize]] * 6) } else { None };

            if let Some(pa_base) = pa {
                for r in 0..6 {
                    for c in r..6 {
                        add_entry(pa_base + r, pa_base + c, k12[r * 12 + c], &mut ax);
                    }
                }
            }
            if let Some(pb_base) = pb {
                for r in 0..6 {
                    for c in r..6 {
                        add_entry(pb_base + r, pb_base + c, k12[(6 + r) * 12 + (6 + c)], &mut ax);
                    }
                }
            }
            if let (Some(pa_base), Some(pb_base)) = (pa, pb) {
                for r in 0..6 {
                    for c in 0..6 {
                        add_entry(pa_base + r, pb_base + c, k12[r * 12 + (6 + c)], &mut ax);
                    }
                }
            }
        }

        for c in 0..dof {
            let diag_idx = ap[c + 1] - 1;
            if ax[diag_idx] > max_diag {
                max_diag = ax[diag_idx];
            }
        }
        if !(max_diag > 0.0) || !max_diag.is_finite() {
            return None;
        }
        let diag_tol = max_diag * 1e-14;

        // Timothy Davis LDL symbolic factorization.
        let mut parent = vec![-1isize; dof];
        let mut lnz = vec![0usize; dof];
        let mut flag = vec![0usize; dof];
        for k in 0..dof {
            let mark = k + 1;
            flag[k] = mark;
            parent[k] = -1;
            lnz[k] = 0;
            for p in ap[k]..ap[k + 1] {
                let mut i = ai[p];
                if i < k {
                    while flag[i] != mark {
                        lnz[i] += 1;
                        flag[i] = mark;
                        if parent[i] == -1 {
                            parent[i] = k as isize;
                            break;
                        }
                        i = parent[i] as usize;
                    }
                }
            }
        }
        let mut lp: Vec<usize> = Vec::with_capacity(dof + 1);
        lp.push(0usize);
        for k in 0..dof {
            let next = lp[k].checked_add(lnz[k])?;
            lp.push(next);
        }
        let nnz_l = lp[dof];

        // Timothy Davis LDL numeric factorization.
        let mut li = vec![0usize; nnz_l];
        let mut lx = vec![0.0f64; nnz_l];
        let mut d = vec![0.0f64; dof];
        let mut y = vec![0.0f64; dof];
        let mut pattern = vec![0usize; dof];
        flag.fill(0);
        lnz.fill(0);

        for k in 0..dof {
            let mark = k + 1;
            y[k] = 0.0;
            let mut top = dof;
            flag[k] = mark;
            lnz[k] = 0;

            for p in ap[k]..ap[k + 1] {
                let i = ai[p];
                if i <= k {
                    y[i] += ax[p];
                    let mut len = 0usize;
                    let mut cur = i;
                    while flag[cur] != mark {
                        pattern[len] = cur;
                        len += 1;
                        flag[cur] = mark;
                        let par = parent[cur];
                        if par < 0 {
                            break;
                        }
                        cur = par as usize;
                    }
                    while len > 0 {
                        len -= 1;
                        top -= 1;
                        pattern[top] = pattern[len];
                    }
                }
            }

            let mut dk = y[k];
            y[k] = 0.0;

            for pat_idx in top..dof {
                let i = pattern[pat_idx];
                let yi = y[i];
                y[i] = 0.0;
                let p_end = lp[i] + lnz[i];
                for p in lp[i]..p_end {
                    y[li[p]] -= lx[p] * yi;
                }
                let di = d[i];
                if !di.is_finite() || di.abs() <= diag_tol {
                    return None;
                }
                let l_ki = yi / di;
                dk -= l_ki * yi;
                li[p_end] = k;
                lx[p_end] = l_ki;
                lnz[i] += 1;
            }
            if !dk.is_finite() || dk <= diag_tol {
                return None;
            }
            d[k] = dk;
        }

        Some(Self {
            global_nodes,
            perm,
            lp,
            li,
            lx,
            d,
        })
    }

    fn solve_into(&self, global_rhs: &[f64], global_u: &mut [f64]) {
        let n_nodes = self.global_nodes.len();
        let dof = n_nodes * 6;
        let mut x = vec![0.0f64; dof];
        for (new_node, &old_local) in self.perm.iter().enumerate() {
            let g_src = self.global_nodes[old_local] * 6;
            let x_dst = new_node * 6;
            x[x_dst..x_dst + 6].copy_from_slice(&global_rhs[g_src..g_src + 6]);
        }

        // L solve (forward substitution)
        for k in 0..dof {
            let xk = x[k];
            if xk == 0.0 {
                continue;
            }
            for p in self.lp[k]..self.lp[k + 1] {
                x[self.li[p]] -= self.lx[p] * xk;
            }
        }
        // D^-1 solve
        for k in 0..dof {
            x[k] /= self.d[k];
        }
        // L^T solve (back substitution)
        for k in (0..dof).rev() {
            let mut s = x[k];
            for p in self.lp[k]..self.lp[k + 1] {
                s -= self.lx[p] * x[self.li[p]];
            }
            x[k] = s;
        }

        for (new_node, &old_local) in self.perm.iter().enumerate() {
            let g_dst = self.global_nodes[old_local] * 6;
            let x_src = new_node * 6;
            global_u[g_dst..g_dst + 6].copy_from_slice(&x[x_src..x_src + 6]);
        }
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct FaerBuildStats {
    pub triplets_ms: f64,
    pub symbolic_ms: f64,
    pub numeric_ms: f64,
    pub reused_symbolic: bool,
}

type SymbolicCacheEntry = (u64, Vec<usize>, Vec<usize>, SymbolicLlt<usize>);
static FAER_SYMBOLIC_CACHE: LazyLock<Mutex<Option<SymbolicCacheEntry>>> =
    LazyLock::new(|| Mutex::new(None));

fn topology_hash(free_a: &[i32], free_b: &[i32]) -> u64 {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    free_a.hash(&mut hasher);
    free_b.hash(&mut hasher);
    hasher.finish()
}

fn build_faer_llt(system: &FrameSystem) -> (Option<Llt<usize, f64>>, FaerBuildStats) {
    build_faer_llt_with_diag(system, &[])
}

fn build_faer_llt_with_diag(
    system: &FrameSystem,
    diag_add: &[f64],
) -> (Option<Llt<usize, f64>>, FaerBuildStats) {
    let mut stats = FaerBuildStats::default();
    let Some(dof) = system.free_count.checked_mul(6) else {
        return (None, stats);
    };
    if dof == 0 || system.element_count == 0 {
        return (None, stats);
    }
    let t0 = std::time::Instant::now();
    let mut triplets: Vec<Triplet<usize, usize, f64>> =
        Vec::with_capacity(system.element_count * 78 + diag_add.len());
    let mut push_sym = |a: usize, b: usize, v: f64| {
        if v == 0.0 {
            return;
        }
        let (r, c) = if a >= b { (a, b) } else { (b, a) };
        triplets.push(Triplet::new(r, c, v));
    };
    for e in 0..system.element_count {
        let fa = system.free_a[e];
        let fb = system.free_b[e];
        let k12 = element_global_k12(system, e);
        if fa >= 0 {
            let base = fa as usize * 6;
            for r in 0..6 {
                for c in r..6 {
                    push_sym(base + r, base + c, k12[r * 12 + c]);
                }
            }
        }
        if fb >= 0 {
            let base = fb as usize * 6;
            for r in 0..6 {
                for c in r..6 {
                    push_sym(base + r, base + c, k12[(6 + r) * 12 + (6 + c)]);
                }
            }
        }
        if fa >= 0 && fb >= 0 {
            let ba = fa as usize * 6;
            let bb = fb as usize * 6;
            for r in 0..6 {
                for c in 0..6 {
                    push_sym(ba + r, bb + c, k12[r * 12 + (6 + c)]);
                }
            }
        }
    }
    if diag_add.len() == dof {
        for (i, &v) in diag_add.iter().enumerate() {
            if v != 0.0 {
                triplets.push(Triplet::new(i, i, v));
            }
        }
    }
    let Ok(mat) = SparseColMat::<usize, f64>::try_new_from_triplets(dof, dof, &triplets) else {
        return (None, stats);
    };
    stats.triplets_ms = t0.elapsed().as_secs_f64() * 1000.0;

    let t1 = std::time::Instant::now();
    let hash = topology_hash(&system.free_a, &system.free_b);
    let sym_ref = mat.symbolic();
    let col_ptr = sym_ref.col_ptr();
    let row_idx = sym_ref.row_idx();
    let cached = {
        let guard = FAER_SYMBOLIC_CACHE.lock().unwrap();
        if let Some((cached_hash, cached_col, cached_row, cached_sym)) = guard.as_ref() {
            if *cached_hash == hash
                && cached_col.as_slice() == col_ptr
                && cached_row.as_slice() == row_idx
            {
                Some(cached_sym.clone())
            } else {
                None
            }
        } else {
            None
        }
    };
    let symbolic = if let Some(sym) = cached {
        stats.reused_symbolic = true;
        sym
    } else {
        let Ok(sym) = SymbolicLlt::try_new(sym_ref, Side::Lower) else {
            return (None, stats);
        };
        let mut guard = FAER_SYMBOLIC_CACHE.lock().unwrap();
        *guard = Some((hash, col_ptr.to_vec(), row_idx.to_vec(), sym.clone()));
        sym
    };
    stats.symbolic_ms = t1.elapsed().as_secs_f64() * 1000.0;

    let t2 = std::time::Instant::now();
    let llt = Llt::try_new_with_symbolic(symbolic, mat.as_ref(), Side::Lower).ok();
    stats.numeric_ms = t2.elapsed().as_secs_f64() * 1000.0;
    (llt, stats)
}

const WOODBURY_MAX_MODES_SMALL_COMP: usize = 32;
const WOODBURY_MAX_MODES_FULL: usize = 16;

/// Dense symmetric positive-definite Cholesky solve `A X = B` in place.
/// `a` is row-major `m × m` (only lower triangle read), `b` is row-major `m × nrhs`.
fn dense_cholesky_solve(a: &mut [f64], m: usize, b: &mut [f64], nrhs: usize) -> bool {
    for i in 0..m {
        for j in 0..=i {
            let mut sum = a[i * m + j];
            for k in 0..j {
                sum -= a[i * m + k] * a[j * m + k];
            }
            if i == j {
                if !sum.is_finite() || sum <= 1e-18 {
                    return false;
                }
                a[i * m + j] = sum.sqrt();
            } else {
                a[i * m + j] = sum / a[j * m + j];
            }
        }
    }
    // Forward substitution: L Y = B
    for i in 0..m {
        let diag = a[i * m + i];
        for c in 0..nrhs {
            let mut sum = b[i * nrhs + c];
            for k in 0..i {
                sum -= a[i * m + k] * b[k * nrhs + c];
            }
            b[i * nrhs + c] = sum / diag;
        }
    }
    // Back substitution: L^T X = Y
    for i in (0..m).rev() {
        let diag = a[i * m + i];
        for c in 0..nrhs {
            let mut sum = b[i * nrhs + c];
            for k in (i + 1)..m {
                sum -= a[k * m + i] * b[k * nrhs + c];
            }
            b[i * nrhs + c] = sum / diag;
        }
    }
    true
}

/// Exact Sherman-Morrison-Woodbury solve for `(K + diag(d)) U = B` where `d`
/// is strictly positive at `active_idx` and zero elsewhere.
/// `solve_base` solves `K X = X` in place for column-major `dof × ncols`.
fn woodbury_solve_diag(
    dof: usize,
    active_idx: &[usize],
    diag_add: &[f64],
    rhs_all: &[f64],
    rhs_count: usize,
    mut solve_base: impl FnMut(&mut [f64], usize),
) -> Option<Vec<f64>> {
    let m = active_idx.len();
    let total_cols = rhs_count + m;
    let mut work = vec![0.0f64; dof * total_cols];
    work[..dof * rhs_count].copy_from_slice(&rhs_all[..dof * rhs_count]);
    for (k, &idx) in active_idx.iter().enumerate() {
        work[(rhs_count + k) * dof + idx] = 1.0;
    }
    solve_base(&mut work, total_cols);

    let w_offset = rhs_count * dof;
    let mut s = vec![0.0f64; m * m];
    for r in 0..m {
        let ir = active_idx[r];
        let d_val = diag_add[ir];
        if !d_val.is_finite() || d_val <= 0.0 {
            return None;
        }
        for c in 0..=r {
            let val = work[w_offset + c * dof + ir];
            s[r * m + c] = if r == c { val + 1.0 / d_val } else { val };
        }
    }

    let mut y = vec![0.0f64; m * rhs_count];
    for r in 0..m {
        let ir = active_idx[r];
        for c in 0..rhs_count {
            y[r * rhs_count + c] = work[c * dof + ir];
        }
    }
    if !dense_cholesky_solve(&mut s, m, &mut y, rhs_count) {
        return None;
    }

    let mut out = vec![0.0f64; dof * rhs_count];
    out.copy_from_slice(&work[..dof * rhs_count]);
    for c in 0..rhs_count {
        let out_col = &mut out[c * dof..(c + 1) * dof];
        for k in 0..m {
            let coeff = y[k * rhs_count + c];
            if coeff == 0.0 {
                continue;
            }
            let w_col = &work[w_offset + k * dof..w_offset + (k + 1) * dof];
            for i in 0..dof {
                out_col[i] -= coeff * w_col[i];
            }
        }
    }
    Some(out)
}

/// Cached assembled lower-triangular sparse matrix and symbolic Cholesky factor
/// so repeated `solve_diag_batch` calls only copy values and add diagonal entries.
struct CachedFaerBase {
    mat: SparseColMat<usize, f64>,
    symbolic: SymbolicLlt<usize>,
    diag_val_pos: Vec<usize>,
}

fn build_cached_faer_base(system: &FrameSystem) -> Option<CachedFaerBase> {
    let dof = system.free_count.checked_mul(6)?;
    if dof == 0 || system.element_count == 0 {
        return None;
    }
    let mut triplets: Vec<Triplet<usize, usize, f64>> =
        Vec::with_capacity(system.element_count * 78 + dof);
    let mut push_sym = |a: usize, b: usize, v: f64| {
        if v == 0.0 {
            return;
        }
        let (r, c) = if a >= b { (a, b) } else { (b, a) };
        triplets.push(Triplet::new(r, c, v));
    };
    for e in 0..system.element_count {
        let fa = system.free_a[e];
        let fb = system.free_b[e];
        let k12 = element_global_k12(system, e);
        if fa >= 0 {
            let base = fa as usize * 6;
            for r in 0..6 {
                for c in r..6 {
                    push_sym(base + r, base + c, k12[r * 12 + c]);
                }
            }
        }
        if fb >= 0 {
            let base = fb as usize * 6;
            for r in 0..6 {
                for c in r..6 {
                    push_sym(base + r, base + c, k12[(6 + r) * 12 + (6 + c)]);
                }
            }
        }
        if fa >= 0 && fb >= 0 {
            let ba = fa as usize * 6;
            let bb = fb as usize * 6;
            for r in 0..6 {
                for c in 0..6 {
                    push_sym(ba + r, bb + c, k12[r * 12 + (6 + c)]);
                }
            }
        }
    }
    // Guarantee every diagonal entry exists so updates only index `diag_val_pos`.
    for i in 0..dof {
        triplets.push(Triplet::new(i, i, 0.0));
    }
    let mat = SparseColMat::<usize, f64>::try_new_from_triplets(dof, dof, &triplets).ok()?;
    let col_ptr = mat.symbolic().col_ptr();
    let row_idx = mat.symbolic().row_idx();
    let mut diag_val_pos = vec![0usize; dof];
    for col in 0..dof {
        let start = col_ptr[col];
        let end = col_ptr[col + 1];
        let pos = row_idx[start..end]
            .iter()
            .position(|&r| r == col)
            .map(|rel| start + rel)?;
        diag_val_pos[col] = pos;
    }

    let hash = topology_hash(&system.free_a, &system.free_b);
    let cached = {
        let guard = FAER_SYMBOLIC_CACHE.lock().unwrap();
        if let Some((cached_hash, cached_col, cached_row, cached_sym)) = guard.as_ref() {
            if *cached_hash == hash
                && cached_col.as_slice() == col_ptr
                && cached_row.as_slice() == row_idx
            {
                Some(cached_sym.clone())
            } else {
                None
            }
        } else {
            None
        }
    };
    let symbolic = if let Some(sym) = cached {
        sym
    } else {
        let sym = SymbolicLlt::try_new(mat.symbolic(), Side::Lower).ok()?;
        let mut guard = FAER_SYMBOLIC_CACHE.lock().unwrap();
        *guard = Some((hash, col_ptr.to_vec(), row_idx.to_vec(), sym.clone()));
        sym
    };

    Some(CachedFaerBase {
        mat,
        symbolic,
        diag_val_pos,
    })
}

/// Pre-factored frame solver cached alongside a support graph across layers.
pub struct PreparedFrameSystem {
    pub system: FrameSystem,
    direct_components: Option<Vec<SparseLdl>>,
    faer_llt: Option<Llt<usize, f64>>,
    cached_faer_base: Mutex<Option<Option<CachedFaerBase>>>,
    pub faer_build_stats: Option<FaerBuildStats>,
    inv_diag: Vec<f64>,
}

impl PreparedFrameSystem {
    pub fn build(system: FrameSystem) -> Self {
        let direct_components = build_direct_components(&system);
        let (faer_llt, faer_build_stats) = if direct_components.is_none() && system.free_count > 0 {
            let (llt, stats) = build_faer_llt(&system);
            (llt, Some(stats))
        } else {
            (None, None)
        };
        let inv_diag = if direct_components.is_none()
            && faer_llt.is_none()
            && system.free_count > 0
            && system.inv_diag.iter().all(|&v| v == 0.0)
        {
            build_inv_diag_from_elements(&system)
        } else {
            Vec::new()
        };
        Self {
            system,
            direct_components,
            faer_llt,
            cached_faer_base: Mutex::new(None),
            faer_build_stats,
            inv_diag,
        }
    }

    fn verify_diag_batch(
        &self,
        diag_add: &[f64],
        rhs_all: &[f64],
        rhs_count: usize,
        max_iter: usize,
        u: &mut [f64],
    ) -> Vec<bool> {
        let dof = self.system.free_count * 6;
        let mut conv = Vec::with_capacity(rhs_count);
        let mut ku = vec![0.0; dof];
        for col in 0..rhs_count {
            let b = &rhs_all[col * dof..(col + 1) * dof];
            let x = &mut u[col * dof..(col + 1) * dof];
            let mut rhs_norm_sq = 0.0;
            for &v in b {
                rhs_norm_sq += v * v;
            }
            if rhs_norm_sq <= 1e-20 {
                x.fill(0.0);
                conv.push(true);
                continue;
            }
            apply_k(&self.system, x, &mut ku);
            let mut res_norm_sq = 0.0;
            for i in 0..dof {
                let ri = b[i] - (ku[i] + diag_add[i] * x[i]);
                res_norm_sq += ri * ri;
            }
            if res_norm_sq.is_finite() && res_norm_sq <= 1e-10 * rhs_norm_sq {
                conv.push(true);
            } else {
                let (c, polished) = solve_frame_cg_diag_from(
                    &self.system,
                    diag_add,
                    b,
                    max_iter,
                    Some(x.to_vec()),
                );
                x.copy_from_slice(&polished);
                conv.push(c);
            }
        }
        conv
    }

    fn factor_with_cached_base(&self, diag_add: &[f64]) -> Option<Llt<usize, f64>> {
        let mut guard = self.cached_faer_base.lock().unwrap();
        if guard.is_none() {
            *guard = Some(build_cached_faer_base(&self.system));
        }
        let base = guard.as_ref()?.as_ref()?;
        let mut vals = base.mat.val().to_vec();
        for (i, &d) in diag_add.iter().enumerate() {
            if d != 0.0 {
                vals[base.diag_val_pos[i]] += d;
            }
        }
        let mat =
            faer::sparse::SparseColMatRef::new(base.mat.symbolic(), vals.as_slice());
        Llt::try_new_with_symbolic(base.symbolic.clone(), mat, Side::Lower).ok()
    }

    pub fn has_direct_factor(&self) -> bool {
        self.direct_components.is_some() || self.faer_llt.is_some()
    }

    pub fn solve(&self, rhs: &[f64], max_iter: usize) -> (bool, Vec<f64>) {
        // Preserve explicit small-iteration diagnostic/test caps (e.g. `maxCgIterations: 1`).
        if max_iter <= 5 {
            return solve_frame_cg(&self.system, rhs, max_iter);
        }
        let dof = self.system.free_count * 6;
        if dof == 0 {
            return (true, Vec::new());
        }
        let mut rhs_norm_sq = 0.0;
        for &v in rhs {
            rhs_norm_sq += v * v;
        }
        if rhs_norm_sq <= 1e-20 {
            return (true, vec![0.0; dof]);
        }

        if let Some(components) = &self.direct_components {
            let mut u = vec![0.0; dof];
            if components.len() >= 4 && dof >= 1024 {
                let solved: Vec<(&SparseLdl, Vec<f64>)> = components
                    .par_iter()
                    .map(|comp| {
                        let c_dof = comp.global_nodes.len() * 6;
                        let mut cu = vec![0.0f64; c_dof];
                        let mut cx = vec![0.0f64; c_dof];
                        for (new_node, &old_local) in comp.perm.iter().enumerate() {
                            let g_src = comp.global_nodes[old_local] * 6;
                            let x_dst = new_node * 6;
                            cx[x_dst..x_dst + 6].copy_from_slice(&rhs[g_src..g_src + 6]);
                        }
                        for k in 0..c_dof {
                            let xk = cx[k];
                            if xk == 0.0 {
                                continue;
                            }
                            for p in comp.lp[k]..comp.lp[k + 1] {
                                cx[comp.li[p]] -= comp.lx[p] * xk;
                            }
                        }
                        for k in 0..c_dof {
                            cx[k] /= comp.d[k];
                        }
                        for k in (0..c_dof).rev() {
                            let mut s = cx[k];
                            for p in comp.lp[k]..comp.lp[k + 1] {
                                s -= comp.lx[p] * cx[comp.li[p]];
                            }
                            cx[k] = s;
                        }
                        for (new_node, &old_local) in comp.perm.iter().enumerate() {
                            let l_dst = old_local * 6;
                            let x_src = new_node * 6;
                            cu[l_dst..l_dst + 6].copy_from_slice(&cx[x_src..x_src + 6]);
                        }
                        (comp, cu)
                    })
                    .collect();
                for (comp, cu) in solved {
                    for (local_node, &global_node) in comp.global_nodes.iter().enumerate() {
                        let g_dst = global_node * 6;
                        let l_src = local_node * 6;
                        u[g_dst..g_dst + 6].copy_from_slice(&cu[l_src..l_src + 6]);
                    }
                }
            } else {
                for comp in components {
                    comp.solve_into(rhs, &mut u);
                }
            }

            // One-shot residual check + warm-started PCG polish if extreme
            // ill-conditioning lost float64 digits during factorization.
            let mut ku = vec![0.0; dof];
            apply_k(&self.system, &u, &mut ku);
            let mut res_norm_sq = 0.0;
            for i in 0..dof {
                let ri = rhs[i] - ku[i];
                res_norm_sq += ri * ri;
            }
            if res_norm_sq.is_finite() && res_norm_sq <= 1e-10 * rhs_norm_sq {
                return (true, u);
            }
            return solve_frame_cg_from(&self.system, rhs, max_iter, Some(u), None);
        }

        if let Some(llt) = &self.faer_llt {
            let mut u = rhs.to_vec();
            let rhs_mat = MatMut::from_column_major_slice_mut(&mut u, dof, 1);
            llt.solve_in_place_with_conj(Conj::No, rhs_mat);
            let mut ku = vec![0.0; dof];
            apply_k(&self.system, &u, &mut ku);
            let mut res_norm_sq = 0.0;
            for i in 0..dof {
                let ri = rhs[i] - ku[i];
                res_norm_sq += ri * ri;
            }
            if res_norm_sq.is_finite() && res_norm_sq <= 1e-10 * rhs_norm_sq {
                return (true, u);
            }
            return solve_frame_cg_from(&self.system, rhs, max_iter, Some(u), None);
        }

        let cached_inv = if !self.inv_diag.is_empty() {
            Some(self.inv_diag.as_slice())
        } else {
            None
        };
        solve_frame_cg_from(&self.system, rhs, max_iter, None, cached_inv)
    }

    /// Solve `rhs_count` column-major RHS vectors in one pass. Uses `faer`'s
    /// multi-RHS triangular solve when available so the L factor is read once.
    pub fn solve_batch(
        &self,
        rhs_all: &[f64],
        rhs_count: usize,
        max_iter: usize,
    ) -> (Vec<bool>, Vec<f64>) {
        let dof = self.system.free_count * 6;
        if rhs_count == 0 || dof == 0 {
            return (vec![true; rhs_count], vec![0.0; dof * rhs_count]);
        }
        if rhs_count == 1 || max_iter <= 5 {
            let mut conv = Vec::with_capacity(rhs_count);
            let mut out = vec![0.0; dof * rhs_count];
            for col in 0..rhs_count {
                let src = &rhs_all[col * dof..(col + 1) * dof];
                let (c, u) = self.solve(src, max_iter);
                conv.push(c);
                out[col * dof..(col + 1) * dof].copy_from_slice(&u);
            }
            return (conv, out);
        }

        if let Some(llt) = &self.faer_llt {
            let mut u = rhs_all.to_vec();
            let rhs_mat = MatMut::from_column_major_slice_mut(&mut u, dof, rhs_count);
            llt.solve_in_place_with_conj(Conj::No, rhs_mat);
            let mut conv = Vec::with_capacity(rhs_count);
            let mut ku = vec![0.0; dof];
            for col in 0..rhs_count {
                let b = &rhs_all[col * dof..(col + 1) * dof];
                let x = &mut u[col * dof..(col + 1) * dof];
                let mut rhs_norm_sq = 0.0;
                for &v in b {
                    rhs_norm_sq += v * v;
                }
                if rhs_norm_sq <= 1e-20 {
                    x.fill(0.0);
                    conv.push(true);
                    continue;
                }
                apply_k(&self.system, x, &mut ku);
                let mut res_norm_sq = 0.0;
                for i in 0..dof {
                    let ri = b[i] - ku[i];
                    res_norm_sq += ri * ri;
                }
                if res_norm_sq.is_finite() && res_norm_sq <= 1e-10 * rhs_norm_sq {
                    conv.push(true);
                } else {
                    let (c, polished) =
                        solve_frame_cg_from(&self.system, b, max_iter, Some(x.to_vec()), None);
                    x.copy_from_slice(&polished);
                    conv.push(c);
                }
            }
            return (conv, u);
        }

        let mut conv = Vec::with_capacity(rhs_count);
        let mut out = vec![0.0; dof * rhs_count];
        for col in 0..rhs_count {
            let src = &rhs_all[col * dof..(col + 1) * dof];
            let (c, u) = self.solve(src, max_iter);
            conv.push(c);
            out[col * dof..(col + 1) * dof].copy_from_slice(&u);
        }
        (conv, out)
    }

    /// Solve `(K + diag(diag_add)) u = rhs` for `rhs_count` column-major RHS
    /// vectors. Reuses the cached symbolic Cholesky ordering when available.
    pub fn solve_diag_batch(
        &self,
        diag_add: &[f64],
        rhs_all: &[f64],
        rhs_count: usize,
        max_iter: usize,
    ) -> (Vec<bool>, Vec<f64>) {
        let dof = self.system.free_count * 6;
        if rhs_count == 0 || dof == 0 {
            return (vec![true; rhs_count], vec![0.0; dof * rhs_count]);
        }
        if diag_add.len() != dof || diag_add.iter().all(|&v| v == 0.0) {
            return self.solve_batch(rhs_all, rhs_count, max_iter);
        }

        // Fast path 1: per-component dispatch using cached SparseLdl factors.
        // Inactive components are skipped, unmodified components solve directly,
        // and components with few diagonal additions use exact Woodbury.
        if let Some(components) = &self.direct_components {
            let mut u = vec![0.0f64; dof * rhs_count];
            let mut all_handled = true;
            for comp in components {
                let c_dof = comp.global_nodes.len() * 6;
                let mut has_rhs = false;
                let mut local_active: Vec<usize> = Vec::new();
                let mut local_diag_ok = true;
                for (li, &gn) in comp.global_nodes.iter().enumerate() {
                    let g_base = gn * 6;
                    for d in 0..6 {
                        let gi = g_base + d;
                        let dv = diag_add[gi];
                        if dv != 0.0 {
                            if dv > 0.0 && dv.is_finite() {
                                local_active.push(li * 6 + d);
                            } else {
                                local_diag_ok = false;
                            }
                        }
                        if !has_rhs {
                            for col in 0..rhs_count {
                                if rhs_all[col * dof + gi] != 0.0 {
                                    has_rhs = true;
                                    break;
                                }
                            }
                        }
                    }
                }
                if !has_rhs {
                    continue;
                }
                if local_active.is_empty() && local_diag_ok {
                    for col in 0..rhs_count {
                        let src = &rhs_all[col * dof..(col + 1) * dof];
                        let dst = &mut u[col * dof..(col + 1) * dof];
                        comp.solve_into(src, dst);
                    }
                    continue;
                }
                let max_modes = if components.len() > 1 && c_dof * 2 <= dof {
                    WOODBURY_MAX_MODES_SMALL_COMP
                } else {
                    WOODBURY_MAX_MODES_FULL
                };
                if !local_diag_ok || local_active.len() > max_modes {
                    all_handled = false;
                    break;
                }
                let mut local_rhs = vec![0.0f64; c_dof * rhs_count];
                let mut local_diag = vec![0.0f64; c_dof];
                for (li, &gn) in comp.global_nodes.iter().enumerate() {
                    let g_base = gn * 6;
                    let l_base = li * 6;
                    local_diag[l_base..l_base + 6].copy_from_slice(&diag_add[g_base..g_base + 6]);
                    for col in 0..rhs_count {
                        local_rhs[col * c_dof + l_base..col * c_dof + l_base + 6]
                            .copy_from_slice(&rhs_all[col * dof + g_base..col * dof + g_base + 6]);
                    }
                }
                let Some(local_u) = woodbury_solve_diag(
                    c_dof,
                    &local_active,
                    &local_diag,
                    &local_rhs,
                    rhs_count,
                    |work, ncols| {
                        // Reuse component's LDL^T in place across all columns.
                        let mut x = vec![0.0f64; c_dof];
                        for col in 0..ncols {
                            let c_slice = &mut work[col * c_dof..(col + 1) * c_dof];
                            for (new_node, &old_local) in comp.perm.iter().enumerate() {
                                let src = old_local * 6;
                                let dst = new_node * 6;
                                x[dst..dst + 6].copy_from_slice(&c_slice[src..src + 6]);
                            }
                            for k in 0..c_dof {
                                let xk = x[k];
                                if xk == 0.0 {
                                    continue;
                                }
                                for p in comp.lp[k]..comp.lp[k + 1] {
                                    x[comp.li[p]] -= comp.lx[p] * xk;
                                }
                            }
                            for k in 0..c_dof {
                                x[k] /= comp.d[k];
                            }
                            for k in (0..c_dof).rev() {
                                let mut s = x[k];
                                for p in comp.lp[k]..comp.lp[k + 1] {
                                    s -= comp.lx[p] * x[comp.li[p]];
                                }
                                x[k] = s;
                            }
                            for (new_node, &old_local) in comp.perm.iter().enumerate() {
                                let dst = old_local * 6;
                                let src = new_node * 6;
                                c_slice[dst..dst + 6].copy_from_slice(&x[src..src + 6]);
                            }
                        }
                    },
                ) else {
                    all_handled = false;
                    break;
                };
                for (li, &gn) in comp.global_nodes.iter().enumerate() {
                    let g_base = gn * 6;
                    let l_base = li * 6;
                    for col in 0..rhs_count {
                        u[col * dof + g_base..col * dof + g_base + 6]
                            .copy_from_slice(&local_u[col * c_dof + l_base..col * c_dof + l_base + 6]);
                    }
                }
            }
            if all_handled {
                let conv = self.verify_diag_batch(diag_add, rhs_all, rhs_count, max_iter, &mut u);
                return (conv, u);
            }
        }

        // Fast path 2: exact Woodbury using the cached faer Cholesky factor.
        if let Some(llt) = &self.faer_llt {
            let mut active_idx = Vec::new();
            let mut all_pos = true;
            for (i, &dv) in diag_add.iter().enumerate() {
                if dv != 0.0 {
                    if dv > 0.0 && dv.is_finite() {
                        active_idx.push(i);
                        if active_idx.len() > WOODBURY_MAX_MODES_FULL {
                            break;
                        }
                    } else {
                        all_pos = false;
                        break;
                    }
                }
            }
            if all_pos && active_idx.len() <= WOODBURY_MAX_MODES_FULL {
                if let Some(mut u) = woodbury_solve_diag(
                    dof,
                    &active_idx,
                    diag_add,
                    rhs_all,
                    rhs_count,
                    |work, ncols| {
                        let mat = MatMut::from_column_major_slice_mut(work, dof, ncols);
                        llt.solve_in_place_with_conj(Conj::No, mat);
                    },
                ) {
                    let conv =
                        self.verify_diag_batch(diag_add, rhs_all, rhs_count, max_iter, &mut u);
                    return (conv, u);
                }
            }
        }

        // Fallback: numeric Cholesky over cached base matrix values (no triplet rebuild).
        let llt_opt = self.factor_with_cached_base(diag_add);
        if let Some(llt) = llt_opt {
            let mut u = rhs_all.to_vec();
            let rhs_mat = MatMut::from_column_major_slice_mut(&mut u, dof, rhs_count);
            llt.solve_in_place_with_conj(Conj::No, rhs_mat);
            let conv = self.verify_diag_batch(diag_add, rhs_all, rhs_count, max_iter, &mut u);
            return (conv, u);
        }

        let mut conv = Vec::with_capacity(rhs_count);
        let mut out = vec![0.0; dof * rhs_count];
        for col in 0..rhs_count {
            let src = &rhs_all[col * dof..(col + 1) * dof];
            let (c, u) = solve_frame_cg_diag_from(&self.system, diag_add, src, max_iter, None);
            conv.push(c);
            out[col * dof..(col + 1) * dof].copy_from_slice(&u);
        }
        (conv, out)
    }
}

fn find_root(parent: &mut [usize], mut x: usize) -> usize {
    while parent[x] != x {
        parent[x] = parent[parent[x]];
        x = parent[x];
    }
    x
}

fn union_nodes(parent: &mut [usize], a: usize, b: usize) {
    let ra = find_root(parent, a);
    let rb = find_root(parent, b);
    if ra != rb {
        if ra < rb {
            parent[rb] = ra;
        } else {
            parent[ra] = rb;
        }
    }
}

fn build_direct_components(system: &FrameSystem) -> Option<Vec<SparseLdl>> {
    let n = system.free_count;
    if n == 0 || system.element_count == 0 {
        return Some(Vec::new());
    }
    let mut parent: Vec<usize> = (0..n).collect();
    for e in 0..system.element_count {
        let fa = system.free_a[e];
        let fb = system.free_b[e];
        if fa >= 0 && fb >= 0 {
            union_nodes(&mut parent, fa as usize, fb as usize);
        }
    }

    let mut comp_id_by_root = vec![usize::MAX; n];
    let mut comp_nodes: Vec<Vec<usize>> = Vec::new();
    let mut local_of_global = vec![0usize; n];
    for node in 0..n {
        let r = find_root(&mut parent, node);
        let cid = if comp_id_by_root[r] == usize::MAX {
            let next = comp_nodes.len();
            comp_id_by_root[r] = next;
            comp_nodes.push(Vec::new());
            next
        } else {
            comp_id_by_root[r]
        };
        local_of_global[node] = comp_nodes[cid].len();
        comp_nodes[cid].push(node);
    }

    let mut comp_elements: Vec<Vec<usize>> = vec![Vec::new(); comp_nodes.len()];
    for e in 0..system.element_count {
        let anchor = if system.free_a[e] >= 0 {
            system.free_a[e] as usize
        } else if system.free_b[e] >= 0 {
            system.free_b[e] as usize
        } else {
            continue;
        };
        let r = find_root(&mut parent, anchor);
        comp_elements[comp_id_by_root[r]].push(e);
    }

    let built: Vec<Option<SparseLdl>> = comp_nodes
        .into_par_iter()
        .zip(comp_elements.into_par_iter())
        .map(|(nodes, elems)| SparseLdl::try_build(system, nodes, &elems, &local_of_global))
        .collect();

    built.into_iter().collect()
}

/// Solve the frame system for one RHS with the same block-Jacobi PCG loop as
/// the worker's JS path. Returns `(converged, displacement)`.
pub fn solve_frame_cg(
    system: &FrameSystem,
    rhs: &[f64],
    max_iter: usize,
) -> (bool, Vec<f64>) {
    solve_frame_cg_from(system, rhs, max_iter, None, None)
}

fn solve_frame_cg_from(
    system: &FrameSystem,
    rhs: &[f64],
    max_iter: usize,
    initial_u: Option<Vec<f64>>,
    cached_inv_diag: Option<&[f64]>,
) -> (bool, Vec<f64>) {
    let dof = system.free_count * 6;
    let mut u = initial_u.unwrap_or_else(|| vec![0.0; dof]);
    let mut r = vec![0.0; dof];
    let mut z = vec![0.0; dof];
    let mut p = vec![0.0; dof];
    let mut ap = vec![0.0; dof];

    let mut rhs_norm_sq = 0.0;
    for i in 0..dof {
        rhs_norm_sq += rhs[i] * rhs[i];
    }
    if rhs_norm_sq <= 1e-20 {
        u.fill(0.0);
        return (true, u);
    }

    if u.iter().any(|&v| v != 0.0) {
        apply_k(system, &u, &mut ap);
        let mut r_norm_sq = 0.0;
        for i in 0..dof {
            r[i] = rhs[i] - ap[i];
            r_norm_sq += r[i] * r[i];
        }
        if r_norm_sq <= 1e-10 * rhs_norm_sq {
            return (true, u);
        }
    } else {
        r.copy_from_slice(rhs);
    }

    let owned_inv_diag;
    let inv_diag: &[f64] = if let Some(cached) = cached_inv_diag {
        cached
    } else if system.free_count > 0 && system.inv_diag.iter().all(|&v| v == 0.0) {
        owned_inv_diag = build_inv_diag_from_elements(system);
        &owned_inv_diag
    } else {
        &system.inv_diag
    };

    apply_precond_blocks(inv_diag, system.free_count, &r, &mut z);
    p.copy_from_slice(&z);
    let mut rz_old = 0.0;
    for i in 0..dof {
        rz_old += r[i] * z[i];
    }
    let tol_sq = 1e-10 * rhs_norm_sq;

    for _ in 0..max_iter {
        apply_k(system, &p, &mut ap);
        let mut p_ap = 0.0;
        for i in 0..dof {
            p_ap += p[i] * ap[i];
        }
        if p_ap <= 1e-24 {
            break;
        }
        let alpha = rz_old / p_ap;
        let mut r_norm_sq = 0.0;
        for i in 0..dof {
            u[i] += alpha * p[i];
            r[i] -= alpha * ap[i];
            r_norm_sq += r[i] * r[i];
        }
        if r_norm_sq <= tol_sq {
            return (true, u);
        }
        apply_precond_blocks(inv_diag, system.free_count, &r, &mut z);
        let mut rz_new = 0.0;
        for i in 0..dof {
            rz_new += r[i] * z[i];
        }
        let beta = rz_new / rz_old.max(1e-24);
        for i in 0..dof {
            p[i] = z[i] + beta * p[i];
        }
        rz_old = rz_new;
    }
    (false, u)
}

fn solve_frame_cg_diag_from(
    system: &FrameSystem,
    diag_add: &[f64],
    rhs: &[f64],
    max_iter: usize,
    initial_u: Option<Vec<f64>>,
) -> (bool, Vec<f64>) {
    let dof = system.free_count * 6;
    let mut u = initial_u.unwrap_or_else(|| vec![0.0; dof]);
    let mut r = vec![0.0; dof];
    let mut z = vec![0.0; dof];
    let mut p = vec![0.0; dof];
    let mut ap = vec![0.0; dof];

    let mut rhs_norm_sq = 0.0;
    for i in 0..dof {
        rhs_norm_sq += rhs[i] * rhs[i];
    }
    if rhs_norm_sq <= 1e-20 {
        u.fill(0.0);
        return (true, u);
    }

    if u.iter().any(|&v| v != 0.0) {
        apply_k(system, &u, &mut ap);
        let mut r_norm_sq = 0.0;
        for i in 0..dof {
            r[i] = rhs[i] - (ap[i] + diag_add[i] * u[i]);
            r_norm_sq += r[i] * r[i];
        }
        if r_norm_sq <= 1e-10 * rhs_norm_sq {
            return (true, u);
        }
    } else {
        r.copy_from_slice(rhs);
    }

    let inv_diag = build_inv_diag_with_shift(system, diag_add);
    apply_precond_blocks(&inv_diag, system.free_count, &r, &mut z);
    p.copy_from_slice(&z);
    let mut rz_old = 0.0;
    for i in 0..dof {
        rz_old += r[i] * z[i];
    }
    let tol_sq = 1e-10 * rhs_norm_sq;

    for _ in 0..max_iter {
        apply_k(system, &p, &mut ap);
        for i in 0..dof {
            ap[i] += diag_add[i] * p[i];
        }
        let mut p_ap = 0.0;
        for i in 0..dof {
            p_ap += p[i] * ap[i];
        }
        if p_ap <= 1e-24 {
            break;
        }
        let alpha = rz_old / p_ap;
        let mut r_norm_sq = 0.0;
        for i in 0..dof {
            u[i] += alpha * p[i];
            r[i] -= alpha * ap[i];
            r_norm_sq += r[i] * r[i];
        }
        if r_norm_sq <= tol_sq {
            return (true, u);
        }
        apply_precond_blocks(&inv_diag, system.free_count, &r, &mut z);
        let mut rz_new = 0.0;
        for i in 0..dof {
            rz_new += r[i] * z[i];
        }
        let beta = rz_new / rz_old.max(1e-24);
        for i in 0..dof {
            p[i] = z[i] + beta * p[i];
        }
        rz_old = rz_new;
    }
    (false, u)
}

fn build_inv_diag_with_shift(system: &FrameSystem, diag_add: &[f64]) -> Vec<f64> {
    let mut diag_blocks = vec![0.0; system.free_count * 36];
    let mut u_glob = [0.0; 12];
    let mut u_loc = [0.0; 12];
    let mut f_loc = [0.0; 12];
    for e in 0..system.element_count {
        let f_a = system.free_a[e];
        let f_b = system.free_b[e];
        let ro = e * 9;
        let so = e * 6;
        for (is_a, f_idx) in [(true, f_a), (false, f_b)] {
            if f_idx < 0 {
                continue;
            }
            let d_off = f_idx as usize * 36;
            let local_off = if is_a { 0 } else { 6 };
            for col in 0..6 {
                u_glob.fill(0.0);
                u_glob[local_off + col] = 1.0;
                for blk in 0..4 {
                    let o = blk * 3;
                    let gx = u_glob[o];
                    let gy = u_glob[o + 1];
                    let gz = u_glob[o + 2];
                    u_loc[o] = system.rot[ro] * gx + system.rot[ro + 1] * gy + system.rot[ro + 2] * gz;
                    u_loc[o + 1] = system.rot[ro + 3] * gx + system.rot[ro + 4] * gy + system.rot[ro + 5] * gz;
                    u_loc[o + 2] = system.rot[ro + 6] * gx + system.rot[ro + 7] * gy + system.rot[ro + 8] * gz;
                }
                let k_ax = system.stiff[so];
                let k_tor = system.stiff[so + 1];
                let ei12 = system.stiff[so + 2];
                let ei6 = system.stiff[so + 3];
                let ei4 = system.stiff[so + 4];
                let ei2 = system.stiff[so + 5];
                let f0 = k_ax * (u_loc[0] - u_loc[6]);
                f_loc[0] = f0;
                f_loc[6] = -f0;
                let f3 = k_tor * (u_loc[3] - u_loc[9]);
                f_loc[3] = f3;
                f_loc[9] = -f3;
                let duy = u_loc[1] - u_loc[7];
                let srz = u_loc[5] + u_loc[11];
                let f1 = ei12 * duy + ei6 * srz;
                f_loc[1] = f1;
                f_loc[7] = -f1;
                f_loc[5] = ei6 * duy + ei4 * u_loc[5] + ei2 * u_loc[11];
                f_loc[11] = ei6 * duy + ei2 * u_loc[5] + ei4 * u_loc[11];
                let duz = u_loc[2] - u_loc[8];
                let sry = u_loc[4] + u_loc[10];
                let f2 = ei12 * duz - ei6 * sry;
                f_loc[2] = f2;
                f_loc[8] = -f2;
                f_loc[4] = -ei6 * duz + ei4 * u_loc[4] + ei2 * u_loc[10];
                f_loc[10] = -ei6 * duz + ei2 * u_loc[4] + ei4 * u_loc[10];
                for blk in 0..2 {
                    let o = local_off + blk * 3;
                    let lx = f_loc[o];
                    let ly = f_loc[o + 1];
                    let lz = f_loc[o + 2];
                    let gx = system.rot[ro] * lx + system.rot[ro + 3] * ly + system.rot[ro + 6] * lz;
                    let gy = system.rot[ro + 1] * lx + system.rot[ro + 4] * ly + system.rot[ro + 7] * lz;
                    let gz = system.rot[ro + 2] * lx + system.rot[ro + 5] * ly + system.rot[ro + 8] * lz;
                    diag_blocks[d_off + (blk * 3) * 6 + col] += gx;
                    diag_blocks[d_off + (blk * 3 + 1) * 6 + col] += gy;
                    diag_blocks[d_off + (blk * 3 + 2) * 6 + col] += gz;
                }
            }
        }
    }
    for f_idx in 0..system.free_count {
        let d_off = f_idx * 36;
        let base = f_idx * 6;
        for k in 0..6 {
            diag_blocks[d_off + k * 6 + k] += diag_add[base + k];
        }
    }
    let mut inv_diag = vec![0.0; system.free_count * 36];
    for f_idx in 0..system.free_count {
        let d_off = f_idx * 36;
        invert_6x6_block(&diag_blocks[d_off..d_off + 36], &mut inv_diag[d_off..d_off + 36]);
    }
    inv_diag
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zero_rhs_is_trivially_converged() {
        let system = FrameSystem {
            free_count: 1,
            element_count: 0,
            inv_diag: vec![0.0; 36],
            free_a: vec![],
            free_b: vec![],
            rot: vec![],
            stiff: vec![],
        };
        system.validate().unwrap();
        let (converged, u) = solve_frame_cg(&system, &[0.0; 6], 10);
        assert!(converged);
        assert_eq!(u, vec![0.0; 6]);
    }

    #[test]
    fn single_diagonal_spring_reaches_exact_displacement() {
        let mut inv_diag = vec![0.0; 36];
        for i in 0..6 {
            inv_diag[i * 6 + i] = 0.5;
        }
        let mut rot = vec![0.0; 9];
        rot[0] = 1.0;
        rot[4] = 1.0;
        rot[8] = 1.0;
        let system = FrameSystem {
            free_count: 1,
            element_count: 1,
            inv_diag,
            free_a: vec![0],
            free_b: vec![-1],
            rot,
            stiff: vec![2.0, 0.0, 0.0, 0.0, 0.0, 0.0],
        };
        system.validate().unwrap();
        let rhs = [1.0, 0.0, 0.0, 0.0, 0.0, 0.0];
        let (converged, u) = solve_frame_cg(&system, &rhs, 20);
        assert!(converged);
        assert!((u[0] - 0.5).abs() < 1e-6, "u0={}", u[0]);
        let prepared = PreparedFrameSystem::build(system);
        let (p_conv, pu) = prepared.solve(&rhs, 20);
        assert!(p_conv);
        assert!((pu[0] - 0.5).abs() < 1e-12, "pu0={}", pu[0]);
    }

    #[test]
    fn sparse_ldl_solves_slender_multi_component_frame_where_cg_hits_cap() {
        // Two slender tilted 3D cantilever chains with high bending stiffness contrast
        // plus one diagonal brace connecting nodes 1 and 3: condition number is high,
        // so direct LDLt solves exactly in one pass even if CG needs many iterations.
        let free_count = 6usize;
        let mut rot = Vec::new();
        let mut stiff = Vec::new();
        let free_a = vec![0, 1, 2, 3, 4, 5, 1];
        let free_b = vec![-1, 0, 1, -1, 3, 4, 4];
        let dirs = [
            [0.1f64, 0.2, 0.9746794344808963],
            [0.3, -0.1, 0.9486832980505138],
            [-0.2, 0.4, 0.8944271909999159],
            [0.0, 0.15, 0.9886859966642594],
            [-0.25, -0.2, 0.9473647660748208],
            [0.35, 0.1, 0.9313968005098579],
            [0.8, 0.2, 0.565685424949238],
        ];
        for d in &dirs {
            let l0 = [d[0], d[1], d[2]];
            let ref_v = if l0[2].abs() < 0.9 { [0.0, 0.0, 1.0] } else { [1.0, 0.0, 0.0] };
            let mut l1 = [
                l0[1] * ref_v[2] - l0[2] * ref_v[1],
                l0[2] * ref_v[0] - l0[0] * ref_v[2],
                l0[0] * ref_v[1] - l0[1] * ref_v[0],
            ];
            let l1_norm = (l1[0] * l1[0] + l1[1] * l1[1] + l1[2] * l1[2]).sqrt();
            l1[0] /= l1_norm;
            l1[1] /= l1_norm;
            l1[2] /= l1_norm;
            let l2 = [
                l0[1] * l1[2] - l0[2] * l1[1],
                l0[2] * l1[0] - l0[0] * l1[2],
                l0[0] * l1[1] - l0[1] * l1[0],
            ];
            rot.extend_from_slice(&l0);
            rot.extend_from_slice(&l1);
            rot.extend_from_slice(&l2);
            // High axial vs soft bending ratio typical of slender resin supports
            stiff.extend_from_slice(&[5000.0, 40.0, 12.0, 30.0, 100.0, 50.0]);
        }
        let system = FrameSystem {
            free_count,
            element_count: free_a.len(),
            inv_diag: vec![1.0; free_count * 36],
            free_a,
            free_b,
            rot,
            stiff,
        };
        let mut rhs = vec![0.0; free_count * 6];
        for i in 0..rhs.len() {
            rhs[i] = ((i % 7) as f64 - 3.0) * 0.25;
        }
        let prepared = PreparedFrameSystem::build(system);
        assert!(prepared.direct_components.is_some());
        let (converged, u) = prepared.solve(&rhs, 200);
        assert!(converged);
        let mut ku = vec![0.0; rhs.len()];
        apply_k(&prepared.system, &u, &mut ku);
        for (idx, (&a, &b)) in ku.iter().zip(rhs.iter()).enumerate() {
            assert!((a - b).abs() < 1e-10, "residual mismatch at dof {idx}: ku={a}, rhs={b}");
        }
    }

    #[test]
    #[ignore]
    fn bench_large_braced_slab() {
        let nx = 26usize;
        let ny = 26usize;
        let nz = 8usize;
        let free_count = nx * ny * nz;
        let node_id = |x: usize, y: usize, z: usize| -> i32 { (z * nx * ny + y * nx + x) as i32 };
        let mut free_a = Vec::new();
        let mut free_b = Vec::new();
        let mut rot = Vec::new();
        let mut stiff = Vec::new();
        let push_el = |a: i32, b: i32, d: [f64; 3], free_a: &mut Vec<i32>, free_b: &mut Vec<i32>, rot: &mut Vec<f64>, stiff: &mut Vec<f64>| {
            free_a.push(a);
            free_b.push(b);
            let len = (d[0] * d[0] + d[1] * d[1] + d[2] * d[2]).sqrt();
            let l0 = [d[0] / len, d[1] / len, d[2] / len];
            let ref_v = if l0[2].abs() < 0.9 { [0.0, 0.0, 1.0] } else { [1.0, 0.0, 0.0] };
            let mut l1 = [
                l0[1] * ref_v[2] - l0[2] * ref_v[1],
                l0[2] * ref_v[0] - l0[0] * ref_v[2],
                l0[0] * ref_v[1] - l0[1] * ref_v[0],
            ];
            let l1n = (l1[0] * l1[0] + l1[1] * l1[1] + l1[2] * l1[2]).sqrt();
            l1[0] /= l1n; l1[1] /= l1n; l1[2] /= l1n;
            let l2 = [
                l0[1] * l1[2] - l0[2] * l1[1],
                l0[2] * l1[0] - l0[0] * l1[2],
                l0[0] * l1[1] - l0[1] * l1[0],
            ];
            rot.extend_from_slice(&l0);
            rot.extend_from_slice(&l1);
            rot.extend_from_slice(&l2);
            stiff.extend_from_slice(&[5000.0, 40.0, 12.0, 30.0, 100.0, 50.0]);
        };
        for z in 0..nz {
            for y in 0..ny {
                for x in 0..nx {
                    let cur = node_id(x, y, z);
                    let below = if z == 0 { -1 } else { node_id(x, y, z - 1) };
                    push_el(cur, below, [0.0, 0.0, 1.0], &mut free_a, &mut free_b, &mut rot, &mut stiff);
                    if z % 2 == 1 {
                        if x + 1 < nx {
                            push_el(cur, node_id(x + 1, y, z - 1), [1.0, 0.0, 1.0], &mut free_a, &mut free_b, &mut rot, &mut stiff);
                        }
                        if y + 1 < ny {
                            push_el(cur, node_id(x, y + 1, z - 1), [0.0, 1.0, 1.0], &mut free_a, &mut free_b, &mut rot, &mut stiff);
                        }
                    }
                }
            }
        }
        let system = FrameSystem {
            free_count,
            element_count: free_a.len(),
            inv_diag: vec![0.0; free_count * 36],
            free_a,
            free_b,
            rot,
            stiff,
        };
        let mut rhs = vec![0.0; free_count * 6];
        for i in 0..rhs.len() {
            rhs[i] = ((i % 7) as f64 - 3.0) * 0.25;
        }
        let t0 = std::time::Instant::now();
        let prepared = PreparedFrameSystem::build(system);
        let build_ms = t0.elapsed().as_secs_f64() * 1000.0;
        let t1 = std::time::Instant::now();
        let (converged, _u) = prepared.solve(&rhs, 1000);
        let solve_ms = t1.elapsed().as_secs_f64() * 1000.0;
        println!(
            "free={} elements={} direct={} build_ms={:.1} converged={} solve_ms={:.1}",
            prepared.system.free_count,
            prepared.system.element_count,
            prepared.has_direct_factor(),
            build_ms,
            converged,
            solve_ms
        );
    }
}
