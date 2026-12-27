//! Shows a saved transcript: `PEGASUS_UI_CHAT=chat.json cargo run -p pegasus-ui --example timeline`.
//! `-- --snap out.png` draws it to a file without a window.

use pegasus_core::state::DesktopAppState;
use pegasus_ui::timeline::{Look, MEASURE};
use pegasus_ui::timeline_model::{self, Item, Options};
use pegasus_ui::{fonts, palette::Palette};
use rune::{App, AppSpec, Cx, El, FontSmoothing, col};

struct Chat {
    state: DesktopAppState,
    items: Vec<Item>,
}

fn init() -> Chat {
    let path = std::env::var("PEGASUS_UI_CHAT").expect("PEGASUS_UI_CHAT names a transcript");
    let items = serde_json::from_slice(&std::fs::read(path).expect("read transcript")).expect("transcript matches Item");
    Chat { state: DesktopAppState::default(), items }
}

fn view(s: &Chat, cx: &mut Cx<Chat>) -> El {
    let p = Palette::new(&s.state, true);
    let rows = timeline_model::build(&s.items, &Options::default());
    col().w_full().h_full().fill(p.main).child(Look::new(&p, true).view(cx, &rows))
}

fn main() {
    let (files, family) = fonts::interface();
    let app = App::new(AppSpec {
        fonts: files,
        families: (family, "SF Mono, Cascadia Code, Consolas"),
        ..AppSpec::new("Pegasus", (MEASURE, 819.0), init, view)
    });
    let app = if cfg!(windows) { app.font_smoothing(FontSmoothing::DirectWrite) } else { app };
    ["SF Pro Text", "SF Pro Display", "SF Pro"].into_iter().fold(app, |app, family| app.family_features(family, "'trak' 0")).run();
}