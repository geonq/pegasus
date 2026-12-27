//! Shows the sidebar with a saved state: `PEGASUS_UI_STATE=state.json cargo run -p pegasus-ui --example sidebar`.
//! `-- --snap out.png` draws it to a file without a window.

use pegasus_core::state::DesktopAppState;
use pegasus_ui::{fonts, palette::Palette, sidebar};
use rune::{App, AppSpec, Cx, El, FontSmoothing, row};

fn init() -> sidebar::Sidebar {
    let mut full = serde_json::to_value(DesktopAppState::default()).expect("default state");
    if let Ok(path) = std::env::var("PEGASUS_UI_STATE") {
        let saved: serde_json::Map<_, _> = serde_json::from_slice(&std::fs::read(path).expect("read state")).expect("state is JSON");
        full.as_object_mut().expect("state is an object").extend(saved);
    }
    sidebar::Sidebar::new(serde_json::from_value(full).expect("state matches DesktopAppState"))
}

fn view(s: &sidebar::Sidebar, cx: &mut Cx<sidebar::Sidebar>) -> El {
    let p = Palette::new(&s.state, true);
    row().w_full().h_full().padding(8.0).fill(p.main).child(sidebar::view(s, &p, cx)).child(sidebar::toggle_button(&p).absolute(12.0, 9.0))
}

fn main() {
    let (files, family) = match std::env::var("PEGASUS_UI_FAMILY") {
        Ok(name) => (&[][..], &*name.leak()),
        Err(_) => fonts::interface(),
    };
    let app = App::new(AppSpec {
        fonts: files,
        families: (family, "SF Mono, Cascadia Code, Consolas"),
        ..AppSpec::new("Pegasus", (520.0, 900.0), init, view)
    });
    // Uncapped, one spinning ring redraws at the display's rate: 21% of a core at 143 Hz against 7% at 60.
    let app = app.ambient_fps(60.0).unfocused_fps(30.0);
    // Draws text as the browser does on Windows.
    let app = if cfg!(windows) { app.font_smoothing(FontSmoothing::DirectWrite) } else { app };
    // Rune looks up SF Pro's size-dependent spacing by device pixels, so text narrows as the display scale grows.
    // The browser applies none on Windows. A `TextStyle` feature does not reach the shaper; a family default does.
    ["SF Pro Text", "SF Pro Display", "SF Pro"].into_iter().fold(app, |app, family| app.family_features(family, "'trak' 0")).run();
}
