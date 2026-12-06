//! Output files the frontend writes in chunks, each under a handle of its own.
//!
//! `open(path)` creates (or truncates) the file and returns a handle; `append(handle, bytes)`
//! writes the next chunk at the end; `close(handle)` lets go of the file. Each open file has
//! its own handle, so two writes to two files can interleave and neither touches the other.
//! The process-wide appender this replaces had one slot: a second write evicted the first
//! and re-truncated on every switch back.
//!
//! No Tauri types here, so `cargo test` drives it directly; the commands live in
//! `file_writer_ipc.rs`.

use std::collections::HashMap;
use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

struct OpenFile {
    path: PathBuf,
    file: File,
    len: u64,
}

pub struct FileWriters {
    next_handle: AtomicU64,
    open: Mutex<HashMap<String, Arc<Mutex<OpenFile>>>>,
}

impl Default for FileWriters {
    fn default() -> Self {
        Self::new()
    }
}

impl FileWriters {
    pub fn new() -> Self {
        Self {
            next_handle: AtomicU64::new(1),
            open: Mutex::new(HashMap::new()),
        }
    }

    /// Creates `path` (and its parent directories), truncating a file already there, and
    /// returns the handle that writes to it.
    pub fn open(&self, path: &Path) -> Result<String, String> {
        if path.as_os_str().is_empty() {
            return Err("file-writer: open needs a path".into());
        }
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("file-writer: cannot create '{}': {e}", parent.display()))?;
        }
        let file = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(path)
            .map_err(|e| format!("file-writer: cannot open '{}': {e}", path.display()))?;

        let handle = format!("w{}", self.next_handle.fetch_add(1, Ordering::Relaxed));
        self.lock()?.insert(
            handle.clone(),
            Arc::new(Mutex::new(OpenFile {
                path: path.to_path_buf(),
                file,
                len: 0,
            })),
        );
        Ok(handle)
    }

    /// Writes `bytes` at the end of the handle's file and returns the file's length. Each
    /// chunk reaches the OS before this returns, so an interrupted write leaves every chunk
    /// that was acknowledged.
    pub fn append(&self, handle: &str, bytes: &[u8]) -> Result<u64, String> {
        let open = self.get(handle)?;
        let mut open = open
            .lock()
            .map_err(|e| format!("file-writer: lock poisoned: {e}"))?;
        open.file
            .write_all(bytes)
            .and_then(|()| open.file.flush())
            .map_err(|e| format!("file-writer: cannot write '{}': {e}", open.path.display()))?;
        open.len = open.len.saturating_add(bytes.len() as u64);
        Ok(open.len)
    }

    /// Runs `copy` on the handle's file to write `length` bytes at its end, and returns the
    /// file's length. A copy that writes any other count is an error.
    pub fn append_from(
        &self,
        handle: &str,
        length: u64,
        copy: impl FnOnce(&mut File) -> Result<u64, String>,
    ) -> Result<u64, String> {
        let open = self.get(handle)?;
        let mut open = open
            .lock()
            .map_err(|e| format!("file-writer: lock poisoned: {e}"))?;
        let copied = copy(&mut open.file)?;
        if copied != length {
            return Err(format!(
                "file-writer: short copy into '{}': {copied} of {length} bytes",
                open.path.display()
            ));
        }
        open.file
            .flush()
            .map_err(|e| format!("file-writer: cannot write '{}': {e}", open.path.display()))?;
        open.len = open.len.saturating_add(length);
        Ok(open.len)
    }

    /// Lets go of the handle's file and returns its length. Closing a handle that is not
    /// open is an error: it was never opened, or it was closed already.
    pub fn close(&self, handle: &str) -> Result<u64, String> {
        let open = self
            .lock()?
            .remove(handle)
            .ok_or_else(|| format!("file-writer: no open file '{handle}'"))?;
        let len = open
            .lock()
            .map_err(|e| format!("file-writer: lock poisoned: {e}"))?
            .len;
        Ok(len)
    }

    /// How many files are open.
    #[cfg(test)]
    pub fn open_count(&self) -> usize {
        self.open.lock().map(|open| open.len()).unwrap_or(0)
    }

    fn get(&self, handle: &str) -> Result<Arc<Mutex<OpenFile>>, String> {
        self.lock()?
            .get(handle)
            .cloned()
            .ok_or_else(|| format!("file-writer: no open file '{handle}'"))
    }

    fn lock(
        &self,
    ) -> Result<std::sync::MutexGuard<'_, HashMap<String, Arc<Mutex<OpenFile>>>>, String> {
        self.open
            .lock()
            .map_err(|e| format!("file-writer: lock poisoned: {e}"))
    }
}

