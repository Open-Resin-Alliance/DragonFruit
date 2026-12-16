//! The rayon pool that mesh loads, repairs and plugin imports share, so the `par_iter` inside
//! one import spreads over the same threads as the others.

use std::any::Any;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::OnceLock;

use rayon::{ThreadPool, ThreadPoolBuilder};

static MESH_POOL: OnceLock<ThreadPool> = OnceLock::new();

pub fn mesh_pool() -> &'static ThreadPool {
    MESH_POOL.get_or_init(|| {
        let threads = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1);
        ThreadPoolBuilder::new()
            .thread_name(|i| format!("dragonfruit-mesh-{i}"))
            .num_threads(threads)
            // Recursive repair passes overflow MSVC's 1 MiB default.
            .stack_size(8 * 1024 * 1024)
            .build()
            .expect("failed to create mesh rayon thread pool")
    })
}

/// Runs `work` on the mesh pool. A panic comes back as an error, since unwinding out of a
/// rayon `spawn` aborts the process.
pub async fn on_mesh_pool<T: Send + 'static>(
    command: &'static str,
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let (done, result) = tokio::sync::oneshot::channel();
    mesh_pool().spawn(move || {
        let _ = done.send(catch_unwind(AssertUnwindSafe(work)));
    });
    match result.await {
        Ok(Ok(outcome)) => outcome,
        Ok(Err(payload)) => Err(format!(
            "{command} task panicked: {}",
            panic_message(&*payload)
        )),
        Err(_) => Err(format!("{command} task was dropped")),
    }
}

fn panic_message(payload: &(dyn Any + Send)) -> &str {
    payload
        .downcast_ref::<&str>()
        .copied()
        .or_else(|| payload.downcast_ref::<String>().map(String::as_str))
        .unwrap_or("unknown")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::Future;

    fn run<T>(future: impl Future<Output = T>) -> T {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(future)
    }

    #[test]
    fn work_runs_on_a_mesh_pool_thread_and_returns_its_value() {
        let name = run(on_mesh_pool("mesh_pool_test", || {
            Ok(std::thread::current().name().map(str::to_string))
        }))
        .unwrap()
        .unwrap();
        assert!(name.starts_with("dragonfruit-mesh-"), "{name}");
    }

    #[test]
    fn a_panic_comes_back_as_an_error() {
        let error = run(on_mesh_pool("mesh_pool_test", || -> Result<(), String> {
            panic!("boom")
        }))
        .unwrap_err();
        assert_eq!(error, "mesh_pool_test task panicked: boom");
    }
}
