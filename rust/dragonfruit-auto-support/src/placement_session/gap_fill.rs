//! Native port of `clusterUncoveredCells` from
//! `src/supports/autoSupport/coverage.ts`.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::placement_session::STATUS_OK;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UncoveredCellDto {
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub z: Option<f64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClusterUncoveredCellsRequest {
    #[serde(default)]
    pub region_overhang_angle_deg: f64,
    #[serde(default)]
    pub region_base_z: f64,
    pub cells: Vec<UncoveredCellDto>,
    pub min_cluster_mm2: f64,
    pub layer_height_mm: f64,
    pub min_cluster_span_mm: f64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UncoveredClusterDto {
    pub x: f64,
    pub y: f64,
    pub z: f64,
}

fn js_round(value: f64) -> f64 {
    (value + 0.5).floor()
}

fn cell_key(cx: i64, cy: i64) -> i64 {
    (cx + 32768) * 65536 + (cy + 32768)
}

pub(crate) fn cluster_uncovered_cells(
    request: &ClusterUncoveredCellsRequest,
) -> Vec<UncoveredClusterDto> {
    let cells = &request.cells;
    if cells.is_empty() {
        return Vec::new();
    }
    let mut visited: HashSet<usize> = HashSet::new();
    let mut indices_by_key: HashMap<i64, Vec<usize>> = HashMap::new();
    for (i, v) in cells.iter().enumerate() {
        let key = cell_key(
            js_round(v.x * 4.0) as i64,
            js_round(v.y * 4.0) as i64,
        );
        indices_by_key.entry(key).or_default().push(i);
    }
    let angle_deg = request.region_overhang_angle_deg;
    let mut clusters = Vec::new();

    for i in 0..cells.len() {
        if visited.contains(&i) {
            continue;
        }
        let mut stack = vec![i];
        visited.insert(i);
        let mut cluster: Vec<UncoveredCellDto> = Vec::new();
        while let Some(idx) = stack.pop() {
            let v = &cells[idx];
            cluster.push(v.clone());
            let kx = js_round(v.x * 4.0) as i64;
            let ky = js_round(v.y * 4.0) as i64;
            for ddx in -1i64..=1 {
                for ddy in -1i64..=1 {
                    if ddx == 0 && ddy == 0 {
                        continue;
                    }
                    let Some(neighbors) =
                        indices_by_key.get(&cell_key(kx + ddx, ky + ddy))
                    else {
                        continue;
                    };
                    for &ni in neighbors {
                        if visited.contains(&ni) {
                            continue;
                        }
                        if let (Some(vz), Some(nz)) = (v.z, cells[ni].z) {
                            let step_xy =
                                ((cells[ni].x - v.x).powi(2) + (cells[ni].y - v.y).powi(2))
                                    .sqrt();
                            let max_step_dz = if angle_deg <= 2.0 {
                                2.0 * request.layer_height_mm
                            } else {
                                2.0 * request.layer_height_mm
                                    + step_xy
                                        * ((angle_deg + 8.0).min(75.0)
                                            * std::f64::consts::PI
                                            / 180.0)
                                            .tan()
                            };
                            if (nz - vz).abs() > max_step_dz {
                                continue;
                            }
                        }
                        visited.insert(ni);
                        stack.push(ni);
                    }
                }
            }
        }

        let area_mm2 = cluster.len() as f64 * 0.25 * 0.25;
        if area_mm2 < request.min_cluster_mm2 {
            let mut min_x = f64::INFINITY;
            let mut min_y = f64::INFINITY;
            let mut max_x = f64::NEG_INFINITY;
            let mut max_y = f64::NEG_INFINITY;
            for v in &cluster {
                min_x = min_x.min(v.x);
                min_y = min_y.min(v.y);
                max_x = max_x.max(v.x);
                max_y = max_y.max(v.y);
            }
            if (max_x - min_x).max(max_y - min_y) < request.min_cluster_span_mm {
                continue;
            }
        }

        let mut sum_x = 0.0;
        let mut sum_y = 0.0;
        for v in &cluster {
            sum_x += v.x;
            sum_y += v.y;
        }
        let cx = sum_x / cluster.len() as f64;
        let cy = sum_y / cluster.len() as f64;
        let mut best: Option<&UncoveredCellDto> = None;
        let mut best_d2 = f64::INFINITY;
        for v in &cluster {
            let d2 = (v.x - cx).powi(2) + (v.y - cy).powi(2);
            if d2 < best_d2 {
                best_d2 = d2;
                best = Some(v);
            }
        }
        let use_voxel = best.is_some() && best_d2 > 0.25 * 0.25;
        let (x, y) = if use_voxel {
            let v = best.unwrap();
            (v.x, v.y)
        } else {
            (cx, cy)
        };
        clusters.push(UncoveredClusterDto {
            x,
            y,
            z: best.and_then(|v| v.z).unwrap_or(request.region_base_z),
        });
    }
    clusters
}

pub(crate) fn handle_cluster_uncovered_cells(
    request: ClusterUncoveredCellsRequest,
) -> Value {
    let clusters = cluster_uncovered_cells(&request);
    json!({ "status": STATUS_OK, "result": { "clusters": clusters } })
}
