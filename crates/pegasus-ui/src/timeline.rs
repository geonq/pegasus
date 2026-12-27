//! The chat transcript. Port of `timeline-item.tsx`; sizes come from `timeline.css`.

use rune::{Color, Cx, El, TextStyle, col, row, text};
use rune_kit_core::{Kit, Markdown, MarkdownStyle};

use crate::palette::Palette;
use crate::timeline_model::{Item, Message, Role, Row};

/// `--transcript-measure`.
pub const MEASURE: f32 = 768.0;
const BUBBLE: f32 = 620.0;
const LEADING: f32 = 1.65;
/// The Copy and Fork row under a reply keeps its place while hidden: 24 points and a 6 point margin.
const ACTIONS: f32 = 30.0;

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

    /// `None` for the kinds this view does not draw yet.
    pub fn row(&self, r: &Row) -> Option<El> {
        let el = match r {
            Row::Item(item) => match &**item {
                Item::Message(m) if matches!(m.role, Role::User | Role::Assistant) => self.message(m),
                _ => return None,
            },
            Row::ToolGroup { label, .. } => {
                text(label.as_str()).font(TextStyle::new(13.0, 400.0).lh(19.5)).color(self.palette.fg_muted)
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