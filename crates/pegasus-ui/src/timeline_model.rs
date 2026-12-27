//! Which rows a chat shows and in what order. Port of `timeline-turns.ts` and `exploreKind` in `tool-labels.ts`.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};

use chrono::DateTime;
use pegasus_core::review_types::TurnChangedFile;
use serde::Deserialize;
use serde_json::Value;

const MIN_WORKED_MS: i64 = 1_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Role {
    User,
    Assistant,
    BranchSummary,
    CompactionSummary,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Tone {
    Neutral,
    Success,
    Warning,
    Error,
    Working,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ToolStatus {
    Running,
    Success,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ActivityState {
    Solving,
    Listening,
    Searching,
    Connecting,
    Composing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Presentation {
    Inline,
    Divider,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum Attachment {
    Image { mime_type: String, data: String, name: Option<String> },
    File { name: String, mime_type: String, fs_path: String, size_bytes: Option<u64> },
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub role: Role,
    pub text: String,
    #[serde(default)]
    pub attachments: Vec<Attachment>,
    pub created_at: String,
    /// The saved entry's id; a live row can keep its own.
    pub source_message_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Custom {
    pub id: String,
    pub created_at: String,
    pub custom_type: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Thinking {
    pub id: String,
    pub created_at: String,
    pub text: String,
    pub duration_ms: Option<i64>,
    /// Still streaming in a running turn.
    #[serde(default)]
    pub open: bool,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct CardRow {
    pub label: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum CardAction {
    OpenFile { label: String, path: String, line: Option<u32> },
    Composer { label: String, text: String },
    Url { label: String, url: String },
    Command { label: String, command: String },
    OpenThread { label: String, session_id: String },
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ExtensionCard {
    pub key: Option<String>,
    pub title: String,
    pub subtitle: Option<String>,
    pub tone: Tone,
    pub rows: Vec<CardRow>,
    pub actions: Vec<CardAction>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Card {
    pub id: String,
    pub created_at: String,
    pub card: ExtensionCard,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Activity {
    pub id: String,
    pub created_at: String,
    pub label: String,
    pub detail: Option<String>,
    #[serde(default)]
    pub entries: Vec<String>,
    pub metadata: Option<String>,
    pub tone: Option<Tone>,
    pub activity_state: Option<ActivityState>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tool {
    pub id: String,
    pub call_id: String,
    pub tool_name: String,
    pub status: ToolStatus,
    pub label: String,
    pub detail: Option<String>,
    pub metadata: Option<String>,
    pub created_at: String,
    pub input: Option<Value>,
    pub output: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub id: String,
    pub created_at: String,
    pub label: String,
    pub metadata: Option<String>,
    pub presentation: Presentation,
}

/// The transcript without its pins, which show above the composer.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Item {
    Message(Message),
    Custom(Custom),
    Thinking(Thinking),
    Card(Card),
    Activity(Activity),
    Tool(Tool),
    Summary(Summary),
}

impl Item {
    pub fn id(&self) -> &str {
        match self {
            Item::Message(i) => &i.id,
            Item::Custom(i) => &i.id,
            Item::Thinking(i) => &i.id,
            Item::Card(i) => &i.id,
            Item::Activity(i) => &i.id,
            Item::Tool(i) => &i.id,
            Item::Summary(i) => &i.id,
        }
    }

    pub fn created_at(&self) -> &str {
        match self {
            Item::Message(i) => &i.created_at,
            Item::Custom(i) => &i.created_at,
            Item::Thinking(i) => &i.created_at,
            Item::Card(i) => &i.created_at,
            Item::Activity(i) => &i.created_at,
            Item::Tool(i) => &i.created_at,
            Item::Summary(i) => &i.created_at,
        }
    }

    fn created_ms(&self) -> Option<i64> {
        DateTime::parse_from_rfc3339(self.created_at()).ok().map(|t| t.timestamp_millis())
    }

    fn is_user(&self) -> bool {
        matches!(self, Item::Message(m) if m.role == Role::User)
    }

    fn is_working(&self) -> bool {
        matches!(self, Item::Activity(a) if a.tone == Some(Tone::Working))
    }
}

/// What one captured turn changed, tied to that turn's transcript entries.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnChanges {
    pub checkpoint_id: String,
    pub checkout_id: String,
    pub entry_ids: Vec<String>,
    pub files: Vec<TurnChangedFile>,
}

#[derive(Debug, Clone, PartialEq)]
#[expect(clippy::large_enum_variant, reason = "nearly every row is an Item, so boxing it would only add an allocation per row")]
pub enum Row<'a> {
    Item(Cow<'a, Item>),
    TurnMarker { id: String, duration_ms: i64 },
    TurnChanges { id: String, turn: &'a TurnChanges },
    ToolGroup { id: String, label: String, tools: Vec<Cow<'a, Item>> },
}

impl Row<'_> {
    pub fn id(&self) -> &str {
        match self {
            Row::Item(item) => item.id(),
            Row::TurnMarker { id, .. } | Row::TurnChanges { id, .. } | Row::ToolGroup { id, .. } => id,
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct Options<'a> {
    pub last_turn_running: bool,
    pub turn_changes: &'a [TurnChanges],
    /// Titles of this chat's subagents that still work after its own turn ended.
    pub subagents_working: &'a [String],
}

/// Unchanged items stay borrowed, so a long chat is not copied each time it is laid out.
pub fn build<'a>(source: &'a [Item], options: &Options<'a>) -> Vec<Row<'a>> {
    let mut items: Vec<Cow<'a, Item>> = source.iter().map(Cow::Borrowed).collect();
    if let Some(index) = items.iter().position(|i| i.is_working()) {
        let working = items.remove(index);
        items.push(working);
    }
    set_thought_durations(&mut items, options.last_turn_running);
    let mut items = merge_generative_ui(items, options.last_turn_running);
    push_subagents(&mut items, options);

    let mut markers = turn_markers(&items, options.last_turn_running);
    let mut cards = card_positions(&items, options.turn_changes);
    let end_marker = markers.remove(&items.len());
    let mut rows = Vec::with_capacity(items.len() + markers.len() + cards.len() + 1);
    for (index, item) in items.into_iter().enumerate() {
        rows.extend(markers.remove(&index));
        rows.push(Row::Item(item));
        for turn in cards.remove(&index).unwrap_or_default() {
            rows.push(Row::TurnChanges { id: format!("turn-changes:{}", turn.checkpoint_id), turn });
        }
    }
    rows.extend(end_marker);
    fold_explores(rows)
}

/// Live thinking ends where the next row starts. Under a second means both rows share one saved timestamp.
fn set_thought_durations(items: &mut [Cow<Item>], running: bool) {
    for index in 0..items.len() {
        if !matches!(&*items[index], Item::Thinking(t) if t.duration_ms.is_none()) {
            continue;
        }
        let next = items[index + 1..].iter().find(|i| !i.is_working());
        let open = next.is_none() && running;
        let duration = next.and_then(|n| Some(n.created_ms()? - items[index].created_ms()?)).filter(|ms| *ms >= MIN_WORKED_MS);
        if !open && duration.is_none() {
            continue;
        }
        if let Item::Thinking(thinking) = items[index].to_mut() {
            thinking.open |= open;
            thinking.duration_ms = duration;
        }
    }
}

fn ui_key(item: &Item) -> Option<String> {
    let Item::Tool(tool) = item else { return None };
    if tool.tool_name != "show_ui" {
        return None;
    }
    let key = tool.input.as_ref()?.get("key")?.as_str()?.trim();
    (!key.is_empty()).then(|| key.to_owned())
}

/// A keyed `show_ui` stays where it first appeared and shows its latest call.
/// An `ask_user` left waiting with no run going can no longer be answered.
fn merge_generative_ui(items: Vec<Cow<Item>>, running: bool) -> Vec<Cow<Item>> {
    let mut latest: HashMap<String, (usize, Cow<Item>)> = HashMap::new();
    for (index, item) in items.iter().enumerate() {
        if let Some(key) = ui_key(item) {
            latest.insert(key, (index, item.clone()));
        }
    }
    let mut shown = HashSet::new();
    let mut result = Vec::with_capacity(items.len());
    for (index, mut item) in items.into_iter().enumerate() {
        if matches!(&*item, Item::Tool(t) if t.tool_name == "ask_user" && t.status == ToolStatus::Running) && !running {
            if let Item::Tool(tool) = item.to_mut() {
                tool.status = ToolStatus::Error;
                tool.detail = Some("Expired. Reply in the chat instead.".into());
            }
        } else if let Some(key) = ui_key(&item) {
            if let Some((last, newest)) = latest.get(&key)
                && *last != index
                && !shown.contains(&key)
                && let (Item::Tool(tool), Item::Tool(newest)) = (item.to_mut(), &**newest)
            {
                tool.input.clone_from(&newest.input);
                tool.output.clone_from(&newest.output);
                tool.status = newest.status;
            }
            if !shown.insert(key) {
                continue;
            }
        }
        result.push(item);
    }
    result
}

fn push_subagents(items: &mut Vec<Cow<Item>>, options: &Options) {
    let titles = options.subagents_working;
    if options.last_turn_running || titles.is_empty() {
        return;
    }
    let Some(created_at) = items.last().map(|i| i.created_at().to_owned()) else { return };
    items.push(Cow::Owned(Item::Activity(Activity {
        id: "subagents-working".into(),
        created_at,
        label: if titles.len() == 1 { "1 subagent working".into() } else { format!("{} subagents working", titles.len()) },
        detail: None,
        entries: titles.to_vec(),
        metadata: None,
        tone: Some(Tone::Working),
        activity_state: Some(ActivityState::Solving),
    })));
}

/// "Worked for" markers by the index they sit in front of: the turn's final reply, or its end without one.
fn turn_markers<'a>(items: &[Cow<Item>], running: bool) -> HashMap<usize, Row<'a>> {
    let mut markers = HashMap::new();
    let prompts: Vec<usize> = (0..items.len()).filter(|i| items[*i].is_user()).collect();
    for (n, &start) in prompts.iter().enumerate() {
        let end = prompts.get(n + 1).copied().unwrap_or(items.len());
        if end == items.len() && running {
            break;
        }
        let Some(start_ms) = items[start].created_ms() else { continue };
        let turn = &items[start + 1..end];
        let reply = turn.iter().rposition(|i| matches!(&**i, Item::Message(m) if m.role == Role::Assistant));
        // Extensions can post long after the run settled, so their rows do not count.
        let end_ms = turn.iter().filter(|i| !matches!(&***i, Item::Custom(_) | Item::Card(_))).filter_map(|i| i.created_ms()).max();
        let Some(duration_ms) = end_ms.map(|ms| ms - start_ms).filter(|ms| *ms >= MIN_WORKED_MS) else { continue };
        let id = format!("turn-marker:{}", items[start].id());
        markers.insert(reply.map_or(end, |r| start + 1 + r), Row::TurnMarker { id, duration_ms });
    }
    markers
}

/// Changed-file cards by the index they follow, in capture order.
fn card_positions<'a>(items: &[Cow<Item>], turns: &'a [TurnChanges]) -> HashMap<usize, Vec<&'a TurnChanges>> {
    let mut positions: HashMap<usize, Vec<&TurnChanges>> = HashMap::new();
    let owners: HashMap<&str, usize> = turns.iter().enumerate().flat_map(|(n, t)| t.entry_ids.iter().map(move |id| (id.as_str(), n))).collect();
    let owner = |m: &Message| owners.get(m.source_message_id.as_deref().unwrap_or(&m.id)).copied();
    let mut last = vec![None; turns.len()];
    for (index, item) in items.iter().enumerate() {
        if let Item::Message(message) = &**item
            && let Some(turn) = owner(message)
        {
            last[turn] = Some(index);
        }
    }
    for (n, turn) in turns.iter().enumerate() {
        let Some(from) = last[n] else { continue };
        let more = items[from + 1..]
            .iter()
            .take_while(|item| match &***item {
                Item::Custom(_) | Item::Card(_) => false,
                Item::Message(m) => m.role != Role::User && owner(m).is_none_or(|o| o == n),
                _ => true,
            })
            .count();
        positions.entry(from + more).or_default().push(turn);
    }
    positions
}

/// Two or more finished reads and searches in a row become one "Explored 3 files, 2 searches" row.
fn fold_explores(rows: Vec<Row>) -> Vec<Row> {
    fn flush<'a>(run: &mut Vec<Cow<'a, Item>>, searches: &mut usize, result: &mut Vec<Row<'a>>) {
        let tools = std::mem::take(run);
        let searches = std::mem::take(searches);
        if tools.len() < 2 {
            result.extend(tools.into_iter().map(Row::Item));
            return;
        }
        let files = tools.len() - searches;
        let mut parts = Vec::new();
        if files > 0 {
            parts.push(format!("{files} file{}", if files == 1 { "" } else { "s" }));
        }
        if searches > 0 {
            parts.push(format!("{searches} search{}", if searches == 1 { "" } else { "es" }));
        }
        let id = format!("tool-group:{}", tools[0].id());
        result.push(Row::ToolGroup { id, label: format!("Explored {}", parts.join(", ")), tools });
    }

    let mut result = Vec::with_capacity(rows.len());
    let (mut run, mut searches) = (Vec::new(), 0);
    for row in rows {
        let kind = match &row {
            Row::Item(item) => match &**item {
                Item::Tool(t) if t.status == ToolStatus::Success => explore_kind(&t.tool_name, t.input.as_ref()),
                _ => None,
            },
            _ => None,
        };
        match (kind, row) {
            (Some(kind), Row::Item(item)) => {
                searches += usize::from(kind == Explore::Search);
                run.push(item);
            }
            (_, row) => {
                flush(&mut run, &mut searches, &mut result);
                result.push(row);
            }
        }
    }
    flush(&mut run, &mut searches, &mut result);
    result
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Explore {
    Search,
    File,
}

/// The tool's name without an MCP server prefix (`mcp__github__`) or the `project_` alias.
pub fn base_tool_name(name: &str) -> &str {
    let name = name
        .strip_prefix("mcp__")
        .and_then(|rest| {
            let first = rest.chars().next()?.len_utf8();
            rest[first..].split_once("__").map(|(_, tool)| tool)
        })
        .unwrap_or(name);
    name.strip_prefix("project_").unwrap_or(name)
}

/// Calls that only look around. An image read shows its picture, so it is not folded.
pub fn explore_kind(tool_name: &str, input: Option<&Value>) -> Option<Explore> {
    match base_tool_name(tool_name).to_lowercase().as_str() {
        "grep" | "find" | "rg" | "glob" | "find_skills" | "web_search" => Some(Explore::Search),
        "read" | "read_file" | "view" | "ls" | "list" | "list_dir" | "read_skill" => {
            let path = input.and_then(|i| i.get("path")).and_then(Value::as_str);
            (!path.is_some_and(is_image)).then_some(Explore::File)
        }
        _ => None,
    }
}

fn is_image(path: &str) -> bool {
    path.rsplit_once('.').is_some_and(|(_, ext)| matches!(ext.to_ascii_lowercase().as_str(), "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "heic"))
}
