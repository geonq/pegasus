//! The chat transcript. Port of `timeline-item.tsx`; sizes come from `timeline.css`.

use rune::{Color, Cx, El, Icon, LineHeightMode, TextStyle, col, el, icon, row, text};
use rune_kit_core::{Kit, Markdown, MarkdownStyle};

use crate::palette::Palette;
use crate::icons;
use crate::timeline_model::{Activity, Item, Message, Presentation, Role, Row, Summary, Thinking, Tone, Tool, ToolStatus};
use crate::tool_text::{diff_stats, diff_text, file_name, human_tool_name, is_write_tool, thinking_title, worked_duration};

/// `--transcript-measure`.
pub const MEASURE: f32 = 768.0;
const BUBBLE: f32 = 620.0;
const LEADING: f32 = 1.65;
/// The Copy and Fork row under a reply keeps its place while hidden: 24 points and a 6 point margin.
const ACTIONS: f32 = 30.0;
const BODY: TextStyle = TextStyle::new(13.0, 400.0).lh(18.85);
const SMALL: TextStyle = TextStyle::new(12.0, 400.0).lh(16.5);
/// CSS `line-height: normal`.
const NORMAL: LineHeightMode = LineHeightMode::FontMetrics;

fn prose(size: f32, weight: f32) -> TextStyle {
    TextStyle::new(size, weight).lh(size * LEADING)
}

/// `.message__content`. Its blocks sit in a grid with a 12 point gap, so a heading's margin adds to the gap.
pub fn markdown_style(p: &Palette, kit: &Kit, dark: bool) -> MarkdownStyle {
    const BASE: f32 = 14.0;
    const GAP: f32 = 12.0;
    // The browser's own heading sizes and margins, in em.
    const HEADINGS: [(f32, f32); 6] = [(2.0, 0.67), (1.5, 0.83), (1.17, 1.0), (1.0, 1.33), (0.83, 1.67), (0.67, 2.33)];
    let style = MarkdownStyle::neutral(dark)
        .text(p.fg_strong)
        .heading_color(p.fg_strong)
        .muted(p.fg_strong)
        .body_font(prose(BASE, 400.0))
        .strong_weight(700.0)
        .paragraph_margin(0.0, GAP)
        .list(20.0, 4.0)
        .list_margin(0.0, GAP)
        .list_markers_outside(true)
        .link(p.link)
        .link_underline(Color::TRANSPARENT)
        .link_hover(p.link)
        .inline_code_font(0.92, 400.0)
        .inline_code_pad(BASE * 0.92 * 0.38)
        .inline_code_bg(p.code_inline_bg)
        .inline_code_text(p.code_ink)
        .shortcut_keycaps(false)
        .code_block(p.code_block_bg, p.code_border)
        .code_block_text(p.code_ink)
        .code_block_font(TextStyle { size: BASE * 0.92, line_height: BASE * 0.92 * LEADING, weight: 400.0, ..kit.ty.mono })
        .code_block_padding(17.0, 13.0)
        .code_block_radius(10.0)
        .code_margin(0.0, GAP)
        .syntax_highlight(false)
        .quote(Color::TRANSPARENT, 0.0, 0.0, p.muted_strong)
        .quote_margin(0.0, GAP)
        .table_font(prose(BASE * 0.95, 400.0))
        .table_header_weight(600.0)
        .table_header_fill(p.overlay_subtle)
        .table_outline(Some(p.line))
        .table_rules(p.line)
        .table_column_rules(Some(p.line))
        .table_radius(0.0)
        .table_tabular_figures(false)
        // Rune's rules are half a point; the padding makes up the rest of the 1px collapsed borders.
        .table_cell_padding(10.5, 6.25)
        .table_margin(0.0, GAP);
    (1..=6u8).zip(HEADINGS).fold(style, |style, (level, (size, margin))| {
        let size = BASE * size;
        style.heading_font(level, prose(size, 700.0)).heading_margin(level, GAP + size * margin, GAP + size * margin)
    })
}

pub struct Look<'a> {
    pub palette: &'a Palette,
    pub kit: Kit,
    pub markdown: MarkdownStyle,
}

