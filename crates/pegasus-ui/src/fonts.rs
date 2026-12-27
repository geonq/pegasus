//! The interface font. Naming an installed family makes Rune read every weight and italic of it into memory,
//! about 160 MB for SF Pro, so the four weights in use are supplied as files instead.

/// Font files for `AppSpec::fonts` and the sans family list for `AppSpec::families`.
/// Without all four files the list names the installed families and Rune loads them itself.
pub fn interface() -> (&'static [&'static [u8]], &'static str) {
    const INSTALLED: &str = "SF Pro Text, SF Pro Display, SF Pro, Segoe UI Variable Text, Segoe UI";
    match supplied() {
        Some(files) => (
            files.leak(),
            "SF Pro Text, Segoe UI Variable Text, Segoe UI",
        ),
        None => (&[], INSTALLED),
    }
}

/// The files live as long as the app, so they are leaked once at startup.
fn supplied() -> Option<Vec<&'static [u8]>> {
    if !cfg!(windows) {
        return None;
    }
    let user = std::env::var_os("LOCALAPPDATA")
        .map(|d| std::path::PathBuf::from(d).join("Microsoft/Windows/Fonts"));
    let system = std::env::var_os("WINDIR").map(|d| std::path::PathBuf::from(d).join("Fonts"));
    user.into_iter().chain(system).find_map(|dir| {
        let files: Option<Vec<Vec<u8>>> = ["Regular", "Medium", "Semibold", "Bold"]
            .iter()
            .map(|w| std::fs::read(dir.join(format!("SF-Pro-Text-{w}.otf"))).ok())
            .collect();
        Some(files?.into_iter().map(|f| &*f.leak()).collect())
    })
}
