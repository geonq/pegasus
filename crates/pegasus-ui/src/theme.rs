use std::fmt;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Variant {
    Light,
    Dark,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rgba {
    pub r: u8,
    pub g: u8,
    pub b: u8,
    pub a: f64,
}

impl Rgba {
    pub const fn hex(value: u32) -> Self {
        Self {
            r: (value >> 16) as u8,
            g: (value >> 8) as u8,
            b: value as u8,
            a: 1.0,
        }
    }

    pub fn with_alpha(self, opacity: f64) -> Self {
        Self {
            a: (opacity * 1000.0).round() / 1000.0,
            ..self
        }
    }

    fn channels(self) -> [f64; 3] {
        [f64::from(self.r), f64::from(self.g), f64::from(self.b)]
    }
}

impl fmt::Display for Rgba {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.a >= 1.0 {
            write!(f, "#{:02x}{:02x}{:02x}", self.r, self.g, self.b)
        } else {
            write!(f, "rgba({}, {}, {}, {})", self.r, self.g, self.b, self.a)
        }
    }
}

const BLACK: Rgba = Rgba::hex(0x000000);
const WHITE: Rgba = Rgba::hex(0xffffff);

#[derive(Clone, Copy, Debug)]
pub struct Seed {
    pub surface: Rgba,
    pub ink: Rgba,
    pub accent: Rgba,
    pub added: Rgba,
    pub removed: Rgba,
    pub warning: Rgba,
}

const fn seed(
    surface: u32,
    ink: u32,
    accent: u32,
    added: u32,
    removed: u32,
    warning: u32,
) -> Seed {
    Seed {
        surface: Rgba::hex(surface),
        ink: Rgba::hex(ink),
        accent: Rgba::hex(accent),
        added: Rgba::hex(added),
        removed: Rgba::hex(removed),
        warning: Rgba::hex(warning),
    }
}

pub struct Preset {
    pub id: &'static str,
    pub name: &'static str,
    pub light: Seed,
    pub dark: Seed,
}

impl Preset {
    pub fn seed(&self, variant: Variant) -> Seed {
        match variant {
            Variant::Light => self.light,
            Variant::Dark => self.dark,
        }
    }
}

pub static PRESETS: [Preset; 8] = [
    Preset {
        id: "default",
        name: "Default",
        light: seed(0xfafafa, 0x0a0a0a, 0x0253c4, 0x2f825a, 0xb84e59, 0xac711c),
        dark: seed(0x161616, 0xf5f5f5, 0x0253c4, 0x40c977, 0xe05467, 0xd97706),
    },
    Preset {
        id: "catppuccin",
        name: "Catppuccin",
        light: seed(0xeff1f5, 0x4c4f69, 0x8839ef, 0x40a02b, 0xd20f39, 0xdf8e1d),
        dark: seed(0x1e1e2e, 0xcdd6f4, 0xcba6f7, 0xa6e3a1, 0xf38ba8, 0xf9e2af),
    },
    Preset {
        id: "tokyo-night",
        name: "Tokyo Night",
        light: seed(0xd5d6db, 0x343b58, 0x34548a, 0x485e30, 0x8c4351, 0x8f5e15),
        dark: seed(0x1a1b26, 0xc0caf5, 0x7aa2f7, 0x9ece6a, 0xf7768e, 0xe0af68),
    },
    Preset {
        id: "nord",
        name: "Nord",
        light: seed(0xeceff4, 0x2e3440, 0x5e81ac, 0x5d7f45, 0xbf616a, 0xb0802a),
        dark: seed(0x2e3440, 0xeceff4, 0x88c0d0, 0xa3be8c, 0xbf616a, 0xebcb8b),
    },
    Preset {
        id: "dracula",
        name: "Dracula",
        light: seed(0xfffbeb, 0x1f1f1f, 0x644ac9, 0x14710a, 0xcb3a2a, 0xa34d14),
        dark: seed(0x282a36, 0xf8f8f2, 0xbd93f9, 0x50fa7b, 0xff5555, 0xffb86c),
    },
    Preset {
        id: "gruvbox",
        name: "Gruvbox",
        light: seed(0xfbf1c7, 0x3c3836, 0x458588, 0x79740e, 0x9d0006, 0xb57614),
        dark: seed(0x282828, 0xebdbb2, 0x83a598, 0xb8bb26, 0xfb4934, 0xfabd2f),
    },
    Preset {
        id: "github",
        name: "GitHub",
        light: seed(0xffffff, 0x1f2328, 0x0969da, 0x1a7f37, 0xcf222e, 0x9a6700),
        dark: seed(0x0d1117, 0xe6edf3, 0x4493f8, 0x3fb950, 0xf85149, 0xd29922),
    },
    Preset {
        id: "vscode",
        name: "VS Code",
        light: seed(0xffffff, 0x1f1f1f, 0x007acc, 0x587c0c, 0xad0707, 0xbf8803),
        dark: seed(0x1e1e1e, 0xd4d4d4, 0x3794ff, 0x81b88b, 0xf14c4c, 0xcca700),
    },
];

