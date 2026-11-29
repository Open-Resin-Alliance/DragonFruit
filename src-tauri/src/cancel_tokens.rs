//! Cancel flags for native runs in flight, addressed by the frontend's token.
//!
//! A run registers a flag under the token its caller minted, polls the flag at its own
//! boundaries (a repair between stages, a slice between layers), and releases it when it
//! ends. A cancel flips the flag of that one run, so two runs in flight can never stop
//! each other, which a single process-wide flag could.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

fn flags() -> &'static Mutex<HashMap<String, Arc<AtomicBool>>> {
    static FLAGS: OnceLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = OnceLock::new();
    FLAGS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Registers a fresh flag for this run under `token`, and returns it. No token, no flag:
/// such a run cannot be cancelled.
pub(crate) fn register(token: Option<&str>) -> Option<Arc<AtomicBool>> {
    token.map(|token| {
        let flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut registry) = flags().lock() {
            registry.insert(token.to_string(), flag.clone());
        }
        flag
    })
}

/// Forgets a finished run's flag.
pub(crate) fn release(token: Option<&str>) {
    if let Some(token) = token {
        if let Ok(mut registry) = flags().lock() {
            registry.remove(token);
        }
    }
}

/// Asks the run carrying `token` to stop. Returns whether one was: a cancel that arrives
/// after its run finished is a no-op, not an error.
pub(crate) fn cancel(token: &str) -> Result<bool, String> {
    let registry = flags().lock().map_err(|e| e.to_string())?;
    Ok(registry
        .get(token)
        .map(|flag| {
            flag.store(true, Ordering::SeqCst);
            true
        })
        .unwrap_or(false))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cancel_reaches_only_the_run_with_that_token() {
        let a = register(Some("cancel-test-a")).unwrap();
        let b = register(Some("cancel-test-b")).unwrap();
        assert!(cancel("cancel-test-a").unwrap());
        assert!(a.load(Ordering::SeqCst));
        assert!(!b.load(Ordering::SeqCst), "the other run keeps going");
        release(Some("cancel-test-a"));
        release(Some("cancel-test-b"));
    }

    #[test]
    fn a_cancel_after_the_run_ended_is_a_no_op() {
        let flag = register(Some("cancel-test-late")).unwrap();
        release(Some("cancel-test-late"));
        assert!(!cancel("cancel-test-late").unwrap());
        assert!(!flag.load(Ordering::SeqCst));
        assert!(register(None).is_none());
    }
}
