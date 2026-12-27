//! Which chats the sidebar lists, where and in what order. Port of `thread-groups.ts` and `thread-recency.ts`.

use std::borrow::Cow;
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Days, NaiveTime, TimeZone};
use pegasus_core::state::{
    DesktopAppState, OrchestrationChildThreadStatus as ChildStatus, SessionRecord, SessionStatus, ThreadGrouping, WorkspaceKind, WorkspaceRecord,
};

pub const HISTORY_PREVIEW_LIMIT: usize = 5;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Bucket {
    Today,
    Last7Days,
    Last30Days,
    Older,
}

impl Bucket {
    pub const ORDER: [Bucket; 4] = [Bucket::Today, Bucket::Last7Days, Bucket::Last30Days, Bucket::Older];

    pub fn label(self) -> &'static str {
        match self {
            Bucket::Today => "Today",
            Bucket::Last7Days => "Last 7 Days",
            Bucket::Last30Days => "Last 30 Days",
            Bucket::Older => "Older",
        }
    }

    pub fn expansion_key(self) -> &'static str {
        match self {
            Bucket::Today => "bucket:today",
            Bucket::Last7Days => "bucket:last-7-days",
            Bucket::Last30Days => "bucket:last-30-days",
            Bucket::Older => "bucket:older",
        }
    }
}

pub fn workspace_expansion_key(workspace_id: &str) -> String {
    format!("workspace:{workspace_id}")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Environment<'a> {
    Local,
    Worktree { label: &'a str, branch: Option<&'a str> },
}

/// Workspace id and session id.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ThreadKey<'a>(pub &'a str, pub &'a str);

impl std::fmt::Display for ThreadKey<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}:{}", self.0, self.1)
    }
}

#[derive(Debug, Clone)]
pub struct Thread<'a> {
    pub folder_id: &'a str,
    pub workspace_id: &'a str,
    pub session: &'a SessionRecord,
    pub environment: Environment<'a>,
    pub context_label: Cow<'a, str>,
    /// Set for a subagent chat, which is listed one level below the chat that started it.
    pub parent: Option<ThreadKey<'a>>,
    pub child_count: usize,
    pub children_running: bool,
}

impl<'a> Thread<'a> {
    pub fn key(&self) -> ThreadKey<'a> {
        ThreadKey(self.workspace_id, &self.session.id)
    }
}

#[derive(Debug, Clone)]
pub struct SidebarModel<'a> {
    pub workspace_groups: Vec<(&'a WorkspaceRecord, Vec<Thread<'a>>)>,
    pub pinned: Vec<Thread<'a>>,
    pub needs_you: Vec<Thread<'a>>,
    pub working: Vec<Thread<'a>>,
    pub recency: Vec<(Bucket, Vec<Thread<'a>>)>,
    pub archived: Vec<Thread<'a>>,
    pub snoozed: Vec<Thread<'a>>,
    pub recency_order: Vec<Thread<'a>>,
}

fn set(value: &Option<String>) -> bool {
    value.as_deref().is_some_and(|v| !v.is_empty())
}

fn parse_ms(iso: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(iso).ok().map(|t| t.timestamp_millis())
}

pub fn last_interacted_at(session: &SessionRecord) -> &str {
    session.last_interacted_at.as_deref().unwrap_or(&session.updated_at)
}

fn compare_titles(a: &str, b: &str) -> Ordering {
    // ponytail: only breaks timestamp ties; matches localeCompare for ASCII letters, digits and spaces. Use icu_collator if accents must match.
    let folded = a.chars().flat_map(char::to_lowercase).cmp(b.chars().flat_map(char::to_lowercase));
    folded.then_with(|| b.cmp(a))
}

pub fn compare_by_recency(a: &SessionRecord, b: &SessionRecord) -> Ordering {
    last_interacted_at(b).cmp(last_interacted_at(a)).then_with(|| compare_titles(&a.title, &b.title))
}

/// Local midnights that start Today, Last 7 Days and Last 30 Days.
struct DayStarts([i64; 3]);

impl DayStarts {
    fn new<Tz: TimeZone>(now: &DateTime<Tz>) -> Self {
        let midnight = |days: u64| {
            let day = (now.date_naive() - Days::new(days)).and_time(NaiveTime::MIN);
            // why: some zones skip midnight when the clocks change; JavaScript then uses the first instant after the gap.
            (0..=4)
                .find_map(|half_hours| now.timezone().from_local_datetime(&(day + chrono::TimeDelta::minutes(30 * half_hours))).earliest())
                .map_or(i64::MAX, |t| t.timestamp_millis())
        };
        DayStarts([midnight(0), midnight(7), midnight(30)])
    }

    fn bucket(&self, iso: &str) -> Bucket {
        match parse_ms(iso) {
            Some(t) if t >= self.0[0] => Bucket::Today,
            Some(t) if t >= self.0[1] => Bucket::Last7Days,
            Some(t) if t >= self.0[2] => Bucket::Last30Days,
            _ => Bucket::Older,
        }
    }
}

