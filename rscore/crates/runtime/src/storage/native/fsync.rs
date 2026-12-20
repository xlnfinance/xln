//! Filesystem durability missing from rusty-leveldb's default disk writer.
//!
//! File contents are synced whenever LevelDB flushes a WAL, SST or MANIFEST.
//! Directory metadata is synced once by `NativeRuntimeStore::persist_frame`
//! after the whole LevelDB batch returns and before any output is published.
//! Syncing the same parent after every internal create/delete/rename turns one
//! Runtime frame into dozens of redundant disk barriers during compaction.

use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use rusty_leveldb::env::{Env, FileLock, Logger, RandomAccess};
use rusty_leveldb::{PosixDiskEnv, Result as LevelDbResult};

use super::NativeStorageError;

/// `rusty-leveldb` 4.0.1 maps a synchronous write to `Write::flush`, but a
/// plain `File::flush` is not an fsync. This Env makes every LevelDB flush a
/// real `sync_all`, including WAL, SST and MANIFEST writers.
#[derive(Clone)]
pub(super) struct DurableEnv {
    inner: PosixDiskEnv,
    dir_dirty: Arc<AtomicBool>,
}

impl DurableEnv {
    pub(super) fn new(dir_dirty: Arc<AtomicBool>) -> Self {
        Self {
            inner: PosixDiskEnv::new(),
            dir_dirty,
        }
    }
}

impl Default for DurableEnv {
    fn default() -> Self {
        Self::new(Arc::new(AtomicBool::new(true)))
    }
}

struct DurableWriter(File);

impl Write for DurableWriter {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.write(bytes)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.0.flush()?;
        self.0.sync_all()
    }
}

impl Env for DurableEnv {
    fn open_sequential_file(&self, path: &Path) -> LevelDbResult<Box<dyn Read>> {
        self.inner.open_sequential_file(path)
    }

    fn open_random_access_file(&self, path: &Path) -> LevelDbResult<Box<dyn RandomAccess>> {
        self.inner.open_random_access_file(path)
    }

    fn open_writable_file(&self, path: &Path) -> LevelDbResult<Box<dyn Write>> {
        let file = OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .open(path)?;
        self.dir_dirty.store(true, Ordering::Release);
        Ok(Box::new(DurableWriter(file)))
    }

    fn open_appendable_file(&self, path: &Path) -> LevelDbResult<Box<dyn Write>> {
        let file = OpenOptions::new().create(true).append(true).open(path)?;
        self.dir_dirty.store(true, Ordering::Release);
        Ok(Box::new(DurableWriter(file)))
    }

    fn exists(&self, path: &Path) -> LevelDbResult<bool> {
        self.inner.exists(path)
    }

    fn children(&self, path: &Path) -> LevelDbResult<Vec<std::path::PathBuf>> {
        self.inner.children(path)
    }

    fn size_of(&self, path: &Path) -> LevelDbResult<usize> {
        self.inner.size_of(path)
    }

    fn delete(&self, path: &Path) -> LevelDbResult<()> {
        let result = self.inner.delete(path);
        if result.is_ok() {
            self.dir_dirty.store(true, Ordering::Release);
        }
        result
    }

    fn mkdir(&self, path: &Path) -> LevelDbResult<()> {
        let result = self.inner.mkdir(path);
        if result.is_ok() {
            self.dir_dirty.store(true, Ordering::Release);
        }
        result
    }

    fn rmdir(&self, path: &Path) -> LevelDbResult<()> {
        let result = self.inner.rmdir(path);
        if result.is_ok() {
            self.dir_dirty.store(true, Ordering::Release);
        }
        result
    }

    fn rename(&self, old: &Path, new: &Path) -> LevelDbResult<()> {
        sync_file(old)?;
        let result = self.inner.rename(old, new);
        if result.is_ok() {
            self.dir_dirty.store(true, Ordering::Release);
        }
        result
    }

    fn lock(&self, path: &Path) -> LevelDbResult<FileLock> {
        self.inner.lock(path)
    }

    fn unlock(&self, lock: FileLock) -> LevelDbResult<()> {
        self.inner.unlock(lock)
    }

    fn new_logger(&self, path: &Path) -> LevelDbResult<Logger> {
        self.open_appendable_file(path).map(Logger::new)
    }

    fn micros(&self) -> u64 {
        self.inner.micros()
    }

    fn sleep_for(&self, micros: u32) {
        self.inner.sleep_for(micros);
    }
}

pub(super) fn sync_database_directory(path: &Path) -> Result<(), NativeStorageError> {
    File::open(path)
        .and_then(|directory| directory.sync_all())
        .map_err(NativeStorageError::Fsync)
}

fn sync_file(path: &Path) -> LevelDbResult<()> {
    Ok(OpenOptions::new().read(true).open(path)?.sync_all()?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dir_dirty_tracks_only_directory_entry_mutations() {
        let dir =
            std::env::temp_dir().join(format!("xln-rscore-durable-env-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create test dir");

        let dirty = Arc::new(AtomicBool::new(true));
        let env = DurableEnv::new(Arc::clone(&dirty));
        assert!(dirty.swap(false, Ordering::AcqRel));

        let file_a = dir.join("wal.log");
        let mut writer = env.open_writable_file(&file_a).expect("open writable");
        assert!(dirty.swap(false, Ordering::AcqRel));
        writer.write_all(b"frame-1").expect("write frame 1");
        writer.flush().expect("flush frame 1");
        assert!(!dirty.load(Ordering::Acquire));
        writer.write_all(b"frame-2").expect("write frame 2");
        writer.flush().expect("flush frame 2");
        assert!(!dirty.load(Ordering::Acquire));
        drop(writer);

        let mut appender = env.open_appendable_file(&file_a).expect("open appendable");
        assert!(dirty.swap(false, Ordering::AcqRel));
        appender.write_all(b"frame-3").expect("append frame 3");
        appender.flush().expect("flush frame 3");
        assert!(!dirty.load(Ordering::Acquire));
        drop(appender);

        let file_b = dir.join("wal-renamed.log");
        env.rename(&file_a, &file_b).expect("rename file");
        assert!(dirty.swap(false, Ordering::AcqRel));

        env.delete(&file_b).expect("delete file");
        assert!(dirty.swap(false, Ordering::AcqRel));

        let sub = dir.join("nested");
        env.mkdir(&sub).expect("mkdir");
        assert!(dirty.swap(false, Ordering::AcqRel));
        env.rmdir(&sub).expect("rmdir");
        assert!(dirty.swap(false, Ordering::AcqRel));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