impl<'a> Look<'a> {
    pub fn new(palette: &'a Palette, dark: bool) -> Self {
        let kit = Kit::neutral(dark);
        let markdown = markdown_style(palette, &kit, dark);
        Look { palette, kit, markdown }
    }

    fn markdown(&self, id: &str, source: &str) -> El {
        let (fill, line) = (self.palette.overlay_subtle, self.palette.line);
        Markdown::new(source)
            .key(format!("md:{id}"))
            .style(self.markdown.clone())
            .selectable(true)
            .wrap_code(true)
            .quote_frame(move |quote, _| col().w_full().px(12.0).py(8.0).radius(8.0).border(1.0, line).border_layout().fill(fill).child(quote))
            .build(&self.kit)
    }

    fn message(&self, m: &Message) -> El {
        let body = self.markdown(&m.id, &m.text);
        if m.role != Role::User {
            return col().w_full().min_w(0.0).pb(ACTIONS).child(body);
        }
        let bubble = col()
            .max_w(BUBBLE)
            .min_w(0.0)
            .px(16.0)
            .py(12.0)
            .radius(12.0)
            .border(1.0, Color::TRANSPARENT)
            .border_layout()
            .fill(self.palette.surface_muted)
            .child(body);
        row().w_full().min_w(0.0).justify_end().child(bubble)
    }

    fn quiet(&self, label: &str, title: Option<String>) -> El {
        let ink = self.palette.fg_soft;
        let title = title.map(|title| {
            let part = |s: &str| text(s).font(BODY).color(ink);
            row().min_w(0.0).gap(6.0).opacity(0.8).child(part("\u{b7}")).child(part(&title).truncate())
        });
        row()
            .max_w_frac(1.0)
            .items_center()
            .gap(4.0)
            .child(icon(&icons::CHEVRON_RIGHT, 16.0).color(ink))
            .child(text(label).font(BODY).color(ink))
            .children(title)
    }

    fn thinking(&self, t: &Thinking) -> El {
        let label = match t.duration_ms {
            _ if t.open => "Thinking\u{2026}".to_owned(),
            Some(ms) => format!("Thought for {}", worked_duration(ms)),
            None => "Thought".to_owned(),
        };
        self.quiet(&label, if t.open { None } else { thinking_title(&t.text) })
    }

    fn tool(&self, t: &Tool) -> El {
        let p = self.palette;
        let failed = t.status == ToolStatus::Error;
        let write = is_write_tool(&t.tool_name);
        let small = |s: String, ink: Color| text(s).font(SMALL).line_height_mode(NORMAL).color(ink);
        let stats = write.then(|| diff_text(t.output.as_ref())).flatten().map(diff_stats).map(|(added, removed)| {
            let count = |s: String, ink: Color| text(s).font(TextStyle { size: 12.0, weight: 400.0, ..self.kit.ty.mono }).line_height_mode(NORMAL).color(ink);
            // The gap is one mono space.
            row().pl(6.0).gap(7.03).child(count(format!("+{added}"), p.status_running)).child(count(format!("\u{2212}{removed}"), p.status_error))
        });
        let name = human_tool_name(&t.tool_name);
        let meta = row()
            .pl(6.0)
            .items_center()
            .gap(4.0)
            .children(failed.then(|| el().size(6.0, 6.0).radius(3.0).fill(p.status_error)))
            .child(small(if failed { format!("{name} \u{b7} failed") } else { name }, p.fg_soft));
        let detail = t.detail.as_deref().filter(|_| failed);
        let header = row()
            .grow(1.0)
            .min_w(0.0)
            .min_h(24.0)
            .items_center()
            .flex_wrap()
            .gap(4.0)
            .children((t.input.is_some() || t.output.is_some()).then(|| icon(&icons::CHEVRON_RIGHT, 16.0).color(p.fg_soft)))
            .child(text(t.label.as_str()).font(BODY).color(if failed { p.error_ink } else { p.muted_strong }).truncate())
            .children(detail.map(|d| text(d).font(TextStyle::new(12.0, 400.0).lh(17.4)).color(p.error_ink)))
            .children(stats)
            .child(meta);
        let view = (write && file_name(t.input.as_ref()).is_some()).then(|| el().size(22.0, 22.0).center().child(icon(&icons::DIFF, 16.0).color(p.fg_soft)));
        row()
            .w_full()
            .min_h(24.0)
            .items_center()
            .gap(6.0)
            .child(el().size(16.0, 16.0).center().child(icon(tool_glyph(&t.tool_name), 14.0).color(if failed { p.status_error } else { p.fg_soft })))
            .child(header)
            .children(view)
    }

