//! Durable file replacement: temp file, fsync, `.bak` copy, rename, with a per-path write queue.
//! Port of `electron/persistence/atomic-file-write.ts` and `packages/catalogs/src/node/atomic-write.ts`.
use std::collections::HashMap;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, LazyLock, Mutex as StdMutex};
use std::time::Duration;

use serde_json::Value;
use tokio::fs;
use tokio::io::AsyncWriteExt;
use tokio::sync::Mutex;

pub const TMP_SUFFIX: &str = ".tmp";
const RENAME_RETRIES: u32 = 20;

type Queues = StdMutex<HashMap<PathBuf, Arc<Mutex<()>>>>;
static QUEUES: LazyLock<Queues> = LazyLock::new(Default::default);
static TMP_COUNTER: AtomicU32 = AtomicU32::new(0);

/// Points after which a write can be cut short, in order. Tests inject a failure at each one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Step {
    Preserved,
    TmpSynced,
    CorruptMoved,
    BackedUp,
    Renamed,
    DirSynced,
}

pub type Hook<'a> = &'a (dyn Fn(Step) -> io::Result<()> + Send + Sync);

#[derive(Debug)]
pub struct AtomicRead {
    /// None when neither the primary nor the backup was usable.
    pub value: Option<Value>,
    /// The primary existed but failed to parse.
    pub corrupted: bool,
    /// The value came from the `.bak` sibling.
    pub recovered: bool,
    /// Exact bytes of `value`, also when it came from the backup.
    pub contents: Option<Vec<u8>>,
}

enum Probe {
    Ok(Value, Vec<u8>),
    Missing,
    Corrupt,
}

pub async fn write_file_atomic_queued<T: Send>(
    path: &Path,
    contents: &str,
    validate_existing: impl FnOnce(&Value) -> io::Result<T> + Send,
    preserve_existing_as: impl FnOnce(&T) -> Option<PathBuf> + Send,
) -> io::Result<()> {
    write_file_atomic_queued_with_hook(path, contents, validate_existing, preserve_existing_as, &|_| Ok(())).await
}

pub async fn write_file_atomic_queued_with_hook<T: Send>(
    path: &Path,
    contents: &str,
    validate_existing: impl FnOnce(&Value) -> io::Result<T> + Send,
    preserve_existing_as: impl FnOnce(&T) -> Option<PathBuf> + Send,
    hook: Hook<'_>,
) -> io::Result<()> {
    enqueue(path, async {
        let existing = read_json_with_backup(path).await?;
        if existing.corrupted && !existing.recovered {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("Cannot overwrite invalid saved data at {}; repair or restore it first.", path.display()),
            ));
        }
        let validated = existing.value.as_ref().map(validate_existing).transpose()?;
        let dir = parent_of(path);
        fs::create_dir_all(&dir).await?;
        let preserved = validated.as_ref().and_then(preserve_existing_as);
        if let (Some(preserved), Some(bytes)) = (preserved, &existing.contents) {
            // A migration copy is immutable and separate from the rotating recovery backup.
            let mut file = fs::OpenOptions::new().write(true).create_new(true).open(preserved).await?;
            file.write_all(bytes).await?;
            file.sync_all().await?;
            drop(file);
            sync_dir(&dir).await;
            hook(Step::Preserved)?;
        }
        let tmp = suffixed(path, &format!(".{}.{}{TMP_SUFFIX}", std::process::id(), uuid::Uuid::new_v4()));
        write_synced(&tmp, contents.as_bytes()).await?;
        hook(Step::TmpSynced)?;
        if let Err(error) = promote(&tmp, path, existing.corrupted, hook).await {
            let _ = fs::remove_file(&tmp).await;
            return Err(error);
        }
        sync_dir(&dir).await;
        hook(Step::DirSynced)
    })
    .await
}

/// Reads `path`, falling back to `<path>.bak` when the primary is missing or corrupt. A missing
/// primary with no backup is the normal never-written case and is not flagged corrupt.
pub async fn read_json_with_backup(path: &Path) -> io::Result<AtomicRead> {
    let primary = probe(path).await?;
    if let Probe::Ok(value, contents) = primary {
        return Ok(AtomicRead { value: Some(value), corrupted: false, recovered: false, contents: Some(contents) });
    }
    let backup = probe(&suffixed(path, ".bak")).await?;
    if let Probe::Ok(value, contents) = backup {
        let corrupted = matches!(primary, Probe::Corrupt);
        return Ok(AtomicRead { value: Some(value), corrupted, recovered: true, contents: Some(contents) });
    }
    let corrupted = matches!(primary, Probe::Corrupt) || matches!(backup, Probe::Corrupt);
    Ok(AtomicRead { value: None, corrupted, recovered: false, contents: None })
}

