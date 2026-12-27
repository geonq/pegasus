//! The left sidebar. Port of `sidebar.tsx`; sizes come from `sidebar.css`, `floating-panels.css` and `polish.css`.

use std::collections::HashSet;
use std::f32::consts::FRAC_PI_2;

use chrono::{DateTime, Local, Utc};
use pegasus_core::state::{AppView, DesktopAppState, SessionStatus, ThreadGrouping, WorkspaceRecord};
use rune::{Color, Current, Cursor, Cx, El, Icon, LineHeightMode, LoopSpec, Pixels, ScrollSpec, TextStyle, Tx, col, el, icon, row, text};

use crate::icons;
use crate::palette::Palette;
use crate::sidebar_model::{self, Environment, SidebarModel, Thread, history_preview, last_interacted_at, workspace_expansion_key};

pub const WIDTH: f32 = 236.0;
/// Longer lists only lay out the rows in view, as in `virtual-session-list.tsx`.
const VIRTUAL_THRESHOLD: usize = 40;

/// CSS `line-height: normal`: the font's own height, rounded per display scale. It replaces the style's `lh`.
const NORMAL: LineHeightMode = LineHeightMode::FontMetrics;

const BODY: TextStyle = TextStyle::new(13.0, 400.0).lh(16.0);
const BODY_MEDIUM: TextStyle = TextStyle::new(13.0, 500.0).lh(16.0);
const SMALL_MEDIUM: TextStyle = TextStyle::new(12.0, 500.0).lh(15.0);
const TINY: TextStyle = TextStyle::new(11.0, 400.0).lh(14.0);
const TINY_MEDIUM: TextStyle = TextStyle::new(11.0, 500.0).lh(14.0);
const TINY_SEMIBOLD: TextStyle = TextStyle::new(11.0, 600.0).lh(14.0);
const TINY_COUNT: TextStyle = TextStyle::new(11.0, 600.0).lh(14.0).features("'tnum' 1");

/// What the owner asked for; whoever owns the state carries it out.
#[derive(Debug, Clone, PartialEq)]
pub enum Action {
    SelectChat { workspace_id: String, session_id: String },
    SetPinned { workspace_id: String, session_id: String, pinned: bool },
    SetArchived { workspace_id: String, session_id: String, archived: bool },
    OpenChatMenu { session_id: String, x: f32, y: f32 },
    OpenWorkspaceMenu { workspace_id: String },
    NewChat { workspace_id: Option<String> },
    NewWindow,
    Open(AppView),
    SetGrouping(ThreadGrouping),
    SetCollapsedWorkspaces(Vec<String>),
    AddFolder { create: bool },
    BrowseFiles,
    ToggleSidebar,
}

pub struct Sidebar {
    pub state: DesktopAppState,
    logo: Pixels,
    /// A sign-in needs the owner: a red dot on Usage.
    pub sign_in_alert: bool,
    pub folded: HashSet<String>,
    pub expanded: HashSet<String>,
    pub working_folded: bool,
    pub snoozed_folded: bool,
    pub archived_open: bool,
    pub actions: Vec<Action>,
}

impl Sidebar {
    pub fn new(state: DesktopAppState) -> Self {
        Sidebar {
            state,
            logo: logo(),
            sign_in_alert: false,
            folded: HashSet::new(),
            expanded: HashSet::new(),
            working_folded: false,
            snoozed_folded: true,
            archived_open: false,
            actions: Vec::new(),
        }
    }

    /// Queues the action and shows its result at once where the sidebar itself shows it.
    fn send(&mut self, action: Action) {
        match &action {
            Action::SelectChat { workspace_id, session_id } => {
                self.state.selected_workspace_id.clone_from(workspace_id);
                self.state.selected_session_id.clone_from(session_id);
                self.state.active_view = AppView::Threads;
            }
            Action::Open(view) => self.state.active_view = *view,
            Action::SetGrouping(grouping) => self.state.thread_grouping = *grouping,
            Action::SetCollapsedWorkspaces(ids) => self.state.collapsed_workspace_ids.clone_from(ids),
            _ => {}
        }
        self.actions.push(action);
    }

