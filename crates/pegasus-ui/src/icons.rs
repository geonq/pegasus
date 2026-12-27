//! The icons of `apps/desktop/src/ui/icons.tsx`, with the same paths.

use rune::Icon;

macro_rules! icons {
    ($($name:ident = $body:literal;)*) => {
        $(pub static $name: Icon = Icon::svg(
            stringify!($name),
            concat!(r#"<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 20 20">"#, $body, "</svg>"),
        );)*
    };
}

icons! {
    FOLDER = r#"<path d="M2.75 6.5a1.75 1.75 0 0 1 1.75-1.75h3.1l1.5 1.7h6.4a1.75 1.75 0 0 1 1.75 1.75v5.3a1.75 1.75 0 0 1-1.75 1.75H4.5a1.75 1.75 0 0 1-1.75-1.75V6.5Z" stroke="currentColor" stroke-linejoin="round" stroke-width="1.5"/>"#;
    CLOCK = r#"<circle cx="10" cy="10" r="6.6" stroke="currentColor" stroke-width="1.35"/><path d="M10 6.4V10l2.4 1.6" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.35"/>"#;
    USAGE = r#"<path d="M4.5 15.5v-4M8.5 15.5v-7.5M12.5 15.5v-5.5M16.5 15.5V5" stroke="currentColor" stroke-linecap="round" stroke-width="1.6"/>"#;
    SKILL = r#"<path d="M10 2.8 15.8 6v8L10 17.2 4.2 14V6L10 2.8Z" stroke="currentColor" stroke-linejoin="round" stroke-width="1.35"/><path d="M10 2.8V17.2M4.2 6 10 9.2 15.8 6" stroke="currentColor" stroke-width="1.2"/>"#;
    EXTENSION = r#"<path d="M8.2 3.5 6.7 5a2.3 2.3 0 1 0 1.8 1.8L10 5.3l1.5 1.5a2.3 2.3 0 1 0 1.8-1.8l-1.5-1.5H8.2Z" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.3"/><path d="M10 9.1v7.1" stroke="currentColor" stroke-linecap="round" stroke-width="1.3"/>"#;
    SETTINGS = r#"<path d="M8.8 3.6h2.4l.4 1.6 1.5.62 1.42-.85 1.7 1.7-.86 1.43.63 1.5 1.6.4v2.4l-1.6.4-.63 1.5.86 1.43-1.7 1.7-1.42-.85-1.5.62-.4 1.6H8.8l-.4-1.6-1.5-.62-1.42.85-1.7-1.7.86-1.43-.63-1.5-1.6-.4v-2.4l1.6-.4.63-1.5-.86-1.43 1.7-1.7 1.42.85 1.5-.62.4-1.6Z" stroke="currentColor" stroke-linejoin="round" stroke-width="1.25"/><circle cx="10" cy="10" r="2.3" stroke="currentColor" stroke-width="1.25"/>"#;
    PLUS = r#"<path d="M10 4.25v11.5M4.25 10h11.5" stroke="currentColor" stroke-linecap="round" stroke-width="1.7"/>"#;
    CHEVRON_DOWN = r#"<path d="m5.7 8.1 4.3 4.1 4.3-4.1" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5"/>"#;
    CHEVRON_RIGHT = r#"<path d="m8.1 5.7 4.1 4.3-4.1 4.3" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5"/>"#;
    ARCHIVE = r#"<path d="M4.1 5.1h11.8l-.8 10.1a1.2 1.2 0 0 1-1.2 1.1H6.1a1.2 1.2 0 0 1-1.2-1.1L4.1 5.1Z" stroke="currentColor" stroke-linejoin="round" stroke-width="1.35"/><path d="M3.4 4.1h13.2v2.4H3.4zM7.1 9.15h5.8" stroke="currentColor" stroke-linecap="round" stroke-width="1.35"/>"#;
    RESTORE = r#"<path d="M4.1 6.15h11.8l-.8 9.05a1.2 1.2 0 0 1-1.2 1.1H6.1a1.2 1.2 0 0 1-1.2-1.1L4.1 6.15Z" stroke="currentColor" stroke-linejoin="round" stroke-width="1.35"/><path d="M3.4 5.15h13.2v2.1H3.4z" stroke="currentColor" stroke-width="1.35"/><path d="M10 12.8V8.4m0 0L8.2 10.2M10 8.4l1.8 1.8" stroke="currentColor" stroke-linecap="round" stroke-width="1.35"/>"#;
    PIN = r#"<path d="M7.2 3.8h5.6l-.8 4 2.2 2.2v1.4H5.8V10l2.2-2.2-.8-4Z" stroke="currentColor" stroke-linejoin="round" stroke-width="1.35"/><path d="M10 11.4v4.8" stroke="currentColor" stroke-linecap="round" stroke-width="1.35"/>"#;
    PIN_FILLED = r#"<path d="M7.2 3.8h5.6l-.8 4 2.2 2.2v1.4H5.8V10l2.2-2.2-.8-4Z" fill="currentColor" stroke="currentColor" stroke-linejoin="round" stroke-width="1.35"/><path d="M10 11.4v4.8" stroke="currentColor" stroke-linecap="round" stroke-width="1.35"/>"#;
    MORE = r#"<circle cx="5" cy="10" r="1.25" fill="currentColor"/><circle cx="10" cy="10" r="1.25" fill="currentColor"/><circle cx="15" cy="10" r="1.25" fill="currentColor"/>"#;
    CHAT = r#"<path d="M4.2 5.6a1.9 1.9 0 0 1 1.9-1.9h7.8a1.9 1.9 0 0 1 1.9 1.9v5.2a1.9 1.9 0 0 1-1.9 1.9H9.1l-3.2 2.7v-2.7h.2a1.9 1.9 0 0 1-1.9-1.9V5.6Z" stroke="currentColor" stroke-linejoin="round" stroke-width="1.4"/>"#;
    FORK = r#"<circle cx="6" cy="5" r="1.85" stroke="currentColor" stroke-width="1.45"/><circle cx="6" cy="15" r="1.85" stroke="currentColor" stroke-width="1.45"/><circle cx="14" cy="5" r="1.85" stroke="currentColor" stroke-width="1.45"/><path d="M6 6.85v6.3" stroke="currentColor" stroke-linecap="round" stroke-width="1.45"/><path d="M14 6.85v1.4c0 2.1-1.6 3.4-3.6 3.7L7.8 11.7" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.45"/>"#;
    WORKTREE = r#"<path d="M6 5.3h8.1v8.1" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.45"/><path d="M13.9 5.45 5.9 13.45" stroke="currentColor" stroke-linecap="round" stroke-width="1.45"/><path d="M5.85 9.75v3.95h3.95" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.45"/>"#;
    NEW_WINDOW = r#"<rect x="3.2" y="3.6" width="13.6" height="12.8" rx="2" stroke="currentColor" stroke-width="1.35"/><path d="M3.2 7h13.6M10 9.4v4.4M7.8 11.6h4.4" stroke="currentColor" stroke-linecap="round" stroke-width="1.35"/>"#;
    SIDEBAR_TOGGLE = r#"<rect x="3.4" y="4.1" width="13.2" height="11.8" rx="2.2" stroke="currentColor" stroke-width="1.35"/><path d="M7.4 4.2v11.6" stroke="currentColor" stroke-width="1.35"/><path d="M11 8.1 8.9 10l2.1 1.9" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.35"/>"#;
    TERMINAL = r#"<rect x="3.3" y="4.1" width="13.4" height="11.8" rx="2" stroke="currentColor" stroke-width="1.35"/><path d="m6.2 7.4 2.2 2.1-2.2 2.1M9.7 12h3.7" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.35"/>"#;
    FILE = r#"<path d="M6.1 3.9h5.6l2.3 2.3v8a1.7 1.7 0 0 1-1.7 1.7H6.1a1.7 1.7 0 0 1-1.7-1.7V5.6a1.7 1.7 0 0 1 1.7-1.7Z" stroke="currentColor" stroke-linejoin="round" stroke-width="1.35"/><path d="M11.7 3.9v2.4h2.3M7.2 9.15h5.6M7.2 11.8h4.2" stroke="currentColor" stroke-linecap="round" stroke-width="1.35"/>"#;
    DIFF = r#"<path d="M7 7h6M7 10h4M7 13h5" stroke="currentColor" stroke-linecap="round" stroke-width="1.3"/><rect x="4" y="4" width="12" height="12" rx="2" stroke="currentColor" stroke-width="1.3"/>"#;
    COPY = r#"<rect x="6.5" y="6.5" width="9" height="9" rx="1.5" stroke="currentColor" stroke-width="1.2"/><path d="M4.5 13.5V5a1.5 1.5 0 0 1 1.5-1.5h8.5" stroke="currentColor" stroke-linecap="round" stroke-width="1.2"/>"#;
    // The two halves of the running ring: a 2 px border on an 11 px circle.
    RING_LIT = r#"<path transform="scale(1.81818)" d="M2.318 2.318A4.5 4.5 0 0 1 8.682 8.682" stroke="currentColor" stroke-width="2"/>"#;
    RING_REST = r#"<path transform="scale(1.81818)" d="M8.682 8.682A4.5 4.5 0 0 1 2.318 2.318" stroke="currentColor" stroke-width="2"/>"#;
}