pub fn preset(id: &str) -> &'static Preset {
    PRESETS
        .iter()
        .find(|preset| preset.id == id)
        .unwrap_or(&PRESETS[0])
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Shadow {
    pub y: u32,
    pub blur: u32,
    pub color: Rgba,
}

impl fmt::Display for Shadow {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "0 {}px {}px {}", self.y, self.blur, self.color)
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct VerticalGradient {
    pub top: Rgba,
    pub bottom: Rgba,
}

impl fmt::Display for VerticalGradient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "linear-gradient(180deg, {} 0%, {} 100%)",
            self.top, self.bottom
        )
    }
}

macro_rules! tokens {
    ($($field:ident: $kind:ty = $name:literal,)*) => {
        #[derive(Clone, Debug, PartialEq)]
        pub struct Tokens { $(pub $field: $kind,)* }

        impl Tokens {
            pub fn entries(&self) -> Vec<(&'static str, String)> {
                vec![$(($name, self.$field.to_string()),)*]
            }
        }
    };
}

tokens! {
    window: Rgba = "--window",
    sidebar: Rgba = "--sidebar",
    sidebar_glass: Rgba = "--sidebar-glass",
    main: Rgba = "--main",
    main_glass: Rgba = "--main-glass",
    surface: Rgba = "--surface",
    surface_glass: Rgba = "--surface-glass",
    surface_float: Rgba = "--surface-float",
    surface_muted: Rgba = "--surface-muted",
    surface_muted_glass: Rgba = "--surface-muted-glass",
    line: Rgba = "--line",
    line_glass: Rgba = "--line-glass",
    line_strong: Rgba = "--line-strong",
    line_strong_glass: Rgba = "--line-strong-glass",
    text: Rgba = "--text",
    text_strong: Rgba = "--text-strong",
    muted: Rgba = "--muted",
    muted_strong: Rgba = "--muted-strong",
    muted_soft: Rgba = "--muted-soft",
    muted_subtle: Rgba = "--muted-subtle",
    muted_icon: Rgba = "--muted-icon",
    muted_path: Rgba = "--muted-path",
    muted_settings: Rgba = "--muted-settings",
    accent: Rgba = "--accent",
    link: Rgba = "--link",
    error: Rgba = "--error",
    error_ink: Rgba = "--error-ink",
    success: Rgba = "--success",
    success_ink: Rgba = "--success-ink",
    warning: Rgba = "--warning",
    warning_ink: Rgba = "--warning-ink",
    surface_overlay: Rgba = "--surface-overlay",
    surface_overlay_hover: Rgba = "--surface-overlay-hover",
    surface_overlay_border: Rgba = "--surface-overlay-border",
    surface_overlay_muted: Rgba = "--surface-overlay-muted",
    scrim: Rgba = "--scrim",
    button_primary_bg: Rgba = "--button-primary-bg",
    button_primary_border: Rgba = "--button-primary-border",
    button_primary_ink: Rgba = "--button-primary-ink",
    button_primary_hover_bg: Rgba = "--button-primary-hover-bg",
    button_primary_hover_border: Rgba = "--button-primary-hover-border",
    button_primary_disabled_bg: Rgba = "--button-primary-disabled-bg",
    button_primary_disabled_border: Rgba = "--button-primary-disabled-border",
    button_primary_disabled_ink: Rgba = "--button-primary-disabled-ink",
    code_inline_bg: Rgba = "--code-inline-bg",
    code_block_bg: Rgba = "--code-block-bg",
    code_ink: Rgba = "--code-ink",
    code_border: Rgba = "--code-border",
    diff_header_bg: Rgba = "--diff-header-bg",
    find_match_bg: Rgba = "--find-match-bg",
    find_match_ink: Rgba = "--find-match-ink",
    find_active_bg: Rgba = "--find-active-bg",
    find_active_ink: Rgba = "--find-active-ink",
    summary_card_bg: VerticalGradient = "--summary-card-bg",
    summary_card_border: Rgba = "--summary-card-border",
    summary_eyebrow: Rgba = "--summary-eyebrow",
    glass_border: Rgba = "--glass-border",
    shadow_sm: Shadow = "--shadow-sm",
    shadow_md: Shadow = "--shadow-md",
    shadow_lg: Shadow = "--shadow-lg",
    shadow_xl: Shadow = "--shadow-xl",
    terminal_selection: Rgba = "--terminal-selection",
}

