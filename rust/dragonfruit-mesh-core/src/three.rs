//! three.js r0.181 math, ported operation by operation so results match its
//! `Vector3`, `Quaternion` and `Matrix4` bit for bit.

/// `Matrix4.elements`, column-major.
pub type Mat4 = [f64; 16];

/// `Math.min`: NaN wins, and `-0` is below `0`.
pub fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a < b || (a == b && a.is_sign_negative()) {
        a
    } else {
        b
    }
}

/// `Math.max`: NaN wins, and `0` is above `-0`.
pub fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a > b || (a == b && a.is_sign_positive()) {
        a
    } else {
        b
    }
}

/// `Vector3.applyMatrix4`.
pub fn apply_matrix4(e: &Mat4, x: f64, y: f64, z: f64) -> [f64; 3] {
    let w = 1.0 / (e[3] * x + e[7] * y + e[11] * z + e[15]);
    [
        (e[0] * x + e[4] * y + e[8] * z + e[12]) * w,
        (e[1] * x + e[5] * y + e[9] * z + e[13]) * w,
        (e[2] * x + e[6] * y + e[10] * z + e[14]) * w,
    ]
}

/// `Matrix4.determinant`.
pub fn determinant(te: &Mat4) -> f64 {
    let (n11, n12, n13, n14) = (te[0], te[4], te[8], te[12]);
    let (n21, n22, n23, n24) = (te[1], te[5], te[9], te[13]);
    let (n31, n32, n33, n34) = (te[2], te[6], te[10], te[14]);
    let (n41, n42, n43, n44) = (te[3], te[7], te[11], te[15]);
    n41 * (n14 * n23 * n32 - n13 * n24 * n32 - n14 * n22 * n33 + n12 * n24 * n33 + n13 * n22 * n34
        - n12 * n23 * n34)
        + n42
            * (n11 * n23 * n34 - n11 * n24 * n33 + n14 * n21 * n33 - n13 * n21 * n34
                + n13 * n24 * n31
                - n14 * n23 * n31)
        + n43
            * (n11 * n24 * n32 - n11 * n22 * n34 - n14 * n21 * n32
                + n12 * n21 * n34
                + n14 * n22 * n31
                - n12 * n24 * n31)
        + n44
            * (-n13 * n22 * n31 - n11 * n23 * n32 + n11 * n22 * n33 + n13 * n21 * n32
                - n12 * n21 * n33
                + n12 * n23 * n31)
}

/// `Matrix4.multiplyMatrices(a, b)`.
pub fn multiply(a: &Mat4, b: &Mat4) -> Mat4 {
    let (a11, a12, a13, a14) = (a[0], a[4], a[8], a[12]);
    let (a21, a22, a23, a24) = (a[1], a[5], a[9], a[13]);
    let (a31, a32, a33, a34) = (a[2], a[6], a[10], a[14]);
    let (a41, a42, a43, a44) = (a[3], a[7], a[11], a[15]);
    let (b11, b12, b13, b14) = (b[0], b[4], b[8], b[12]);
    let (b21, b22, b23, b24) = (b[1], b[5], b[9], b[13]);
    let (b31, b32, b33, b34) = (b[2], b[6], b[10], b[14]);
    let (b41, b42, b43, b44) = (b[3], b[7], b[11], b[15]);
    let mut te = [0.0; 16];
    te[0] = a11 * b11 + a12 * b21 + a13 * b31 + a14 * b41;
    te[4] = a11 * b12 + a12 * b22 + a13 * b32 + a14 * b42;
    te[8] = a11 * b13 + a12 * b23 + a13 * b33 + a14 * b43;
    te[12] = a11 * b14 + a12 * b24 + a13 * b34 + a14 * b44;
    te[1] = a21 * b11 + a22 * b21 + a23 * b31 + a24 * b41;
    te[5] = a21 * b12 + a22 * b22 + a23 * b32 + a24 * b42;
    te[9] = a21 * b13 + a22 * b23 + a23 * b33 + a24 * b43;
    te[13] = a21 * b14 + a22 * b24 + a23 * b34 + a24 * b44;
    te[2] = a31 * b11 + a32 * b21 + a33 * b31 + a34 * b41;
    te[6] = a31 * b12 + a32 * b22 + a33 * b32 + a34 * b42;
    te[10] = a31 * b13 + a32 * b23 + a33 * b33 + a34 * b43;
    te[14] = a31 * b14 + a32 * b24 + a33 * b34 + a34 * b44;
    te[3] = a41 * b11 + a42 * b21 + a43 * b31 + a44 * b41;
    te[7] = a41 * b12 + a42 * b22 + a43 * b32 + a44 * b42;
    te[11] = a41 * b13 + a42 * b23 + a43 * b33 + a44 * b43;
    te[15] = a41 * b14 + a42 * b24 + a43 * b34 + a44 * b44;
    te
}

/// `Matrix4.makeTranslation(x, y, z)`.
pub fn make_translation(x: f64, y: f64, z: f64) -> Mat4 {
    [
        1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, x, y, z, 1.0,
    ]
}

