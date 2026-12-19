use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use pegasus_core::atomic::*;
use serde_json::{Value, json};

struct Dir(PathBuf);

impl Dir {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("pegasus-atomic-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        Dir(dir)
    }
}

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn names(dir: &Path) -> Vec<String> {
    let mut all: Vec<String> = std::fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into()).collect();
    all.sort();
    all
}

fn ok(value: &Value) -> io::Result<Value> {
    Ok(value.clone())
}

fn never(_: &Value) -> Option<PathBuf> {
    None
}

async fn write(path: &Path, text: &str) -> io::Result<()> {
    write_file_atomic_queued(path, text, ok, never).await
}

#[tokio::test]
async fn first_write_creates_parents_and_no_bak() {
    let dir = Dir::new();
    let path = dir.0.join("a/b/state.json");
    write(&path, "{\"n\":1}\n").await.unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\"n\":1}\n");
    assert_eq!(names(path.parent().unwrap()), ["state.json"]);
}

#[tokio::test]
async fn second_write_keeps_previous_as_bak_and_leaves_no_tmp() {
    let dir = Dir::new();
    let path = dir.0.join("state.json");
    write(&path, "{\"n\":1}").await.unwrap();
    write(&path, "{\"n\":2}").await.unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\"n\":2}");
    assert_eq!(std::fs::read_to_string(dir.0.join("state.json.bak")).unwrap(), "{\"n\":1}");
    assert_eq!(names(&dir.0), ["state.json", "state.json.bak"]);
}

#[tokio::test]
async fn read_missing_is_not_corrupt() {
    let dir = Dir::new();
    let read = read_json_with_backup(&dir.0.join("none.json")).await.unwrap();
    assert!(read.value.is_none() && !read.corrupted && !read.recovered && read.contents.is_none());
}

#[tokio::test]
async fn read_recovers_from_bak_when_primary_is_missing_or_corrupt() {
    let dir = Dir::new();
    let path = dir.0.join("state.json");
    std::fs::write(dir.0.join("state.json.bak"), "{\"n\":1}").unwrap();
    let read = read_json_with_backup(&path).await.unwrap();
    assert_eq!(read.value, Some(json!({"n": 1})));
    assert!(read.recovered && !read.corrupted);
    assert_eq!(read.contents.as_deref(), Some(&b"{\"n\":1}"[..]));

    std::fs::write(&path, "{trunc").unwrap();
    let read = read_json_with_backup(&path).await.unwrap();
    assert_eq!(read.value, Some(json!({"n": 1})));
    assert!(read.recovered && read.corrupted);
}

#[tokio::test]
async fn read_reports_corrupt_when_nothing_is_usable() {
    let dir = Dir::new();
    let path = dir.0.join("state.json");
    std::fs::write(&path, "{trunc").unwrap();
    let read = read_json_with_backup(&path).await.unwrap();
    assert!(read.value.is_none() && read.corrupted && !read.recovered);
}

#[tokio::test]
async fn refuses_to_overwrite_when_primary_and_bak_are_both_unusable() {
    let dir = Dir::new();
    let path = dir.0.join("state.json");
    std::fs::write(&path, "{trunc").unwrap();
    let error = write(&path, "{}").await.unwrap_err();
    assert!(error.to_string().contains("Cannot overwrite invalid saved data"));
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "{trunc");
}

#[tokio::test]
async fn recovery_moves_corrupt_primary_aside_and_keeps_good_bak() {
    let dir = Dir::new();
    let path = dir.0.join("state.json");
    std::fs::write(dir.0.join("state.json.bak"), "{\"n\":1}").unwrap();
    std::fs::write(&path, "{trunc").unwrap();
    write(&path, "{\"n\":2}").await.unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\"n\":2}");
    assert_eq!(std::fs::read_to_string(dir.0.join("state.json.bak")).unwrap(), "{\"n\":1}");
    let corrupt: Vec<_> = names(&dir.0).into_iter().filter(|n| n.starts_with("state.json.corrupt.")).collect();
    assert_eq!(corrupt.len(), 1);
    assert_eq!(std::fs::read_to_string(dir.0.join(&corrupt[0])).unwrap(), "{trunc");
}