static GLOBAL: OnceLock<FileWriters> = OnceLock::new();

/// The process's file writers.
pub fn global() -> &'static FileWriters {
    GLOBAL.get_or_init(FileWriters::new)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_dir(tag: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "dragonfruit-file-writer-{tag}-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// The single appender this replaces destroyed both files here: B's first chunk evicted
    /// A, and A's next chunk re-opened its file with truncate.
    #[test]
    fn two_interleaved_writes_each_keep_their_own_file() {
        let writers = FileWriters::new();
        let dir = test_dir("interleave");
        let a = writers.open(&dir.join("a.bin")).unwrap();
        let b = writers.open(&dir.join("b.bin")).unwrap();

        writers.append(&a, &[0xAA; 512]).unwrap();
        writers.append(&b, &[0xBB; 256]).unwrap();
        assert_eq!(writers.append(&a, &[0xAA; 512]).unwrap(), 1024);
        assert_eq!(writers.close(&b).unwrap(), 256);
        assert_eq!(writers.close(&a).unwrap(), 1024);

        assert_eq!(std::fs::read(dir.join("a.bin")).unwrap(), vec![0xAA; 1024]);
        assert_eq!(std::fs::read(dir.join("b.bin")).unwrap(), vec![0xBB; 256]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_copy_lands_between_appends_and_a_short_one_is_refused() {
        let writers = FileWriters::new();
        let dir = test_dir("append-from");
        let handle = writers.open(&dir.join("out.bin")).unwrap();
        writers.append(&handle, &[0x11; 8]).unwrap();
        let copied = writers.append_from(&handle, 16, |out| {
            out.write_all(&[0x22; 16]).map_err(|e| e.to_string())?;
            Ok(16)
        });
        assert_eq!(copied.unwrap(), 24);
        assert_eq!(writers.append(&handle, &[0x33; 4]).unwrap(), 28);
        assert!(writers
            .append_from(&handle, 16, |_| Ok(15))
            .unwrap_err()
            .contains("short copy"));
        assert_eq!(writers.close(&handle).unwrap(), 28);

        let expected = [vec![0x11; 8], vec![0x22; 16], vec![0x33; 4]].concat();
        assert_eq!(std::fs::read(dir.join("out.bin")).unwrap(), expected);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn open_truncates_a_file_already_there() {
        let writers = FileWriters::new();
        let dir = test_dir("truncate");
        let path = dir.join("old.bin");
        std::fs::write(&path, [0x11; 4096]).unwrap();

        let handle = writers.open(&path).unwrap();
        writers.append(&handle, &[0x22; 16]).unwrap();
        writers.close(&handle).unwrap();

        assert_eq!(std::fs::read(&path).unwrap(), vec![0x22; 16]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An export abandoned mid-write leaves its handle open; the next write is unaffected.
    #[test]
    fn an_abandoned_write_does_not_disturb_the_next() {
        let writers = FileWriters::new();
        let dir = test_dir("abandoned");
        let first = writers.open(&dir.join("first.bin")).unwrap();
        writers.append(&first, &[0x11; 64]).unwrap();

        let second = writers.open(&dir.join("second.bin")).unwrap();
        writers.append(&second, &[0x22; 32]).unwrap();
        writers.close(&second).unwrap();

        assert_eq!(
            std::fs::read(dir.join("second.bin")).unwrap(),
            vec![0x22; 32]
        );
        assert_eq!(writers.open_count(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_closed_handle_is_gone() {
        let writers = FileWriters::new();
        let dir = test_dir("closed");
        let handle = writers.open(&dir.join("x.bin")).unwrap();
        writers.close(&handle).unwrap();

        assert!(writers
            .append(&handle, &[1])
            .unwrap_err()
            .contains("no open file"));
        assert!(writers.close(&handle).unwrap_err().contains("no open file"));
        assert_eq!(writers.open_count(), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn open_creates_missing_parent_directories() {
        let writers = FileWriters::new();
        let dir = test_dir("parents");
        let path = dir.join("Tatsächliche Dokumente").join("Füße & Hände.voxl");

        let handle = writers.open(&path).unwrap();
        writers.append(&handle, b"voxl").unwrap();
        writers.close(&handle).unwrap();

        assert_eq!(std::fs::read(&path).unwrap(), b"voxl");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
