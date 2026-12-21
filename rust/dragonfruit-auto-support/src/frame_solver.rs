//! Native matrix-free frame stress CG solve for auto-support.
//!
//! This mirrors the JavaScript `solveSupportFrameStress` CG loop on the same
//! assembled element data. The web worker calls it through the sync native
//! RPC bridge; the JS path stays as the fallback.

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

fn apply_precond(system: &FrameSystem, src: &[f64], dst: &mut [f64]) {
    for f_idx in 0..system.free_count {
        let m_off = f_idx * 36;
        let v_off = f_idx * 6;
        for row in 0..6 {
            let mut s = 0.0;
            let r_off = m_off + row * 6;
            for col in 0..6 {
                s += system.inv_diag[r_off + col] * src[v_off + col];
            }
            dst[v_off + row] = s;
        }
    }
}

/// Solve the frame system for one RHS with the same block-Jacobi PCG loop as
/// the worker's JS path. Returns `(converged, displacement)`.
pub fn solve_frame_cg(
    system: &FrameSystem,
    rhs: &[f64],
    max_iter: usize,
) -> (bool, Vec<f64>) {
    let dof = system.free_count * 6;
    let mut u = vec![0.0; dof];
    let mut r = rhs.to_vec();
    let mut z = vec![0.0; dof];
    let mut p = vec![0.0; dof];
    let mut ap = vec![0.0; dof];

    let mut rhs_norm_sq = 0.0;
    for i in 0..dof {
        rhs_norm_sq += r[i] * r[i];
    }
    if rhs_norm_sq <= 1e-20 {
        return (true, u);
    }

    apply_precond(system, &r, &mut z);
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
        apply_precond(system, &r, &mut z);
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
    }
}