#[tokio::test]
async fn validate_error_aborts_before_any_change() {
    let dir = Dir::new();
    let path = dir.0.join("state.json");
    write(&path, "{\"n\":1}").await.unwrap();
    let reject = |_: &Value| -> io::Result<()> { Err(io::Error::new(io::ErrorKind::InvalidData, "bad schema")) };
    let error = write_file_atomic_queued(&path, "{\"n\":2}", reject, |_: &()| None).await.unwrap_err();
    assert_eq!(error.to_string(), "bad schema");
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\"n\":1}");
    assert_eq!(names(&dir.0), ["state.json"]);
}

#[tokio::test]
async fn preserve_existing_as_copies_validated_bytes_once() {
    let dir = Dir::new();
    let path = dir.0.join("state.json");
    let old = "{\"version\":18}\n";
    std::fs::write(&path, old).unwrap();
    let copy = dir.0.join("state.pre-v19.json");
    let target = copy.clone();
    write_file_atomic_queued(&path, "{\"version\":19}", ok, move |_| Some(target)).await.unwrap();
    assert_eq!(std::fs::read_to_string(&copy).unwrap(), old);
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\"version\":19}");
    let target = copy.clone();
    let error = write_file_atomic_queued(&path, "{\"version\":19}", ok, move |_| Some(target)).await.unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::AlreadyExists);
    assert_eq!(std::fs::read_to_string(&copy).unwrap(), old);
}

#[tokio::test]
async fn preserve_is_skipped_on_first_write() {
    let dir = Dir::new();
    let path = dir.0.join("state.json");
    write_file_atomic_queued(&path, "{}", ok, |_| Some(dir.0.join("never"))).await.unwrap();
    assert_eq!(names(&dir.0), ["state.json"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_writes_serialize_and_leave_one_payload() {
    let dir = Dir::new();
    let path = dir.0.join("state.json");
    let payloads: Vec<String> = (0..40).map(|i| format!("{{\"n\":{i},\"pad\":\"{}\"}}", "x".repeat(i * 32))).collect();
    let tasks: Vec<_> = payloads
        .iter()
        .cloned()
        .map(|p| {
            let path = path.clone();
            tokio::spawn(async move { write(&path, &p).await })
        })
        .collect();
    for task in tasks {
        task.await.unwrap().unwrap();
    }
    let last = std::fs::read_to_string(&path).unwrap();
    assert!(payloads.contains(&last));
    assert_eq!(names(&dir.0), ["state.json", "state.json.bak"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn readers_never_see_the_primary_missing_during_replacement() {
    let dir = Dir::new();
    let path = dir.0.join("state.json");
    write(&path, "{\"n\":0}\n").await.unwrap();
    let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let (reader_path, reader_stop) = (path.clone(), stop.clone());
    let reader = tokio::task::spawn_blocking(move || {
        let (mut reads, mut missing) = (0u32, 0u32);
        while !reader_stop.load(std::sync::atomic::Ordering::Relaxed) {
            match std::fs::read_to_string(&reader_path) {
                Ok(_) => reads += 1,
                Err(e) if e.kind() == io::ErrorKind::NotFound => missing += 1,
                Err(_) => {}
            }
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        (reads, missing)
    });
    for n in 1..=30 {
        write(&path, &format!("{{\"n\":{n}}}\n")).await.unwrap();
    }
    stop.store(true, std::sync::atomic::Ordering::Relaxed);
    let (reads, missing) = reader.await.unwrap();
    assert!(reads > 0);
    assert_eq!(missing, 0);
}

#[tokio::test]
async fn queue_survives_a_failed_write() {
    let dir = Dir::new();
    let path = dir.0.join("state.json");
    write(&path, "{\"n\":1}").await.unwrap();
    let fail = |_: Step| Err(io::Error::other("boom"));
    write_file_atomic_queued_with_hook(&path, "{\"n\":2}", ok, never, &fail).await.unwrap_err();
    write(&path, "{\"n\":3}").await.unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\"n\":3}");
}

#[tokio::test]
async fn plain_atomic_write_replaces_and_leaves_only_the_target() {
    let dir = Dir::new();
    let path = dir.0.join("nested/catalog.json");
    write_file_atomic(&path, b"one").await.unwrap();
    write_file_atomic(&path, b"two").await.unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), b"two");
    assert_eq!(names(path.parent().unwrap()), ["catalog.json"]);
    write_json_file_atomic(&path, &json!({"a": 1})).await.unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\n  \"a\": 1\n}\n");
}

#[cfg(windows)]
#[tokio::test]
async fn waits_out_a_reader_that_holds_the_file_without_delete_sharing() {
    use std::os::windows::fs::OpenOptionsExt;
    let dir = Dir::new();
    let path = dir.0.join("state.json");
    write(&path, "{\"n\":1}").await.unwrap();
    let held = std::fs::OpenOptions::new().read(true).share_mode(1).open(&path).unwrap();
    let probe = dir.0.join("probe");
    std::fs::write(&probe, "x").unwrap();
    assert!(std::fs::rename(&probe, &path).is_err());
    let release = tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        drop(held);
    });
    write(&path, "{\"n\":2}").await.unwrap();
    release.await.unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\"n\":2}");
}

