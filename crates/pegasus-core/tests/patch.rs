use pegasus_core::patch::*;
use pegasus_core::protocol::SessionTranscriptDelta;
use pegasus_core::state::DesktopAppState;
use serde_json::{Map, Value};
use std::io::BufRead;
use std::path::PathBuf;

const SEED: u32 = 20261221;
const CASES: usize = 10_000;

fn canonical(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(canonical).collect()),
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            Value::Object(keys.into_iter().map(|k| (k.clone(), canonical(&map[k]))).collect::<Map<_, _>>())
        }
        other => other.clone(),
    }
}

fn text<T: serde::Serialize>(value: &T) -> String {
    serde_json::to_string(&canonical(&serde_json::to_value(value).unwrap())).unwrap()
}

fn fixtures() -> PathBuf {
    let dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap_or_else(|_| env!("CARGO_MANIFEST_DIR").into()));
    let out = std::env::temp_dir().join(format!("pegasus-state-patch-fuzz-{}.ndjson", std::process::id()));
    let status = std::process::Command::new("node")
        .arg("--no-warnings")
        .arg(dir.join("../../scripts/state-patch-fuzz.mjs"))
        .arg(format!("--seed={SEED}"))
        .arg(format!("--cases={CASES}"))
        .arg(format!("--out={}", out.display()))
        .status()
        .expect("node must be on PATH to generate the TS side of the fuzz");
    assert!(status.success(), "scripts/state-patch-fuzz.mjs failed: {status}");
    out
}

#[test]
fn rust_patch_matches_ts_on_10k_seeded_pairs() {
    let path = fixtures();
    let file = std::fs::File::open(&path).unwrap();
    let (mut cases, mut patches, mut exact, mut deltas) = (0, 0, 0, 0);
    for line in std::io::BufReader::new(file).lines() {
        let case: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let n = &case["case"];
        let prev: DesktopAppState = serde_json::from_value(case["prev"].clone()).unwrap();
        let next: DesktopAppState = serde_json::from_value(case["next"].clone()).unwrap();
        let ours = diff_desktop_state(&prev, &next, case["sequence"].as_u64().unwrap());
        assert_eq!(text(&ours), text(&case["patch"]), "case {n}: Rust patch differs from TS patch");
        if let Some(patch) = &ours {
            patches += 1;
            let applied = apply_desktop_state_patch(&prev, patch).unwrap();
            assert_eq!(text(&applied), text(&case["wire"]), "case {n}: Rust apply differs from TS apply");
            if case["wireExact"] == true {
                exact += 1;
                assert_eq!(applied, next, "case {n}: apply(prev, diff(prev, next)) != next");
            }
        }

        let (t_prev, t_next) = (&case["tPrev"], &case["tNext"]);
        let some = |v: &Value| (!v.is_null()).then(|| v.clone());
        let (t_prev, t_next) = (some(t_prev), some(t_next));
        let change = transcript_change(t_prev.as_ref(), t_next.as_ref(), case["tSequence"].as_u64().unwrap());
        let expected = &case["change"];
        match &change {
            TranscriptChange::None => assert_eq!(expected, "none", "case {n}"),
            TranscriptChange::Full => assert_eq!(expected, "full", "case {n}"),
            TranscriptChange::Delta(delta) => {
                deltas += 1;
                assert_eq!(text(delta), text(expected), "case {n}: transcript delta differs from TS");
                let round: SessionTranscriptDelta = serde_json::from_value(expected.clone()).unwrap();
                let applied = apply_transcript_delta(t_prev.as_ref(), &round).unwrap();
                assert_eq!(text(&applied), text(t_next.as_ref().unwrap()), "case {n}: transcript apply != next");
            }
        }
        cases += 1;
    }
    let _ = std::fs::remove_file(&path);
    eprintln!("state-patch fuzz: seed {SEED}, {cases} cases, {patches} patches, {exact} exact over JSON, {deltas} transcript deltas");
    assert_eq!(cases, CASES);
    assert!(patches > CASES / 2 && deltas > CASES / 4, "the generator stopped producing changes");
}

#[test]
fn unchanged_state_has_no_patch_and_revision_alone_is_not_a_change() {
    let prev = DesktopAppState::default();
    let next = DesktopAppState { revision: 7, ..prev.clone() };
    assert_eq!(diff_desktop_state(&prev, &next, 1), None);
}
