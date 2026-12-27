use std::collections::HashSet;

use chrono::{DateTime, FixedOffset, TimeZone};
use pegasus_core::state::{DesktopAppState, ThreadGrouping};
use pegasus_ui::sidebar_model::{Environment, ShortcutOptions, SidebarModel, Thread, build, shortcut_order};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fixture {
    now: i64,
    offset_seconds: i32,
    cases: Vec<Case>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Case {
    state: serde_json::Map<String, Value>,
    folded: HashSet<String>,
    options: Options,
    model: Value,
    folded_model: Value,
    by_time: Vec<String>,
    by_workspace: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Options {
    expanded: HashSet<String>,
    archived_open: bool,
    working_folded: bool,
    collapsed_workspace_ids: Vec<String>,
}

fn rows(threads: &[Thread]) -> Vec<String> {
    threads
        .iter()
        .map(|t| {
            let environment = match t.environment {
                Environment::Local => "local".to_owned(),
                Environment::Worktree { label, branch } => format!("{label}@{}", branch.unwrap_or("detached")),
            };
            let parent = t.parent.map(|p| p.to_string()).unwrap_or_default();
            format!("{}|{}|{environment}|{}|{parent}|{}|{}", t.folder_id, t.key(), t.context_label, t.child_count, t.children_running)
        })
        .collect()
}

fn show(m: &SidebarModel) -> Value {
    json!({
        "workspaceGroups": m.workspace_groups.iter().map(|(w, t)| (&w.id, rows(t))).collect::<Vec<_>>(),
        "pinned": rows(&m.pinned),
        "needsYou": rows(&m.needs_you),
        "working": rows(&m.working),
        "recency": m.recency.iter().map(|(b, t)| (b.label(), rows(t))).collect::<Vec<_>>(),
        "archived": rows(&m.archived),
        "snoozed": rows(&m.snoozed),
        "recencyOrder": rows(&m.recency_order),
    })
}

/// The fixture holds what `thread-groups.ts` returns; `sidebar-model.gen.mjs` writes it.
#[test]
fn every_list_matches_the_typescript_sidebar() {
    let fixture: Fixture = serde_json::from_str(include_str!("fixtures/sidebar-model.json")).unwrap();
    assert_eq!(fixture.cases.len(), 40);
    let now: DateTime<FixedOffset> = FixedOffset::east_opt(fixture.offset_seconds).unwrap().timestamp_millis_opt(fixture.now).unwrap();
    for (i, case) in fixture.cases.into_iter().enumerate() {
        let mut full = serde_json::to_value(DesktopAppState::default()).unwrap();
        full.as_object_mut().unwrap().extend(case.state);
        let state: DesktopAppState = serde_json::from_value(full).unwrap();
        let mut model = build(&state, &now);
        assert_eq!(show(&model), case.model, "case {i}");
        model.fold(&case.folded);
        assert_eq!(show(&model), case.folded_model, "case {i} folded");
        let options = ShortcutOptions {
            expanded: Some(&case.options.expanded),
            archived_open: case.options.archived_open,
            working_folded: case.options.working_folded,
            collapsed_workspaces: &case.options.collapsed_workspace_ids,
        };
        for (grouping, expected) in [(ThreadGrouping::Time, case.by_time), (ThreadGrouping::Workspace, case.by_workspace)] {
            let actual: Vec<String> = shortcut_order(&model, grouping, &options).iter().map(|t| t.key().to_string()).collect();
            assert_eq!(actual, expected, "case {i} {grouping:?}");
        }
    }
}