    fn toggle_collapsed(&mut self, workspace_id: &str) {
        let mut ids = self.state.collapsed_workspace_ids.clone();
        match ids.iter().position(|id| id == workspace_id) {
            Some(i) => drop(ids.remove(i)),
            None => ids.push(workspace_id.to_owned()),
        }
        self.send(Action::SetCollapsedWorkspaces(ids));
    }
}

fn toggle(set: &mut HashSet<String>, key: &str) {
    if !set.remove(key) {
        set.insert(key.to_owned());
    }
}

/// `formatRelativeTime` of `string-utils.ts`.
pub fn relative_time(iso: &str, now: DateTime<Utc>) -> String {
    let Ok(then) = DateTime::parse_from_rfc3339(iso) else { return iso.to_owned() };
    let minutes = (now.timestamp_millis() - then.timestamp_millis()).div_euclid(60_000).max(0);
    let (hours, days) = (minutes / 60, minutes / 1440);
    match () {
        () if minutes < 1 => "now".to_owned(),
        () if minutes < 60 => format!("{minutes}m"),
        () if hours < 24 => format!("{hours}h"),
        () if days < 7 => format!("{days}d"),
        () if days < 30 => format!("{}w", days / 7),
        () if days < 360 => format!("{}mo", days / 30),
        () => format!("{}y", days / 365),
    }
}

/// `public/pegasus.png` scaled to 128 px, enough for 32 points at 4x.
fn logo() -> Pixels {
    let (w, h, rgba) = rune::image::png_rgba_bytes(include_bytes!("../assets/pegasus-128.png")).expect("the logo is a PNG");
    Pixels::from_rgba(w, h, rgba)
}

/// Shows or hides the sidebar. It belongs to the window, 12 points from the left and 9 from the top, and stays when the sidebar is hidden.
pub fn toggle_button(p: &Palette) -> El {
    icon_button(&icons::SIDEBAR_TOGGLE, "Toggle sidebar", 30.0, 16.0, p.fg_soft, p)
        .key("sidebar-toggle")
        .radius(10.0)
        .fill(p.surface_overlay_muted)
        .help("Toggle sidebar")
        .on_press(|s: &mut Sidebar| s.send(Action::ToggleSidebar))
}

/// The sidebar card, without the gap around it.
pub fn view(s: &Sidebar, p: &Palette, _: &mut Cx<Sidebar>) -> El {
    col()
        .key("sidebar")
        .w(WIDTH)
        .h_full()
        .fill(p.sidebar)
        .radius(14.0)
        .border(1.0, p.line)
        .border_layout()
        .shadow(1.0, 2.0, Color::BLACK.alpha(0.18))
        .shadow(12.0, 32.0, Color::BLACK.alpha(0.28))
        .child(top(s, p))
        .child(section(s, p))
}

fn top(s: &Sidebar, p: &Palette) -> El {
    let mark = el().size(32.0, 32.0).radius(6.0).pixels(&s.logo);
    let brand = row().h(32.0).ml(4.0).mb(10.0).items_center().gap(8.0).child(mark).child(
        text("Pegasus").font(TextStyle::new(13.0, 700.0).lh(16.0).tracking(-0.325)).line_height_mode(NORMAL).color(p.fg_strong),
    );

    let can_start = s.state.workspaces.iter().any(|w| w.id == s.state.selected_workspace_id);
    let new_chat = row()
        .key("new-chat")
        .role("button")
        .label("New chat")
        .grow(1.0)
        .h(32.0)
        .px(10.0)
        .items_center()
        .gap(8.0)
        .radius(8.0)
        .fill(p.surface)
        .border(1.0, p.line)
        .border_layout()
        .child(icon(&icons::PLUS, 16.0).color(p.fg_strong))
        .child(text("New chat").font(BODY_MEDIUM).line_height_mode(NORMAL).color(p.fg_strong));
    let new_chat = if can_start {
        new_chat
            .focusable(true)
            .cursor(Cursor::Pointer)
            .hover_fill(p.overlay_hover)
            .hover_border(p.border_heavy)
            .on_press(|s: &mut Sidebar| s.send(Action::NewChat { workspace_id: None }))
    } else {
        new_chat.disabled(true).opacity(0.45)
    };
    let new_window = icon_button(&icons::NEW_WINDOW, "New window", 28.0, 16.0, p.muted_strong, p)
        .key("new-window")
        .help("New window")
        .on_press(|s: &mut Sidebar| s.send(Action::NewWindow));

    let view = s.state.active_view;
    let nav = [
        ("Chats", &icons::FOLDER, AppView::Threads, view == AppView::Threads),
        ("Scheduled", &icons::CLOCK, AppView::Scheduled, view == AppView::Scheduled),
        ("Usage", &icons::USAGE, AppView::Usage, view == AppView::Usage),
        ("Skills", &icons::SKILL, AppView::Skills, false),
        ("Extensions", &icons::EXTENSION, AppView::Extensions, false),
        ("Settings", &icons::SETTINGS, AppView::Settings, false),
    ]
    .into_iter()
    .map(|(label, glyph, target, active)| {
        let alert = (target == AppView::Usage && s.sign_in_alert)
            .then(|| [el().grow(1.0), el().label("A sign-in needs attention").size(6.0, 6.0).radius(3.0).fill(p.status_error)]);
        nav_item(label, glyph, active, p).children(alert.into_iter().flatten()).on_press(move |s: &mut Sidebar| s.send(Action::Open(target)))
    });

    col()
        .window_drag()
        .pt(44.0)
        .px(12.0)
        .pb(12.0)
        .child(brand)
        .child(row().gap(4.0).items_center().child(new_chat).child(new_window))
        .child(col().mt(8.0).gap(2.0).children(nav))
}