pub fn tokens_for(preset_id: &str, variant: Variant) -> Tokens {
    derive_tokens(preset(preset_id).seed(variant), variant)
}

pub fn derive_tokens(seed: Seed, variant: Variant) -> Tokens {
    let light = variant == Variant::Light;
    let (s, ink) = (seed.surface, seed.ink);
    let accent = deepen_for_contrast(seed.accent, ink, s, 3.0);
    let added = deepen_for_contrast(seed.added, ink, s, 3.0);
    let removed = deepen_for_contrast(seed.removed, ink, s, 3.0);
    let warning = deepen_for_contrast(seed.warning, ink, s, 3.0);

    let pick = |light_value: f64, dark_value: f64| if light { light_value } else { dark_value };
    let tint = |light_amount: f64, dark_amount: f64| mix(s, ink, pick(light_amount, dark_amount));
    let sidebar = if light {
        tint(0.04, 0.0)
    } else {
        mix(s, BLACK, 0.17)
    };
    let fade = |light_amount: f64, dark_amount: f64, min_contrast: f64| {
        fade_with_contrast(
            ink,
            s,
            pick(light_amount, dark_amount),
            min_contrast,
            sidebar,
        )
    };

    let window = if light {
        tint(0.07, 0.0)
    } else {
        mix(s, BLACK, 0.28)
    };
    let elevated = if light {
        mix(s, WHITE, 0.4)
    } else {
        tint(0.0, 0.025)
    };
    let link = deepen_for_contrast(accent, ink, if light { s } else { elevated }, 4.5);
    let surface_muted = tint(0.04, 0.055);
    let line = tint(0.12, 0.11);
    let line_strong = tint(0.19, 0.21);
    let text = fade(0.1, 0.13, 7.0);
    let muted = fade(0.35, 0.37, 4.5);
    let muted_soft = fade(0.41, 0.42, 4.0);
    let shadow_ink = if light { ink } else { BLACK };
    let warning_ink = mix(warning, ink, pick(0.3, 0.35));
    let shadow = |y: u32, blur: u32, light_alpha: f64, dark_alpha: f64| Shadow {
        y,
        blur,
        color: shadow_ink.with_alpha(pick(light_alpha, dark_alpha)),
    };

    Tokens {
        window,
        sidebar,
        sidebar_glass: sidebar.with_alpha(0.6),
        main: s,
        main_glass: s.with_alpha(0.5),
        surface: elevated,
        surface_glass: elevated.with_alpha(0.8),
        surface_float: elevated.with_alpha(0.86),
        surface_muted,
        surface_muted_glass: surface_muted.with_alpha(0.7),
        line,
        line_glass: line.with_alpha(0.4),
        line_strong,
        line_strong_glass: line_strong.with_alpha(0.6),
        text,
        text_strong: ink,
        muted,
        muted_strong: fade(0.24, 0.26, 5.5),
        muted_soft,
        muted_subtle: fade(0.48, 0.56, 3.0),
        muted_icon: fade(0.38, 0.42, 3.5),
        muted_path: muted_soft,
        muted_settings: muted,
        accent,
        link,
        error: removed,
        error_ink: mix(removed, ink, pick(0.35, 0.3)),
        success: added,
        success_ink: mix(added, ink, pick(0.4, 0.35)),
        warning,
        warning_ink,
        surface_overlay: ink.with_alpha(pick(0.025, 0.04)),
        surface_overlay_hover: ink.with_alpha(pick(0.05, 0.07)),
        surface_overlay_border: ink.with_alpha(0.12),
        surface_overlay_muted: ink.with_alpha(pick(0.02, 0.025)),
        scrim: shadow_ink.with_alpha(pick(0.22, 0.5)),
        button_primary_bg: ink,
        button_primary_border: ink,
        button_primary_ink: s,
        button_primary_hover_bg: text,
        button_primary_hover_border: text,
        button_primary_disabled_bg: line_strong,
        button_primary_disabled_border: line_strong,
        button_primary_disabled_ink: muted_soft,
        code_inline_bg: if light {
            tint(0.05, 0.0)
        } else {
            ink.with_alpha(0.08)
        },
        code_block_bg: if light {
            tint(0.035, 0.0)
        } else {
            BLACK.with_alpha(0.25)
        },
        code_ink: fade(0.08, 0.05, 7.0),
        code_border: line,
        diff_header_bg: accent.with_alpha(pick(0.08, 0.1)),
        find_match_bg: mix(s, warning, pick(0.3, 0.4)),
        find_match_ink: mix(warning, ink, pick(0.6, 0.75)),
        find_active_bg: mix(s, warning, pick(0.55, 0.8)),
        find_active_ink: if light { mix(warning, ink, 0.8) } else { s },
        summary_card_bg: VerticalGradient {
            top: mix(s, warning, pick(0.12, 0.16)),
            bottom: mix(s, warning, pick(0.05, 0.07)),
        },
        summary_card_border: warning.with_alpha(pick(0.3, 0.25)),
        summary_eyebrow: warning_ink,
        glass_border: if light { WHITE } else { BLACK }.with_alpha(0.2),
        shadow_sm: shadow(2, 8, 0.04, 0.2),
        shadow_md: shadow(8, 24, 0.08, 0.3),
        shadow_lg: shadow(16, 48, 0.12, 0.4),
        shadow_xl: shadow(32, 80, 0.16, 0.5),
        terminal_selection: accent.with_alpha(pick(0.25, 0.35)),
    }
}