/// Unqueued replace with no backup, for files nobody else reads concurrently by name.
pub async fn write_file_atomic(path: &Path, data: &[u8]) -> io::Result<()> {
    let dir = parent_of(path);
    fs::create_dir_all(&dir).await?;
    let counter = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp = suffixed(path, &format!(".{}.{counter}.{}{TMP_SUFFIX}", std::process::id(), uuid::Uuid::new_v4().simple()));
    write_synced(&tmp, data).await?;
    if let Err(error) = rename_replace(&tmp, path).await {
        let _ = fs::remove_file(&tmp).await;
        return Err(error);
    }
    sync_dir(&dir).await;
    Ok(())
}

pub async fn write_json_file_atomic(path: &Path, value: &impl serde::Serialize) -> io::Result<()> {
    let mut text = serde_json::to_string_pretty(value).map_err(io::Error::other)?;
    text.push('\n');
    write_file_atomic(path, text.as_bytes()).await
}

async fn promote(tmp: &Path, path: &Path, preserve_corrupt: bool, hook: Hook<'_>) -> io::Result<()> {
    if !preserve_corrupt {
        // Copy aside, then replace in one rename: moving the primary first would let readers see ENOENT.
        match fs::copy(path, suffixed(path, ".bak")).await {
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        hook(Step::BackedUp)?;
    } else {
        // Recovery must not replace the good backup with corrupt bytes.
        match rename_replace(path, &suffixed(path, &format!(".corrupt.{}", uuid::Uuid::new_v4()))).await {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        hook(Step::CorruptMoved)?;
    }
    rename_replace(tmp, path).await?;
    hook(Step::Renamed)
}

/// Windows refuses to replace a file another process has open for a moment; the primary stays put
/// while retrying, because unlinking it would expose missing state.
async fn rename_replace(src: &Path, dest: &Path) -> io::Result<()> {
    let mut attempt = 0;
    loop {
        match fs::rename(src, dest).await {
            Ok(()) => return Ok(()),
            Err(error) if cfg!(windows) && is_replace_error(&error) && attempt < RENAME_RETRIES => {
                tokio::time::sleep(backoff(attempt)).await;
                attempt += 1;
            }
            Err(error) => return Err(error),
        }
    }
}

fn backoff(attempt: u32) -> Duration {
    Duration::from_millis((5u64 << attempt).min(100) + u64::from(attempt % 7))
}

fn is_replace_error(error: &io::Error) -> bool {
    use io::ErrorKind::{AlreadyExists, PermissionDenied};
    // 5 access denied, 32 sharing violation, 33 lock violation: node reports the last two as EBUSY.
    matches!(error.kind(), PermissionDenied | AlreadyExists) || matches!(error.raw_os_error(), Some(5 | 32 | 33))
}

async fn write_synced(path: &Path, data: &[u8]) -> io::Result<()> {
    let mut file = fs::File::create(path).await?;
    file.write_all(data).await?;
    file.sync_all().await
}

/// Best effort: some platforms (Windows) reject opening a directory, which only weakens durability.
async fn sync_dir(dir: &Path) {
    if let Ok(handle) = fs::File::open(dir).await {
        let _ = handle.sync_all().await;
    }
}

async fn probe(path: &Path) -> io::Result<Probe> {
    let raw = match fs::read(path).await {
        Ok(raw) => raw,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Probe::Missing),
        Err(error) => return Err(error),
    };
    Ok(match serde_json::from_slice(&raw) {
        Ok(value) => Probe::Ok(value, raw),
        Err(_) => Probe::Corrupt,
    })
}

async fn enqueue<T>(path: &Path, work: impl Future<Output = io::Result<T>>) -> io::Result<T> {
    let lock = QUEUES.lock().unwrap_or_else(|e| e.into_inner()).entry(path.to_path_buf()).or_default().clone();
    let result = {
        let _turn = lock.lock().await;
        work.await
    };
    let mut queues = QUEUES.lock().unwrap_or_else(|e| e.into_inner());
    // Only the map and this call hold the lock: nobody is waiting behind us.
    if Arc::strong_count(&lock) == 2 {
        queues.remove(path);
    }
    result
}

fn parent_of(path: &Path) -> PathBuf {
    match path.parent() {
        Some(dir) if !dir.as_os_str().is_empty() => dir.to_path_buf(),
        _ => PathBuf::from("."),
    }
}

fn suffixed(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    name.into()
}