fn nav_item(label: &'static str, glyph: &'static Icon, active: bool, p: &Palette) -> El {
    let ink = if active { p.fg_strong } else { p.muted_strong };
    let item = if active { row().current(Current::Page) } else { row() };
    item.key(label)
        .role("button")
        .label(label)
        .focusable(true)
        .cursor(Cursor::Pointer)
        .hover_group()
        .min_h(30.0)
        .px(8.0)
        .py(6.0)
        .items_center()
        .gap(8.0)
        .radius(8.0)
        .border(1.0, Color::TRANSPARENT)
        .border_layout()
        .fill(if active { p.overlay_hover } else { Color::TRANSPARENT })
        .hover_fill(if active { p.overlay_hover } else { p.overlay_subtle })
        .child(icon(glyph, 15.0).color(ink).group_color(p.fg_strong))
        .child(text(label).font(BODY_MEDIUM).line_height_mode(NORMAL).color(ink).group_color(p.fg_strong))
}

fn icon_button(glyph: &'static Icon, label: impl Into<String>, side: f32, glyph_size: f32, ink: Color, p: &Palette) -> El {
    el().role("button")
        .label(label)
        .focusable(true)
        .cursor(Cursor::Pointer)
        .size(side, side)
        .center()
        .radius(8.0)
        .border(1.0, Color::TRANSPARENT)
        .border_layout()
        .hover_fill(p.overlay_hover)
        .hover_border(p.border_heavy)
        .child(icon(glyph, glyph_size).color(ink))
}

fn section(s: &Sidebar, p: &Palette) -> El {
    let grouping = s.state.thread_grouping;
    let tabs = [("Chats", ThreadGrouping::Time), ("Folders", ThreadGrouping::Workspace)].into_iter().map(|(label, value)| {
        let on = grouping == value;
        el().key(label)
            .role("button")
            .label(label)
            .focusable(true)
            .cursor(Cursor::Pointer)
            .px(8.0)
            .py(4.0)
            .radius(6.0)
            .fill(if on { p.overlay_hover } else { Color::TRANSPARENT })
            .child(text(label).font(SMALL_MEDIUM).color(if on { p.fg_strong } else { p.fg_muted }))
            .on_press(move |s: &mut Sidebar| s.send(Action::SetGrouping(value)))
    });
    let head = row()
        .flex_wrap()
        .gaps(8.0, 0.0)
        .mb(8.0)
        .items_center()
        .justify_between()
        .child(text("Chats and folders").font(SMALL_MEDIUM).color(p.fg_muted))
        .child(row().key("tabs").gap(2.0).padding(2.0).radius(8.0).border(1.0, p.line).border_layout().children(tabs));

    let folder_actions = (grouping == ThreadGrouping::Workspace).then(|| {
        col()
            .key("folder-actions")
            .gap(2.0)
            .mb(12.0)
            .child(nav_item("Open folder", &icons::FOLDER, false, p).on_press(|s: &mut Sidebar| s.send(Action::AddFolder { create: false })))
            .child(nav_item("New folder", &icons::PLUS, false, p).on_press(|s: &mut Sidebar| s.send(Action::AddFolder { create: true })))
            .child(nav_item("Browse files", &icons::FOLDER, false, p).on_press(|s: &mut Sidebar| s.send(Action::BrowseFiles)))
    });

    // The right side leaves 4 px beside the resize handle and the 10 px scrollbar lane.
    col()
        .key("section")
        .grow(1.0)
        .min_h(0.0)
        .mr(4.0)
        .pt(12.0)
        .pl(12.0)
        .pr(10.0)
        .pb(12.0)
        .scroll(ScrollSpec::default())
        .clip_fade_linear(0.0, 12.0, 0.0, 0.0)
        .child(head)
        .children(folder_actions)
        .child(list(s, p))
}

