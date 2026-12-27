use pegasus_ui::tool_text::*;
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
struct Fixture {
    names: Vec<(String, String, bool)>,
    durations: Vec<(i64, String)>,
    titles: Vec<(String, Option<String>)>,
    inputs: Vec<(Value, String, String)>,
    outputs: Vec<(Value, String, Option<String>)>,
    stats: Vec<(String, usize, usize)>,
}

/// The fixture holds what the TypeScript helpers return; `tool-text.gen.mjs` writes it.
#[test]
fn tool_text_matches_the_typescript_helpers() {
    let f: Fixture = serde_json::from_str(include_str!("fixtures/tool-text.json")).unwrap();
    let mut wrong = Vec::new();
    let mut check = |what: String, got: String, want: String| {
        if got != want {
            wrong.push(format!("{what}\n   got {got}\n  want {want}"));
        }
    };
    for (name, human, write) in f.names {
        check(format!("name {name:?}"), format!("{:?}", (human_tool_name(&name), is_write_tool(&name))), format!("{:?}", (human, write)));
    }
    for (ms, want) in f.durations {
        check(format!("duration {ms}"), worked_duration(ms), want);
    }
    for (text, want) in f.titles {
        check(format!("title {text:?}"), format!("{:?}", thinking_title(&text)), format!("{want:?}"));
    }
    for (input, text, file) in f.inputs {
        check(format!("input {input}"), readable_input(&input), text);
        check(format!("file of {input}"), file_name(Some(&input)).unwrap_or_default().to_owned(), file);
    }
    for (output, text, diff) in f.outputs {
        check(format!("output {output}"), readable_output(&output), text);
        check(format!("diff of {output}"), format!("{:?}", diff_text(Some(&output))), format!("{:?}", diff.as_deref()));
    }
    for (diff, added, removed) in f.stats {
        check(format!("stats {diff:?}"), format!("{:?}", diff_stats(&diff)), format!("{:?}", (added, removed)));
    }
    assert!(wrong.is_empty(), "{} differ:\n{}", wrong.len(), wrong.join("\n"));
}