    fn note(&self, parts: [Option<&str>; 3], ink: Color) -> El {
        let part = |(n, s): (usize, &str)| text(s).font(BODY).line_height_mode(NORMAL).color(if n == 0 { ink } else { self.palette.fg_soft });
        row().w_full().flex_wrap().items_baseline().gap(6.0).children(parts.into_iter().flatten().enumerate().map(part))
    }

    fn activity(&self, a: &Activity) -> El {
        let ink = if a.tone == Some(Tone::Error) { self.palette.error_ink } else { self.palette.fg_soft };
        self.note([Some(&a.label), a.detail.as_deref(), a.metadata.as_deref()], ink)
    }

    fn ruled(&self, gap: f32, words: impl IntoIterator<Item = El>) -> El {
        let rule = || el().grow(1.0).h(1.0).fill(self.palette.line);
        row().w_full().items_center().gap(gap).child(rule()).children(words).child(rule())
    }

    fn summary(&self, s: &Summary) -> El {
        if s.presentation == Presentation::Inline {
            return self.note([Some(&s.label), None, s.metadata.as_deref()], self.palette.fg_soft).pt(2.0);
        }
        let word = |s: &str| text(s).font(SMALL).line_height_mode(NORMAL).color(self.palette.fg_soft);
        self.ruled(8.0, [Some(s.label.as_str()), s.metadata.as_deref()].into_iter().flatten().map(word))
    }

    /// `None` for the kinds this view does not draw yet.
    pub fn row(&self, r: &Row) -> Option<El> {
        let el = match r {
            Row::Item(item) => match &**item {
                Item::Message(m) if matches!(m.role, Role::User | Role::Assistant) => self.message(m),
                Item::Thinking(t) => self.thinking(t),
                Item::Tool(t) if t.status != ToolStatus::Running => self.tool(t),
                Item::Activity(a) if a.tone != Some(Tone::Working) && a.entries.is_empty() => self.activity(a),
                Item::Summary(s) => self.summary(s),
                _ => return None,
            },
            Row::ToolGroup { label, .. } => self.quiet(label, None),
            Row::TurnMarker { duration_ms, .. } => {
                let label = format!("Worked for {}", worked_duration(*duration_ms));
                self.ruled(12.0, [text(label).font(SMALL).color(self.palette.fg_soft)]).py(4.0)
            }
            _ => return None,
        };
        Some(el.key(r.id().to_owned()))
    }

    /// Row heights round up to whole points, as `measureRow` does in `use-timeline-viewport.ts`.
    pub fn view<S>(&self, cx: &Cx<S>, rows: &[Row]) -> El {
        let rows = rows.iter().filter_map(|r| {
            let slot = format!("slot:{}", r.id());
            let content = self.row(r)?;
            let height = cx.layout_size(r.id()).map(|[_, h]| (h - 0.01).ceil().max(1.0));
            let el = col().key(slot).w_full().min_w(0.0).child(content);
            Some(match height {
                Some(h) => el.h(h),
                None => el,
            })
        });
        col().key("timeline").w_full().max_w(MEASURE).gap(16.0).children(rows)
    }
}

fn tool_glyph(name: &str) -> &'static Icon {
    let lower = name.to_ascii_lowercase();
    let has = |words: &[&str]| words.iter().any(|word| lower.contains(word));
    if is_write_tool(name) {
        &icons::DIFF
    } else if has(&["bash", "shell", "exec", "terminal", "command", "run"]) {
        &icons::TERMINAL
    } else if has(&["read", "view", "cat", "open", "file", "glob", "grep", "search", "ls"]) {
        &icons::FILE
    } else {
        &icons::EXTENSION
    }
}