struct Rows<'a> {
    s: &'a Sidebar,
    p: &'a Palette,
    now: DateTime<Utc>,
}

fn list(s: &Sidebar, p: &Palette) -> El {
    let now = Local::now();
    let mut model = sidebar_model::build(&s.state, &now);
    model.fold(&s.folded);
    let rows = Rows { s, p, now: now.to_utc() };
    let by_time = s.state.thread_grouping == ThreadGrouping::Time;
    let mut groups: Vec<El> = Vec::new();
    if by_time {
        groups.extend(rows.attention("Needs you", &model.needs_you, None));
        groups.extend(rows.attention("Working", &model.working, Some((s.working_folded, |s| s.working_folded = !s.working_folded))));
    } else {
        groups.extend(model.workspace_groups.iter().map(|(workspace, threads)| rows.folder(workspace, threads)));
    }
    groups.extend(rows.pinned(&model));
    if by_time {
        groups.extend(model.recency.iter().map(|(bucket, threads)| {
            let head = row().h(24.0).px(4.0).items_center().child(text(bucket.label()).font(TINY_MEDIUM).line_height_mode(NORMAL).color(p.fg_muted));
            col().key(bucket.label()).gap(2.0).pt(8.0).child(head).children(rows.history(threads, bucket.expansion_key(), bucket.label(), true))
        }));
    }
    groups.extend(rows.attention("Snoozed", &model.snoozed, Some((s.snoozed_folded, |s| s.snoozed_folded = !s.snoozed_folded))));
    groups.extend(rows.archived(&model));
    // A key per tab, so a switch fades the new list in instead of moving rows.
    col().key(if by_time { "time" } else { "workspace" }).gap(8.0).children(groups)
}

type Fold = Option<(bool, fn(&mut Sidebar))>;

