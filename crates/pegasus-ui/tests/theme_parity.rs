use std::collections::BTreeMap;

use pegasus_ui::theme::{PRESETS, Variant, tokens_for};

type Fixture = BTreeMap<String, BTreeMap<String, BTreeMap<String, String>>>;

#[test]
fn every_token_matches_the_typescript_theme() {
    let fixture: Fixture =
        serde_json::from_str(include_str!("fixtures/theme-tokens.json")).unwrap();
    assert_eq!(fixture.len(), PRESETS.len());
    for preset in &PRESETS {
        for (name, variant) in [("light", Variant::Light), ("dark", Variant::Dark)] {
            let actual: BTreeMap<String, String> = tokens_for(preset.id, variant)
                .entries()
                .into_iter()
                .map(|(token, value)| (token.to_owned(), value))
                .collect();
            assert_eq!(actual, fixture[preset.id][name], "{} {name}", preset.id);
        }
    }
}