pub fn mix(from: Rgba, to: Rgba, amount: f64) -> Rgba {
    let (a, b) = (from.channels(), to.channels());
    let channel = |i: usize| (a[i] + (b[i] - a[i]) * amount).round() as u8;
    Rgba {
        r: channel(0),
        g: channel(1),
        b: channel(2),
        a: 1.0,
    }
}

fn fade_with_contrast(
    ink: Rgba,
    surface: Rgba,
    amount: f64,
    min_contrast: f64,
    against: Rgba,
) -> Rgba {
    let mut fitted = amount;
    while fitted > 0.0 && contrast_ratio(mix(ink, surface, fitted), against) < min_contrast {
        fitted = (fitted - 0.01).max(0.0);
    }
    mix(ink, surface, fitted)
}

fn deepen_for_contrast(color: Rgba, ink: Rgba, surface: Rgba, min_contrast: f64) -> Rgba {
    let mut amount = 0.0;
    while amount < 1.0 && contrast_ratio(mix(color, ink, amount), surface) < min_contrast {
        amount = f64::min(1.0, amount + 0.02);
    }
    mix(color, ink, amount)
}

pub fn contrast_ratio(a: Rgba, b: Rgba) -> f64 {
    let (la, lb) = (relative_luminance(a), relative_luminance(b));
    (la.max(lb) + 0.05) / (la.min(lb) + 0.05)
}

fn relative_luminance(color: Rgba) -> f64 {
    let [r, g, b] = color.channels().map(|channel| {
        let value = channel / 255.0;
        if value <= 0.03928 {
            value / 12.92
        } else {
            ((value + 0.055) / 1.055).powf(2.4)
        }
    });
    0.2126 * r + 0.7152 * g + 0.0722 * b
}