impl Rows<'_> {
    fn threads(&self, threads: &[Thread], context: bool, archived: bool) -> El {
        let list = col().key("rows").gap(2.0).children(threads.iter().map(|t| self.thread(t, context, archived)));
        if threads.len() > VIRTUAL_THRESHOLD { list.virtualize(40.0) } else { list }
    }

    fn history(&self, threads: &[Thread], key: &str, label: &str, context: bool) -> Vec<El> {
        let expanded = self.s.expanded.contains(key);
        let (visible, overflow) = history_preview(threads, expanded);
        let mut out = vec![self.threads(visible, context, false)];
        if overflow {
            let words = if expanded { "Show less" } else { "Show more" };
            let key = key.to_owned();
            out.push(
                row()
                    .key("history-toggle")
                    .role("button")
                    .label(format!("{words} {label}"))
                    .focusable(true)
                    .cursor(Cursor::Pointer)
                    .hover_group()
                    .min_h(28.0)
                    .pl(32.0)
                    .pr(8.0)
                    .py(4.0)
                    .items_center()
                    .radius(8.0)
                    .hover_fill(self.p.overlay_hover)
                    .child(text(words).font(BODY_MEDIUM).line_height_mode(NORMAL).color(self.p.fg_soft).group_color(self.p.muted_strong))
                    .on_press(move |s: &mut Sidebar| toggle(&mut s.expanded, &key)),
            );
        }
        out
    }

    fn head(&self, label: &'static str, count: usize, ink: Color, fold: Fold) -> El {
        let p = self.p;
        let lead = match fold {
            // The 16 point icon hangs over the box's right and bottom edges, and the box turns, as in the CSS.
            Some((folded, _)) => el()
                .size(14.0, 14.0)
                .rotate(if folded { -FRAC_PI_2 } else { 0.0 })
                .child(icon(&icons::CHEVRON_DOWN, 16.0).color(ink).absolute(0.0, 0.0)),
            None => el().size(14.0, 14.0).center().child(el().size(6.0, 6.0).radius(3.0).fill(p.accent)),
        };
        let head = row()
            .key("head")
            .h(24.0)
            .px(4.0)
            .items_center()
            .gap(8.0)
            .radius(8.0)
            .child(lead)
            .child(text(label).font(TINY_SEMIBOLD).line_height_mode(NORMAL).color(ink))
            .child(text(count.to_string()).font(if label == "Archived" { TINY_SEMIBOLD } else { TINY_COUNT }).line_height_mode(NORMAL).color(p.fg_muted));
        match fold {
            Some((_, flip)) => {
                head.role("button").label(label).focusable(true).cursor(Cursor::Pointer).hover_fill(p.overlay_hover).on_press(flip)
            }
            None => head,
        }
    }

    fn attention(&self, label: &'static str, threads: &[Thread], fold: Fold) -> Option<El> {
        if threads.is_empty() {
            return None;
        }
        let count = threads.iter().filter(|t| t.parent.is_none()).count();
        let ink = if fold.is_none() { self.p.fg_strong } else { self.p.muted_strong };
        let open = !fold.is_some_and(|(folded, _)| folded);
        Some(
            col()
                .key(label)
                .gap(2.0)
                .pt(6.0)
                .pb(4.0)
                .border_sides([0.0, 0.0, 1.0, 0.0], self.p.line)
                .border_layout()
                .child(self.head(label, count, ink, fold))
                .children(open.then(|| self.threads(threads, true, false))),
        )
    }

    fn pinned(&self, model: &SidebarModel) -> Option<El> {
        let p = self.p;
        (!model.pinned.is_empty()).then(|| {
            let head = row()
                .h(24.0)
                .px(4.0)
                .items_center()
                .gap(8.0)
                .child(icon(&icons::PIN_FILLED, 14.0).color(p.fg_muted))
                .child(text("Pinned").font(TINY_MEDIUM).line_height_mode(NORMAL).color(p.fg_muted));
            col()
                .key("pinned")
                .gap(4.0)
                .pb(4.0)
                .border_sides([0.0, 0.0, 1.0, 0.0], p.line)
                .border_layout()
                .child(head)
                .child(self.threads(&model.pinned, true, false))
        })
    }

    fn archived(&self, model: &SidebarModel) -> Option<El> {
        let open = self.s.archived_open;
        (!model.archived.is_empty()).then(|| {
            let fold: Fold = Some((!open, |s| s.archived_open = !s.archived_open));
            col()
                .key("archived")
                .gap(2.0)
                .pt(8.0)
                .child(self.head("Archived", model.archived.len(), self.p.fg_muted, fold))
                .children(open.then(|| self.threads(&model.archived, true, true)))
        })
    }

    fn folder(&self, workspace: &WorkspaceRecord, threads: &[Thread]) -> El {
        let p = self.p;
        let id = &workspace.id;
        let collapsed = self.s.state.collapsed_workspace_ids.contains(id);
        let glyphs = if collapsed {
            vec![
                icon(&icons::FOLDER, 18.0).color(p.muted_icon).absolute(0.0, 0.0).group_opacity(1.0, 0.0),
                icon(&icons::CHEVRON_RIGHT, 18.0).color(p.muted_icon).absolute(0.0, 0.0).group_opacity(0.0, 1.0),
            ]
        } else {
            vec![icon(&icons::CHEVRON_DOWN, 18.0).color(p.muted_icon)]
        };
        let (fold_id, new_id, menu_id) = (id.clone(), id.clone(), id.clone());
        let name = row()
            .key("name")
            .role("button")
            .label(workspace.name.as_str())
            .expanded(!collapsed)
            .focusable(true)
            .cursor(Cursor::Pointer)
            .hover_group()
            .grow(1.0)
            .min_w(0.0)
            .h(28.0)
            .items_center()
            .pl(24.0)
            .child(el().absolute(0.0, 5.0).size(18.0, 18.0).children(glyphs))
            .child(text(workspace.name.as_str()).font(BODY_MEDIUM).line_height_mode(NORMAL).color(p.muted_strong).truncate())
            .on_press(move |s: &mut Sidebar| s.toggle_collapsed(&fold_id));
        let new_chat = icon_button(&icons::PLUS, format!("New chat in {}", workspace.name), 28.0, 14.0, p.fg_soft, p)
            .key("new")
            .help("New chat")
            .on_press(move |s: &mut Sidebar| {
                if collapsed {
                    s.toggle_collapsed(&new_id);
                }
                s.send(Action::NewChat { workspace_id: Some(new_id.clone()) });
            });
        let menu = icon_button(&icons::MORE, format!("Workspace actions for {}", workspace.name), 28.0, 14.0, p.fg_soft, p)
            .key("menu")
            .on_press(move |s: &mut Sidebar| s.send(Action::OpenWorkspaceMenu { workspace_id: menu_id.clone() }));
        let head = row()
            .key("folder")
            .gap(10.0)
            .pt(2.0)
            .pr(4.0)
            .pb(1.0)
            .pl(8.0)
            .items_center()
            .radius(8.0)
            .border(1.0, Color::TRANSPARENT)
            .border_layout()
            .hover_fill(p.overlay_hover)
            .hover_border(p.border_heavy)
            .child(name)
            .child(row().gap(2.0).child(new_chat).child(menu));

        let group = col().key(id.as_str()).gap(2.0).child(head);
        if collapsed {
            group
        } else if threads.is_empty() {
            group.child(el().px(8.0).py(2.0).pl(24.0).child(text("No chats yet").font(TINY).color(p.fg_soft)))
        } else {
            group.children(self.history(threads, &workspace_expansion_key(id), &workspace.name, false))
        }
    }

    fn thread(&self, t: &Thread, context: bool, archived: bool) -> El {
        let (s, p) = (self.s, self.p);
        let session = t.session;
        let key = t.key().to_string();
        let ids = (t.workspace_id.to_owned(), session.id.clone());
        let active = t.workspace_id == s.state.selected_workspace_id && session.id == s.state.selected_session_id;
        let pinned = session.pinned_at.as_deref().is_some_and(|v| !v.is_empty());
        let parent = t.child_count > 0;
        let folded = parent && s.folded.contains(&key);

        let status_dot = |c: Color| el().size(8.0, 8.0).radius(4.0).fill(c);
        let leading = if session.status == SessionStatus::Running || t.children_running {
            let half = |glyph, ink| icon(glyph, 11.0).color(ink).absolute(0.0, 0.0);
            el().key("ring")
                .size(11.0, 11.0)
                .looping(LoopSpec::rotation(0.9))
                .child(half(&icons::RING_REST, p.border_heavy))
                .child(half(&icons::RING_LIT, p.status_running))
        } else if session.status == SessionStatus::Failed {
            status_dot(p.status_error)
        } else if session.has_unseen_update {
            status_dot(p.accent)
        } else {
            let glyph = if t.parent.is_some() { &icons::FORK } else { &icons::CHAT };
            icon(glyph, 15.0).color(if active { p.muted_strong } else { p.muted_icon })
        };
        let leading = el().absolute(0.0, 7.0).size(16.0, 16.0).center().child(leading);
        let leading = if parent { leading.group_opacity(1.0, 0.0) } else { leading };

        let badge = folded.then(|| {
            el().h(16.0)
                .min_w(16.0)
                .px(4.0)
                .center()
                .radius(8.0)
                .fill(p.overlay_hover)
                .child(text(t.child_count.to_string()).font(TINY_COUNT).line_height_mode(NORMAL).color(p.fg_soft))
        });
        let body = col()
            .grow(1.0)
            .min_w(0.0)
            .h(30.0)
            .child(
                row().h(16.0).items_center().gap(8.0).child(text(session.title.as_str()).font(BODY).color(p.fg_strong).truncate()).children(badge),
            )
            .children(context.then(|| text(t.context_label.as_ref()).font(TINY).color(p.fg_soft).truncate()));

        let place = if context { format!(" in {}", t.context_label) } else { String::new() };
        let action = |glyph, label: String, ink| icon_button(glyph, label, 24.0, 16.0, ink, p);
        let pin = (!archived).then(|| {
            let ids = ids.clone();
            let glyph = if pinned { &icons::PIN_FILLED } else { &icons::PIN };
            let label = format!("{} {}{place}", if pinned { "Unpin" } else { "Pin" }, session.title);
            action(glyph, label, if pinned { p.fg_strong } else { p.muted_strong })
                .key("pin")
                .group_opacity(if pinned { 1.0 } else { 0.0 }, 1.0)
                .on_press(move |s: &mut Sidebar| {
                    let (workspace_id, session_id) = ids.clone();
                    s.send(Action::SetPinned { workspace_id, session_id, pinned: !pinned });
                })
        });
        let archive = {
            let ids = ids.clone();
            let (glyph, verb) = if archived { (&icons::RESTORE, "Unarchive") } else { (&icons::ARCHIVE, "Archive") };
            action(glyph, format!("{verb} chat {}{place}", session.title), p.muted_strong)
                .key("archive")
                .help(format!("{verb} chat"))
                .group_opacity(0.0, 1.0)
                .on_press(move |s: &mut Sidebar| {
                    let (workspace_id, session_id) = ids.clone();
                    s.send(Action::SetArchived { workspace_id, session_id, archived: !archived });
                })
        };
        let worktree = matches!(t.environment, Environment::Worktree { .. });
        let time = text(relative_time(last_interacted_at(session), self.now))
            .font(TINY_MEDIUM).line_height_mode(NORMAL)
            .color(p.fg_soft)
            .group_opacity(if pinned { 0.0 } else { 1.0 }, 0.0);
        let trailing = row()
            .h(24.0)
            .min_w(52.0)
            .pl(if worktree { 16.0 } else { 0.0 })
            .items_center()
            .justify_end()
            .children(worktree.then(|| {
                icon(&icons::WORKTREE, 14.0).color(if active { p.muted_strong } else { p.fg_soft }).pin(Some(0.0), Some(5.0), None, None)
            }))
            .child(time)
            .child(row().pin(None, Some(0.0), Some(0.0), None).gap(2.0).children(pin).child(archive));

        let chevron = parent.then(|| {
            let noun = if t.child_count == 1 { "chat" } else { "chats" };
            let label = format!("{} {} subagent {noun}", if folded { "Show" } else { "Hide" }, t.child_count);
            el().key("fold")
                .role("button")
                .label(format!("{label} of {}", session.title))
                .expanded(!folded)
                .help(label)
                .focusable(true)
                .cursor(Cursor::Pointer)
                .absolute(8.0, 11.0)
                .size(16.0, 16.0)
                .center()
                .radius(6.0)
                .hover_fill(p.overlay_hover)
                .group_opacity(0.0, 1.0)
                .child(icon(&icons::CHEVRON_DOWN, 14.0).color(p.muted_strong).rotate(if folded { -FRAC_PI_2 } else { 0.0 }))
                .on_press({
                    let key = key.clone();
                    move |s: &mut Sidebar| toggle(&mut s.folded, &key)
                })
        });
        let guide = t.parent.is_some().then(|| el().w(1.0).fill(p.line).pin(Some(0.0), Some(-1.0), None, Some(-1.0)));

        let menu_id = session.id.clone();
        let item = if active { row().current(Current::Page) } else { row() };
        item.key(key.as_str())
            .role("button")
            .label(session.title.as_str())
            .focusable(true)
            .cursor(Cursor::Pointer)
            .hover_group()
            .min_h(if t.parent.is_some() { 32.0 } else { 40.0 })
            .ml(if t.parent.is_some() { 16.0 } else { 0.0 })
            .px(8.0)
            .py(4.0)
            .gap(2.0)
            .items_center()
            .radius(8.0)
            .fill(if active { p.surface } else { Color::TRANSPARENT })
            .border(1.0, if active { p.line } else { Color::TRANSPARENT })
            .border_layout()
            .hover_fill(p.overlay_hover)
            .hover_border(p.border_heavy)
            .child(row().grow(1.0).min_w(0.0).pl(24.0).child(leading).child(body))
            .child(trailing)
            .children(chevron)
            .children(guide)
            .on_press(move |s: &mut Sidebar| {
                let (workspace_id, session_id) = ids.clone();
                s.send(Action::SelectChat { workspace_id, session_id });
            })
            .on_secondary_press(move |s: &mut Sidebar, at, _: &mut Tx| {
                s.send(Action::OpenChatMenu { session_id: menu_id.clone(), x: at.x, y: at.y });
            })
    }
}