/// `Matrix4.compose(p, q, s)`; `q` is `[x, y, z, w]`.
pub fn compose(p: [f64; 3], q: [f64; 4], s: [f64; 3]) -> Mat4 {
    let [x, y, z, w] = q;
    let (x2, y2, z2) = (x + x, y + y, z + z);
    let (xx, xy, xz) = (x * x2, x * y2, x * z2);
    let (yy, yz, zz) = (y * y2, y * z2, z * z2);
    let (wx, wy, wz) = (w * x2, w * y2, w * z2);
    let [sx, sy, sz] = s;
    [
        (1.0 - (yy + zz)) * sx,
        (xy + wz) * sx,
        (xz - wy) * sx,
        0.0,
        (xy - wz) * sy,
        (1.0 - (xx + zz)) * sy,
        (yz + wx) * sy,
        0.0,
        (xz + wy) * sz,
        (yz - wx) * sz,
        (1.0 - (xx + yy)) * sz,
        0.0,
        p[0],
        p[1],
        p[2],
        1.0,
    ]
}

/// `Quaternion.setFromUnitVectors(from, to)` as `[x, y, z, w]`.
pub fn quaternion_from_unit_vectors(from: [f64; 3], to: [f64; 3]) -> [f64; 4] {
    let mut r = from[0] * to[0] + from[1] * to[1] + from[2] * to[2] + 1.0;
    let q = if r < 1e-8 {
        r = 0.0;
        if from[0].abs() > from[2].abs() {
            [-from[1], from[0], 0.0, r]
        } else {
            [0.0, -from[2], from[1], r]
        }
    } else {
        [
            from[1] * to[2] - from[2] * to[1],
            from[2] * to[0] - from[0] * to[2],
            from[0] * to[1] - from[1] * to[0],
            r,
        ]
    };
    quaternion_normalize(q)
}

/// `Quaternion.normalize`.
fn quaternion_normalize(q: [f64; 4]) -> [f64; 4] {
    let l = (q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]).sqrt();
    if l == 0.0 {
        [0.0, 0.0, 0.0, 1.0]
    } else {
        let l = 1.0 / l;
        [q[0] * l, q[1] * l, q[2] * l, q[3] * l]
    }
}

/// `Vector3.length`.
pub fn length(v: [f64; 3]) -> f64 {
    (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt()
}

/// `Vector3.normalize`: `divideScalar(length || 1)`.
pub fn normalize(v: [f64; 3]) -> [f64; 3] {
    let l = length(v);
    let s = 1.0 / if l == 0.0 || l.is_nan() { 1.0 } else { l };
    [v[0] * s, v[1] * s, v[2] * s]
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIXTURE: &str = include_str!("../tests/fixtures/three-math.txt");

    fn hex(s: &str) -> f64 {
        f64::from_bits(u64::from_str_radix(s, 16).unwrap())
    }

    fn assert_bits(op: &str, line: usize, got: &[f64], want: &[f64]) {
        assert_eq!(got.len(), want.len());
        for (i, (g, w)) in got.iter().zip(want).enumerate() {
            assert_eq!(
                g.to_bits(),
                w.to_bits(),
                "{op} case on line {line}, element {i}: {g:e} vs {w:e}"
            );
        }
    }

    #[test]
    fn math_matches_three_fixture() {
        let mut ops = std::collections::BTreeMap::<&str, usize>::new();
        for (n, line) in FIXTURE.lines().enumerate() {
            let mut fields = line.split(' ');
            let op = fields.next().unwrap();
            let v: Vec<f64> = fields.map(hex).collect();
            let line = n + 1;
            let mat = |at: usize| -> Mat4 { v[at..at + 16].try_into().unwrap() };
            let vec3 = |at: usize| -> [f64; 3] { v[at..at + 3].try_into().unwrap() };
            match op {
                "apply" => {
                    let p = vec3(16);
                    assert_bits(
                        op,
                        line,
                        &apply_matrix4(&mat(0), p[0], p[1], p[2]),
                        &v[19..],
                    );
                }
                "det" => assert_bits(op, line, &[determinant(&mat(0))], &v[16..]),
                "mul" => assert_bits(op, line, &multiply(&mat(0), &mat(16)), &v[32..]),
                "compose" => {
                    let q = v[3..7].try_into().unwrap();
                    assert_bits(op, line, &compose(vec3(0), q, vec3(7)), &v[10..]);
                }
                "unit" => {
                    let q = quaternion_from_unit_vectors(vec3(0), vec3(3));
                    assert_bits(op, line, &q, &v[6..]);
                }
                "norm" => assert_bits(op, line, &normalize(vec3(0)), &v[3..]),
                _ => panic!("unknown op {op} on line {line}"),
            }
            *ops.entry(op).or_default() += 1;
        }
        assert_eq!(ops.values().sum::<usize>(), 1000, "{ops:?}");
    }

    #[test]
    fn js_min_max_order_signed_zero() {
        assert!(js_min(0.0, -0.0).is_sign_negative());
        assert!(js_min(-0.0, 0.0).is_sign_negative());
        assert!(js_max(-0.0, 0.0).is_sign_positive());
        assert!(js_max(0.0, -0.0).is_sign_positive());
        assert!(js_max(0.001, f64::NAN).is_nan());
        assert_eq!(js_max(0.001, 0.5), 0.5);
    }
}