pub fn recency_bucket<Tz: TimeZone>(iso: &str, now: &DateTime<Tz>) -> Bucket {
    DayStarts::new(now).bucket(iso)
}

pub fn is_snoozed(session: &SessionRecord, now_ms: i64) -> bool {
    session.snoozed_until.as_deref().and_then(parse_ms).is_some_and(|until| until > now_ms)
}

/// A chat the owner has to look at: it failed, or it finished while they were away.
pub fn needs_owner(session: &SessionRecord) -> bool {
    match session.status {
        SessionStatus::Failed => true,
        SessionStatus::Running => false,
        SessionStatus::Idle => session.has_unseen_update,
    }
}

fn folders(state: &DesktopAppState) -> Vec<&WorkspaceRecord> {
    let ids: HashSet<&str> = state.workspaces.iter().map(|w| w.id.as_str()).collect();
    let mut roots: Vec<_> = state.workspaces.iter().filter(|w| w.kind == WorkspaceKind::Primary).collect();
    // A folder that is not in the saved order yet comes first: `None` sorts before `Some`.
    roots.sort_by_key(|w| state.workspace_order.iter().position(|id| *id == w.id));
    roots.extend(
        state.workspaces.iter().filter(|w| w.kind == WorkspaceKind::Worktree && !ids.contains(w.root_workspace_id.as_deref().unwrap_or(""))),
    );
    roots
}

fn collect<'a>(state: &'a DesktopAppState, folders: &[&'a WorkspaceRecord]) -> Vec<Thread<'a>> {
    let by_id: HashMap<&str, &WorkspaceRecord> = state.workspaces.iter().map(|w| (w.id.as_str(), w)).collect();
    let mut out = Vec::new();
    let mut add = |folder: &'a WorkspaceRecord, workspace: &'a WorkspaceRecord, environment: Environment<'a>, label: Cow<'a, str>| {
        out.extend(workspace.sessions.iter().map(|session| Thread {
            folder_id: &folder.id,
            workspace_id: &workspace.id,
            session,
            environment,
            context_label: label.clone(),
            parent: None,
            child_count: 0,
            children_running: false,
        }));
    };
    for &folder in folders {
        if folder.kind != WorkspaceKind::Primary {
            let environment = Environment::Worktree { label: &folder.name, branch: folder.branch_name.as_deref() };
            add(folder, folder, environment, Cow::Borrowed(&folder.name));
            continue;
        }
        add(folder, folder, Environment::Local, Cow::Borrowed(&folder.name));
        for worktree in state.worktrees_by_workspace.get(&folder.id).into_iter().flatten() {
            let Some(&linked) = worktree.linked_workspace_id.as_deref().and_then(|id| by_id.get(id)) else { continue };
            let environment = Environment::Worktree { label: &worktree.name, branch: worktree.branch_name.as_deref() };
            add(folder, linked, environment, Cow::Owned(format!("{} / {}", folder.name, worktree.name)));
        }
    }
    out
}

/// Subagent chats whose starting chat is listed.
struct Nested<'a> {
    child_keys: HashSet<ThreadKey<'a>>,
    active_parents: HashSet<ThreadKey<'a>>,
    children: HashMap<ThreadKey<'a>, Vec<Thread<'a>>>,
}

impl<'a> Nested<'a> {
    fn new(state: &'a DesktopAppState, threads: &[Thread<'a>]) -> Self {
        let by_key: HashMap<_, _> = threads.iter().map(|t| (t.key(), t)).collect();
        let mut nested = Nested { child_keys: HashSet::new(), active_parents: HashSet::new(), children: HashMap::new() };
        for link in &state.orchestration_children {
            let child_key = ThreadKey(&link.child_workspace_id, &link.child_session_id);
            let parent_key = ThreadKey(&link.parent_workspace_id, &link.parent_session_id);
            let Some(&child) = by_key.get(&child_key) else { continue };
            if !by_key.contains_key(&parent_key) || child_key == parent_key {
                continue;
            }
            nested.child_keys.insert(child_key);
            if set(&child.session.archived_at) {
                continue;
            }
            if matches!(link.status, ChildStatus::Running | ChildStatus::Queued | ChildStatus::Waiting)
                || child.session.status == SessionStatus::Running
            {
                nested.active_parents.insert(parent_key);
            }
            nested.children.entry(parent_key).or_default().push(Thread { parent: Some(parent_key), ..child.clone() });
        }
        for siblings in nested.children.values_mut() {
            siblings.sort_by(|a, b| compare_by_recency(a.session, b.session));
        }
        nested
    }

    fn with_children<'t>(&self, threads: impl IntoIterator<Item = &'t Thread<'a>>) -> Vec<Thread<'a>>
    where
        'a: 't,
    {
        let mut out = Vec::new();
        for thread in threads {
            let key = thread.key();
            let children = self.children.get(&key).map_or(&[][..], Vec::as_slice);
            let children_running = !children.is_empty() && self.active_parents.contains(&key);
            out.push(Thread { child_count: children.len(), children_running, ..thread.clone() });
            out.extend_from_slice(children);
        }
        out
    }
}

