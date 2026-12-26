//! DragonFruit shared mesh primitives.
//!
//! The dependency-light foundation used by both `dragonfruit-mesh-repair` and
//! `dragonfruit-organic-cut`: the indexed triangle mesh + vector math
//! ([`mesh`]), a BVH for spatial queries ([`bvh`]), half-edge topology
//! ([`halfedge`]), and the per-vertex ambient-occlusion bake
//! ([`vertex_occlusion`]). Kept free of higher-level operations so it can be shared
//! without pulling in repair/cut logic.

pub mod assembly;
pub mod bvh;
pub mod dfim;
pub mod halfedge;
pub mod mesh;
pub mod mesh_ops;
pub mod normals;
pub mod packed;
pub mod primitives;
pub mod refine;
pub mod three;
pub mod vertex_occlusion;
pub mod winding;