const STEPS: [Step; 6] = [Step::Preserved, Step::TmpSynced, Step::CorruptMoved, Step::BackedUp, Step::Renamed, Step::DirSynced];

#[derive(Clone, Copy, Debug)]
enum Start {
    Fresh,
    Existing,
    CorruptPrimary,
}

/// Fails the write right after `fail_at`, then reads the way a restarted process would.
async fn inject(start: Start, fail_at: Option<Step>, with_preserve: bool) -> (Option<Value>, Vec<Step>) {
    let dir = Dir::new();
    let path = dir.0.join("state.json");
    match start {
        Start::Fresh => {}
        Start::Existing => std::fs::write(&path, "{\"n\":1}").unwrap(),
        Start::CorruptPrimary => {
            std::fs::write(dir.0.join("state.json.bak"), "{\"n\":1}").unwrap();
            std::fs::write(&path, "{trunc").unwrap();
        }
    }
    let seen = Mutex::new(Vec::new());
    let hook = |step: Step| {
        seen.lock().unwrap().push(step);
        if Some(step) == fail_at { Err(io::Error::other("injected")) } else { Ok(()) }
    };
    let preserve = dir.0.join("state.preserved.json");
    let result = write_file_atomic_queued_with_hook(
        &path,
        "{\"n\":2}",
        ok,
        |_| with_preserve.then(|| preserve.clone()),
        &hook,
    )
    .await;
    assert_eq!(result.is_err(), fail_at.is_some_and(|s| seen.lock().unwrap().contains(&s)), "{start:?} {fail_at:?}");
    let read = read_json_with_backup(&path).await.unwrap();
    let steps = seen.into_inner().unwrap();
    (read.value, steps)
}

#[tokio::test]
async fn crash_after_every_step_reads_old_or_new_never_neither() {
    let old = json!({"n": 1});
    let new = json!({"n": 2});
    let mut injected = 0;
    for start in [Start::Existing, Start::CorruptPrimary] {
        for with_preserve in [false, true] {
            let (_, reached) = inject(start, None, with_preserve).await;
            for step in STEPS.into_iter().filter(|s| reached.contains(s)) {
                let (value, _) = inject(start, Some(step), with_preserve).await;
                assert!(value == Some(old.clone()) || value == Some(new.clone()), "{start:?} after {step:?}: {value:?}");
                injected += 1;
            }
        }
    }
    let (_, reached) = inject(Start::Fresh, None, false).await;
    for step in STEPS.into_iter().filter(|s| reached.contains(s)) {
        let (value, _) = inject(Start::Fresh, Some(step), false).await;
        assert!(value.is_none() || value == Some(new.clone()), "fresh after {step:?}: {value:?}");
        injected += 1;
    }
    println!("crash points injected: {injected}");
    assert!(injected >= 14);
}

#[tokio::test]
async fn crash_before_first_step_leaves_the_old_value() {
    let dir = Dir::new();
    let path = dir.0.join("state.json");
    std::fs::write(&path, "{\"n\":1}").unwrap();
    let preserve = dir.0.join("copy.json");
    std::fs::write(&preserve, "occupied").unwrap();
    write_file_atomic_queued(&path, "{\"n\":2}", ok, |_| Some(preserve.clone())).await.unwrap_err();
    let read = read_json_with_backup(&path).await.unwrap();
    assert_eq!(read.value, Some(json!({"n": 1})));
}
