//! The theme colours as Rune colours, plus the aliases `tokens.css` mixes from them.

use pegasus_core::state::{DesktopAppState, ThemeMode, ThemePresetId};
use rune::Color;

use crate::theme::{Rgba, Variant, tokens_for};

pub struct Palette {
    pub main: Color,
    pub sidebar: Color,
    pub surface: Color,
    pub line: Color,
    pub fg: Color,
    pub fg_strong: Color,
    pub fg_muted: Color,
    pub fg_soft: Color,
    pub muted_strong: Color,
    pub muted_subtle: Color,
    pub muted_icon: Color,
    pub accent: Color,
    pub status_running: Color,
    pub status_error: Color,
    pub error_ink: Color,
    pub border_heavy: Color,
    pub overlay_subtle: Color,
    pub overlay_hover: Color,
    pub surface_overlay_muted: Color,
    pub surface_muted: Color,
    pub link: Color,
    pub code_inline_bg: Color,
    pub code_block_bg: Color,
    pub code_ink: Color,
    pub code_border: Color,
}

pub fn color(c: Rgba) -> Color {
    Color::srgb_u8(c.r, c.g, c.b).alpha(c.a as f32)
}

fn preset_id(id: ThemePresetId) -> &'static str {
    match id {
        ThemePresetId::Default => "default",
        ThemePresetId::Catppuccin => "catppuccin",
        ThemePresetId::TokyoNight => "tokyo-night",
        ThemePresetId::Nord => "nord",
        ThemePresetId::Dracula => "dracula",
        ThemePresetId::Gruvbox => "gruvbox",
        ThemePresetId::Github => "github",
        ThemePresetId::Vscode => "vscode",
    }
}

impl Palette {
    pub fn new(state: &DesktopAppState, system_dark: bool) -> Self {
        let dark = match state.theme_mode {
            ThemeMode::System => system_dark,
            ThemeMode::Light => false,
            ThemeMode::Dark => true,
        };
        let t = tokens_for(preset_id(state.theme_preset_id), if dark { Variant::Dark } else { Variant::Light });
        let glass = |solid: Rgba, glass: Rgba| color(if state.enable_transparency { glass } else { solid });
        let strong = color(t.text_strong);
        Palette {
            main: glass(t.main, t.main_glass),
            sidebar: glass(t.sidebar, t.sidebar_glass),
            surface: glass(t.surface, t.surface_glass),
            line: glass(t.line, t.line_glass),
            fg: color(t.text),
            fg_strong: strong,
            fg_muted: color(t.muted),
            fg_soft: color(t.muted_soft),
            muted_strong: color(t.muted_strong),
            muted_subtle: color(t.muted_subtle),
            muted_icon: color(t.muted_icon),
            accent: color(t.accent),
            status_running: color(t.success),
            status_error: color(t.error),
            error_ink: color(t.error_ink),
            border_heavy: strong.alpha(0.13),
            overlay_subtle: strong.alpha(0.04),
            overlay_hover: strong.alpha(0.06),
            surface_overlay_muted: color(t.surface_overlay_muted),
            surface_muted: glass(t.surface_muted, t.surface_muted_glass),
            link: color(t.link),
            code_inline_bg: color(t.code_inline_bg),
            code_block_bg: color(t.code_block_bg),
            code_ink: color(t.code_ink),
            code_border: color(t.code_border),
        }
    }
}