pub fn build<'a, Tz: TimeZone>(state: &'a DesktopAppState, now: &DateTime<Tz>) -> SidebarModel<'a> {
    let now_ms = now.timestamp_millis();
    let starts = DayStarts::new(now);
    let folders = folders(state);
    let all = collect(state, &folders);
    let nested = Nested::new(state, &all);

    let mut archived: Vec<_> = all.iter().filter(|t| set(&t.session.archived_at)).cloned().collect();
    archived.sort_by(|a, b| compare_by_recency(a.session, b.session));

    let (mut snoozed, mut live): (Vec<Thread>, Vec<Thread>) = all
        .into_iter()
        .filter(|t| !set(&t.session.archived_at) && !nested.child_keys.contains(&t.key()))
        .partition(|t| is_snoozed(t.session, now_ms));
    snoozed.sort_by_key(|t| t.session.snoozed_until.as_deref().and_then(parse_ms));
    live.sort_by(|a, b| compare_by_recency(a.session, b.session));

    let pin_order: HashMap<&str, usize> = state.pinned_session_order.iter().enumerate().map(|(i, key)| (key.as_str(), i)).collect();
    let (mut pinned, history): (Vec<&Thread>, Vec<&Thread>) = live.iter().partition(|t| set(&t.session.pinned_at));
    // The list is already newest first and the sort is stable, so equal pins keep that order.
    pinned.sort_by_cached_key(|t| {
        let place = pin_order.get(t.key().to_string().as_str()).copied().unwrap_or(usize::MAX);
        (place, std::cmp::Reverse(t.session.pinned_at.as_deref().unwrap_or("")))
    });

    let is_working = |t: &Thread| t.session.status == SessionStatus::Running || nested.active_parents.contains(&t.key());
    let pick = |keep: &dyn Fn(&Thread) -> bool| nested.with_children(history.iter().copied().filter(|t| keep(t)));
    SidebarModel {
        workspace_groups: folders.iter().map(|w| (*w, pick(&|t| t.folder_id == w.id))).collect(),
        pinned: nested.with_children(pinned),
        needs_you: pick(&|t| needs_owner(t.session)),
        working: pick(&is_working),
        recency: Bucket::ORDER
            .into_iter()
            .map(|b| (b, pick(&|t| !needs_owner(t.session) && !is_working(t) && starts.bucket(last_interacted_at(t.session)) == b)))
            .filter(|(_, threads)| !threads.is_empty())
            .collect(),
        archived,
        snoozed,
        recency_order: nested.with_children(&live),
    }
}

impl SidebarModel<'_> {
    /// Drops the subagent rows of chats folded shut in the sidebar.
    pub fn fold(&mut self, folded: &HashSet<String>) {
        if folded.is_empty() {
            return;
        }
        let lists = [&mut self.pinned, &mut self.needs_you, &mut self.working, &mut self.recency_order]
            .into_iter()
            .chain(self.workspace_groups.iter_mut().map(|g| &mut g.1))
            .chain(self.recency.iter_mut().map(|s| &mut s.1));
        for list in lists {
            list.retain(|t| t.parent.is_none_or(|p| !folded.contains(&p.to_string())));
        }
    }
}

/// The rows shown before "Show more", and whether there are more. Only top-level chats count.
pub fn history_preview<'t, 'a>(threads: &'t [Thread<'a>], expanded: bool) -> (&'t [Thread<'a>], bool) {
    let cut = threads.iter().enumerate().filter(|(_, t)| t.parent.is_none()).nth(HISTORY_PREVIEW_LIMIT).map(|(i, _)| i);
    match cut {
        Some(cut) if !expanded => (&threads[..cut], true),
        cut => (threads, cut.is_some()),
    }
}

#[derive(Default)]
pub struct ShortcutOptions<'o> {
    pub expanded: Option<&'o HashSet<String>>,
    pub archived_open: bool,
    pub working_folded: bool,
    pub collapsed_workspaces: &'o [String],
}

/// The rows Ctrl+1..9 count, in screen order.
pub fn shortcut_order<'t, 'a>(model: &'t SidebarModel<'a>, grouping: ThreadGrouping, options: &ShortcutOptions) -> Vec<&'t Thread<'a>> {
    let expanded = |key: &str| options.expanded.is_some_and(|set| set.contains(key));
    let mut out: Vec<&Thread> = Vec::new();
    if grouping == ThreadGrouping::Time {
        out.extend(&model.needs_you);
        if !options.working_folded {
            out.extend(&model.working);
        }
    }
    out.extend(&model.pinned);
    match grouping {
        ThreadGrouping::Workspace => {
            for (workspace, threads) in &model.workspace_groups {
                if !options.collapsed_workspaces.contains(&workspace.id) {
                    out.extend(history_preview(threads, expanded(&workspace_expansion_key(&workspace.id))).0);
                }
            }
        }
        ThreadGrouping::Time => {
            for (bucket, threads) in &model.recency {
                out.extend(history_preview(threads, expanded(bucket.expansion_key())).0);
            }
        }
    }
    if options.archived_open {
        out.extend(&model.archived);
    }
    out
}
