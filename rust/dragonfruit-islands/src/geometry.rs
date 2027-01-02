//! Re-exports geometry types from the slicer crate, and builds slicer triangles
//! from indexed meshes.

use dragonfruit_mesh_core::mesh::IndexedMesh;

pub use dragonfruit_slicing_engine::geometry::{build_triangles, Triangle, Vec3};

#[cfg(test)]
pub(crate) fn triangles_from_flat(flat: &[f32]) -> Vec<Triangle> {
    let positions: Vec<[f32; 3]> = flat.chunks_exact(3).map(|c| [c[0], c[1], c[2]]).collect();
    let indices: Vec<[u32; 3]> = (0..positions.len() / 3)
        .map(|t| [t as u32 * 3, t as u32 * 3 + 1, t as u32 * 3 + 2])
        .collect();
    build_triangles(&positions, &indices)
}

/// Slicer triangles for every triangle of `mesh`, in triangle order.
pub fn mesh_triangles(mesh: &IndexedMesh) -> Vec<Triangle> {
    build_triangles(bytemuck::cast_slice(&mesh.positions), &mesh.triangles)
}

/// Weld a binary STL's facets into a mesh, merging only bit-identical corners.
pub fn binary_stl_mesh(data: &[u8]) -> Result<IndexedMesh, String> {
    if data.len() < 84 {
        return Err(format!(
            "STL data too small ({} bytes, need at least 84)",
            data.len()
        ));
    }
    let triangles = u32::from_le_bytes([data[80], data[81], data[82], data[83]]) as usize;
    let expected = 84 + triangles * 50;
    if data.len() < expected {
        return Err(format!(
            "STL data truncated: expected {expected} bytes for {triangles} triangles, got {}",
            data.len()
        ));
    }
    Ok(IndexedMesh::weld_corners_exact(triangles * 3, |corner| {
        let at = 84 + corner / 3 * 50 + 12 + corner % 3 * 12;
        let read = |offset: usize| {
            let at = at + offset;
            f32::from_le_bytes([data[at], data[at + 1], data[at + 2], data[at + 3]])
        };
        dragonfruit_mesh_core::mesh::Vec3::new(read(0), read(4), read(8))
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stl(facets: &[[f32; 9]]) -> Vec<u8> {
        let mut bytes = vec![0u8; 80];
        bytes.extend_from_slice(&(facets.len() as u32).to_le_bytes());
        for facet in facets {
            bytes.extend_from_slice(&[0u8; 12]);
            for value in facet {
                bytes.extend_from_slice(&value.to_le_bytes());
            }
            bytes.extend_from_slice(&[0u8; 2]);
        }
        bytes
    }

    #[test]
    fn a_binary_stl_welds_shared_corners_and_keeps_facet_order() {
        let mesh = binary_stl_mesh(&stl(&[
            [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 1.0, 0.0],
            [0.0, 0.0, -0.0, 1.0, 1.0, 0.0, 0.0, 1.0, 0.0],
        ]))
        .unwrap();
        assert_eq!(mesh.positions.len(), 4);
        assert_eq!(mesh.triangles, vec![[0, 1, 2], [0, 2, 3]]);

        let triangles = mesh_triangles(&mesh);
        assert_eq!(triangles.len(), 2);
        assert_eq!((triangles[1].b.x, triangles[1].b.y), (1.0, 1.0));
    }

    #[test]
    fn a_truncated_binary_stl_is_refused() {
        let mut bytes = stl(&[[0.0; 9]]);
        bytes.truncate(100);
        assert!(binary_stl_mesh(&bytes).unwrap_err().contains("truncated"));
        assert!(binary_stl_mesh(&[0u8; 10])
            .unwrap_err()
            .contains("too small"));
    }
}
