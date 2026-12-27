use pegasus_ui::timeline_model::{Item, Options, Row, TurnChanges, build};
use serde::Deserialize;

#[derive(Deserialize)]
struct Case {
    source: Vec<Item>,
    options: CaseOptions,
    rows: Vec<Expected>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CaseOptions {
    last_turn_running: bool,
    turn_changes: Vec<TurnChanges>,
    subagents_working: Vec<String>,
}

#[derive(Debug, PartialEq, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case", rename_all_fields = "camelCase")]
enum Derived {
    TurnMarker { id: String, duration_ms: i64 },
    TurnChanges { id: String, turn: TurnChanges },
    ToolGroup { id: String, label: String, tools: Vec<Item> },
}

#[derive(Debug, PartialEq, Deserialize)]
#[serde(untagged)]
enum Expected {
    Derived(Derived),
    Item(Item),
}

fn plain(row: Row) -> Expected {
    Expected::Derived(match row {
        Row::Item(item) => return Expected::Item(item.into_owned()),
        Row::TurnMarker { id, duration_ms } => Derived::TurnMarker { id, duration_ms },
        Row::TurnChanges { id, turn } => Derived::TurnChanges { id, turn: turn.clone() },
        Row::ToolGroup { id, label, tools } => Derived::ToolGroup { id, label, tools: tools.into_iter().map(|t| t.into_owned()).collect() },
    })
}

/// The fixture holds what `timeline-turns.ts` returns; `timeline-model.gen.mjs` writes it.
#[test]
fn every_row_matches_the_typescript_timeline() {
    let cases: Vec<Case> = serde_json::from_str(include_str!("fixtures/timeline-model.json")).unwrap();
    assert_eq!(cases.len(), 120);
    for (i, case) in cases.into_iter().enumerate() {
        let options = Options {
            last_turn_running: case.options.last_turn_running,
            turn_changes: &case.options.turn_changes,
            subagents_working: &case.options.subagents_working,
        };
        let rows: Vec<Expected> = build(&case.source, &options).into_iter().map(plain).collect();
        assert_eq!(rows, case.rows, "case {i}");
    }
}
