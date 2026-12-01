//! Atlas: a deterministic map of a project folder (ported from the Atlas skill's scan.py and build.py).
//! `scan` walks the folder in parallel and writes `.atlas/scan.json`; `build::build` merges it with an
//! optional `story.json` into one offline `.atlas/index.html`. No AI, no network.
//!
//! Safety rules kept from the original: files named like secrets (.env*, credentials.json, keys) are
//! listed but never opened; data files (csv, xlsx, db, ...) are never read for rows beyond a CSV header;
//! secret-looking strings and emails are masked before anything is stored.
pub mod build;
pub mod parse;
pub mod re;

use parse::{mask, trunc, SECRET_PATTERNS, SECRET_SET};
use re::{Regex, RegexSet};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Condvar, LazyLock, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

/// Bump when the scan.json content changes, so an older scan is never reused as a cache.
const SCANNER_VERSION: u64 = 1;
const TEXT_LIMIT: u64 = 2_000_000;
const HASH_LIMIT: u64 = 50_000_000;
const BULK_MIN_FILES: usize = 150;
const BULK_RATIO: f64 = 0.85;

const SKIP_DIRS: [&str; 15] = [
    ".git", ".hg", ".svn", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".atlas", ".idea", ".next", ".nuxt", ".turbo", ".parcel-cache", ".cache", "floorplan",
];
const BUNDLE_DIRS: [(&str, &str); 13] = [
    ("node_modules", "Installed JavaScript packages"),
    ("site-packages", "Installed Python packages"),
    ("bower_components", "Installed front-end packages"),
    ("vendor", "Vendored third-party code"),
    ("dist", "Build output"),
    ("build", "Build output"),
    ("out", "Build output"),
    ("target", "Build output"),
    (".venv", "Python virtual environment"),
    ("venv", "Python virtual environment"),
    ("env", "Python virtual environment"),
    (".tox", "Test environments"),
    ("coverage", "Test coverage report"),
];
const SECRET_FILES: [&str; 10] = [".env", ".env.local", ".env.production", "credentials.json", "secrets.json", "settings.local.json", ".npmrc", ".pypirc", "id_rsa", "id_ed25519"];
const NO_TEXT_EXT: [&str; 14] = [".pdf", ".docx", ".doc", ".pptx", ".xlsx", ".xls", ".zip", ".gz", ".npy", ".mat", ".pkl", ".sqlite", ".db", ".parquet"];

fn bundle_reason(low: &str) -> Option<&'static str> {
    BUNDLE_DIRS.iter().find(|(n, _)| *n == low).map(|(_, r)| *r)
}

fn ext_label(ext: &str) -> Option<(&'static str, &'static str)> {
    const CODE: &[(&str, &str)] = &[
        (".py", "Python"), (".js", "JavaScript"), (".mjs", "JavaScript"), (".cjs", "JavaScript"), (".jsx", "React"), (".ts", "TypeScript"), (".tsx", "React"),
        (".ps1", "PowerShell"), (".psm1", "PowerShell"), (".sh", "Shell"), (".bash", "Shell"), (".bat", "Batch"), (".cmd", "Batch"), (".sql", "SQL"), (".go", "Go"),
        (".rs", "Rust"), (".java", "Java"), (".kt", "Kotlin"), (".rb", "Ruby"), (".php", "PHP"), (".cs", "C#"), (".c", "C"), (".cpp", "C++"), (".h", "C header"),
        (".hpp", "C++ header"), (".swift", "Swift"), (".vue", "Vue"), (".svelte", "Svelte"), (".r", "R"), (".lua", "Lua"), (".dart", "Dart"), (".scala", "Scala"),
        (".ipynb", "Notebook"), (".html", "HTML"), (".htm", "HTML"), (".css", "CSS"), (".scss", "SCSS"), (".hubl", "HubL"),
    ];
    const DOC: &[(&str, &str)] = &[
        (".md", "Markdown"), (".mdx", "Markdown"), (".rst", "reStructuredText"), (".txt", "Text"), (".pdf", "PDF"), (".docx", "Word"), (".doc", "Word"),
        (".pptx", "PowerPoint"), (".odt", "Document"),
    ];
    const CONFIG: &[(&str, &str)] = &[
        (".json", "JSON"), (".yaml", "YAML"), (".yml", "YAML"), (".toml", "TOML"), (".ini", "INI"), (".cfg", "Config"), (".env", "Env"), (".lock", "Lockfile"),
        (".xml", "XML"), (".conf", "Config"),
    ];
    const DATA: &[(&str, &str)] = &[
        (".csv", "CSV"), (".tsv", "TSV"), (".xlsx", "Excel"), (".xls", "Excel"), (".jsonl", "JSON Lines"), (".parquet", "Parquet"), (".sqlite", "SQLite"),
        (".db", "Database"), (".npy", "NumPy"), (".mat", "MATLAB"), (".pkl", "Pickle"), (".zip", "Archive"), (".gz", "Archive"), (".tar", "Archive"), (".7z", "Archive"),
    ];
    const MEDIA: &[(&str, &str)] = &[
        (".png", "Image"), (".jpg", "Image"), (".jpeg", "Image"), (".gif", "Image"), (".webp", "Image"), (".svg", "Vector image"), (".ico", "Icon"), (".mp4", "Video"),
        (".mov", "Video"), (".webm", "Video"), (".mkv", "Video"), (".wav", "Audio"), (".mp3", "Audio"), (".m4a", "Audio"), (".aac", "Audio"), (".ogg", "Audio"),
        (".flac", "Audio"), (".ttf", "Font"), (".otf", "Font"), (".woff", "Font"), (".woff2", "Font"), (".psd", "Photoshop"), (".ai", "Illustrator"), (".fig", "Figma"),
        (".blend", "Blender"), (".glb", "3D model"), (".gltf", "3D model"), (".fbx", "3D model"), (".obj", "3D model"), (".hdr", "HDR image"), (".exr", "EXR image"),
    ];
    let find = |t: &'static [(&'static str, &'static str)], kind: &'static str| t.iter().find(|(e, _)| *e == ext).map(|(_, l)| (kind, *l));
    find(CODE, "code").or_else(|| find(DOC, "doc")).or_else(|| find(CONFIG, "config")).or_else(|| find(DATA, "data")).or_else(|| find(MEDIA, "media")).or_else(|| {
        matches!(ext, ".exe" | ".dll" | ".pyd" | ".so" | ".dylib" | ".a" | ".lib" | ".bin" | ".pyc" | ".class" | ".o").then_some(("binary", "Compiled binary"))
    })
}

/// Python's `Path.suffix`, lowercased.
fn suffix(name: &str) -> String {
    match name.rfind('.') {
        Some(i) if i > 0 && i + 1 < name.len() => name[i..].to_lowercase(),
        _ => String::new(),
    }
}

pub fn kind_of(name: &str) -> (&'static str, String) {
    let ext = suffix(name);
    let low = name.to_lowercase();
    if SECRET_FILES.contains(&low.as_str()) || low.starts_with(".env") {
        return ("secret", "Secrets / local settings".into());
    }
    if matches!(low.as_str(), "dockerfile" | "makefile" | "procfile") {
        let mut c = low.chars();
        return ("config", c.next().map(|f| f.to_uppercase().chain(c).collect()).unwrap_or_default());
    }
    if let Some((k, l)) = ext_label(&ext) {
        return (k, l.into());
    }
    if ext.is_empty() && low.starts_with('.') {
        return ("config", "Dotfile".into());
    }
    ("other", if ext.is_empty() { "File".into() } else { format!("{} file", ext[1..].to_uppercase()) })
}

fn mtime_secs(md: &std::fs::Metadata) -> u64 {
    md.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_secs())
}

fn workers() -> usize {
    std::thread::available_parallelism().map_or(4, |n| n.get()).clamp(2, 16)
}

/// `f` over every item on all cores; results come back in input order.
fn par_map<T: Sync, R: Send>(items: &[T], f: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let next = AtomicUsize::new(0);
    let parts: Vec<Vec<(usize, R)>> = std::thread::scope(|s| {
        let handles: Vec<_> = (0..workers().min(items.len().max(1)))
            .map(|_| {
                s.spawn(|| {
                    let mut out = vec![];
                    loop {
                        let i = next.fetch_add(1, Ordering::Relaxed);
                        let Some(item) = items.get(i) else { break };
                        out.push((i, f(item)));
                    }
                    out
                })
            })
            .collect();
        handles.into_iter().map(|h| h.join().unwrap_or_default()).collect()
    });
    let mut all: Vec<(usize, R)> = parts.into_iter().flatten().collect();
    all.sort_by_key(|(i, _)| *i);
    all.into_iter().map(|(_, r)| r).collect()
}

// ------------------------------------------------------------------- walk
struct RawFile {
    path: PathBuf,
    rel: String,
    name: String,
    dir: String,
    size: u64,
    modified: u64,
}
struct Bundle {
    path: PathBuf,
    rel: String,
    reason: String,
}

fn is_venv(d: &Path) -> bool {
    d.join("pyvenv.cfg").exists() || (d.join("Lib").join("site-packages").exists() && d.join("Scripts").exists())
}

fn looks_generated(p: &Path, low: &str) -> bool {
    let Ok(rd) = std::fs::read_dir(p) else { return false };
    let names: Vec<String> = rd.filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    if low == "env" {
        return names.iter().any(|n| n == "pyvenv.cfg" || n == "Lib" || n == "lib");
    }
    names.len() > 3 || names.iter().any(|n| [".min.js", ".map", ".whl", ".js"].iter().any(|s| n.ends_with(s)))
}

/// Folders that are mostly media/data (render frames, exports) collapse into one entry.
fn bulk_reason(p: &Path) -> Option<&'static str> {
    let (mut n, mut non_code, mut readable) = (0usize, 0usize, 0usize);
    let mut kinds: BTreeMap<&'static str, usize> = BTreeMap::new();
    let mut stack = vec![p.to_path_buf()];
    'walk: while let Some(d) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&d) else { continue };
        for e in rd.flatten() {
            let Ok(ft) = e.file_type() else { continue };
            let name = e.file_name().to_string_lossy().into_owned();
            if ft.is_dir() {
                let low = name.to_lowercase();
                if !SKIP_DIRS.contains(&name.as_str()) && bundle_reason(&low).is_none() && !is_venv(&e.path()) {
                    stack.push(e.path());
                }
            } else {
                n += 1;
                let (k, _) = kind_of(&name);
                *kinds.entry(k).or_default() += 1;
                let l = name.to_lowercase();
                if matches!(k, "media" | "data" | "binary" | "other") || l.ends_with(".json") || l.ends_with(".jsonl") || l.ends_with(".xml") {
                    non_code += 1;
                } else if matches!(k, "code" | "doc") {
                    readable += 1;
                }
            }
            // A folder with real code or docs is a project part, never a bulk blob.
            if readable >= 25 || n > 20000 {
                break 'walk;
            }
        }
    }
    if readable < 25 && n >= BULK_MIN_FILES && non_code as f64 / n.max(1) as f64 >= BULK_RATIO {
        let top = kinds.iter().max_by_key(|(k, c)| (**c, std::cmp::Reverse(**k))).map(|(k, _)| *k).unwrap_or("other");
        return Some(match top {
            "media" => "Bulk media (frames, renders, images)",
            "data" => "Bulk data files",
            "binary" => "Compiled binaries / tools",
            "config" => "Bulk JSON snapshots / backups",
            _ => "Bulk generated files",
        });
    }
    None
}

fn classify_dir(p: &Path, name: &str, is_root_child_of_root: bool, parent: &Path) -> Option<String> {
    let low = name.to_lowercase();
    if let Some(reason) = bundle_reason(&low) {
        if !matches!(low.as_str(), "env" | "build" | "out" | "target" | "vendor" | "coverage" | "dist") || looks_generated(p, &low) {
            return Some(reason.into());
        }
    }
    if is_venv(p) {
        return Some("Python virtual environment".into());
    }
    if low.ends_with(".egg-info") || (low == "build" && ["setup.py", "pyproject.toml", "package.json"].iter().any(|x| parent.join(x).exists())) {
        return Some("Build output".into());
    }
    if (low.ends_with("-main") || low.ends_with("-master")) && !is_root_child_of_root && ["LICENSE", "LICENSE.md", "LICENSE.txt", "setup.py", "pyproject.toml", "package.json"].iter().any(|x| p.join(x).exists()) {
        return Some("Downloaded third-party project".into());
    }
    bulk_reason(p).map(String::from)
}

fn walk(root: &Path) -> (Vec<RawFile>, Vec<Bundle>) {
    struct Shared {
        queue: Mutex<Vec<(PathBuf, String)>>,
        cv: Condvar,
        pending: AtomicUsize,
    }
    let sh = Shared { queue: Mutex::new(vec![(root.to_path_buf(), String::new())]), cv: Condvar::new(), pending: AtomicUsize::new(1) };
    let results: Vec<(Vec<RawFile>, Vec<Bundle>)> = std::thread::scope(|s| {
        let hs: Vec<_> = (0..workers())
            .map(|_| {
                s.spawn(|| {
                    let (mut files, mut bundles) = (vec![], vec![]);
                    loop {
                        let next = {
                            let mut q = sh.queue.lock().unwrap_or_else(|e| e.into_inner());
                            loop {
                                if let Some(d) = q.pop() {
                                    break Some(d);
                                }
                                if sh.pending.load(Ordering::SeqCst) == 0 {
                                    break None;
                                }
                                q = sh.cv.wait(q).unwrap_or_else(|e| e.into_inner());
                            }
                        };
                        let Some((dir, rel)) = next else { break };
                        let mut children = vec![];
                        if let Ok(rd) = std::fs::read_dir(&dir) {
                            for e in rd.flatten() {
                                let Ok(ft) = e.file_type() else { continue };
                                let name = e.file_name().to_string_lossy().into_owned();
                                let child_rel = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
                                if ft.is_dir() {
                                    if SKIP_DIRS.contains(&name.as_str()) || name == ".DS_Store" {
                                        continue;
                                    }
                                    let p = e.path();
                                    match classify_dir(&p, &name, rel.is_empty() && false, &dir) {
                                        Some(reason) => bundles.push(Bundle { path: p, rel: child_rel, reason }),
                                        None => children.push((p, child_rel)),
                                    }
                                } else if ft.is_file() {
                                    let Ok(md) = e.metadata() else { continue };
                                    files.push(RawFile { path: e.path(), rel: child_rel, name, dir: rel.clone(), size: md.len(), modified: mtime_secs(&md) });
                                }
                            }
                        }
                        let mut q = sh.queue.lock().unwrap_or_else(|e| e.into_inner());
                        sh.pending.fetch_add(children.len(), Ordering::SeqCst);
                        q.extend(children);
                        sh.pending.fetch_sub(1, Ordering::SeqCst);
                        sh.cv.notify_all();
                    }
                    (files, bundles)
                })
            })
            .collect();
        hs.into_iter().map(|h| h.join().unwrap_or_default()).collect()
    });
    let (mut files, mut bundles) = (vec![], vec![]);
    for (f, b) in results {
        files.extend(f);
        bundles.extend(b);
    }
    files.sort_by(|a, b| a.rel.cmp(&b.rel));
    bundles.sort_by(|a, b| a.rel.cmp(&b.rel));
    (files, bundles)
}

/// (files, bytes, newest mtime, extension counts) of everything under a collapsed folder.
fn dir_stats(d: &Path) -> (u64, u64, u64, HashMap<String, u64>) {
    let top: Vec<PathBuf> = std::fs::read_dir(d).map(|rd| rd.flatten().map(|e| e.path()).collect()).unwrap_or_default();
    let parts = par_map(&top, |p| {
        let (mut count, mut size, mut newest) = (0u64, 0u64, 0u64);
        let mut exts: HashMap<String, u64> = HashMap::new();
        let mut stack = vec![p.clone()];
        while let Some(cur) = stack.pop() {
            let Ok(md) = std::fs::symlink_metadata(&cur) else { continue };
            if md.is_dir() {
                if let Ok(rd) = std::fs::read_dir(&cur) {
                    for e in rd.flatten() {
                        match e.file_type() {
                            Ok(ft) if ft.is_dir() => stack.push(e.path()),
                            Ok(_) => {
                                if let Ok(m) = e.metadata() {
                                    count += 1;
                                    size += m.len();
                                    newest = newest.max(mtime_secs(&m));
                                    let n = e.file_name().to_string_lossy().into_owned();
                                    *exts.entry(match suffix(&n) { s if s.is_empty() => "(none)".to_string(), s => s }).or_default() += 1;
                                }
                            }
                            Err(_) => {}
                        }
                    }
                }
            } else {
                count += 1;
                size += md.len();
                newest = newest.max(mtime_secs(&md));
                let n = cur.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                *exts.entry(match suffix(&n) { s if s.is_empty() => "(none)".to_string(), s => s }).or_default() += 1;
            }
        }
        (count, size, newest, exts)
    });
    let mut all = (0, 0, 0, HashMap::new());
    for (c, s, n, e) in parts {
        all.0 += c;
        all.1 += s;
        all.2 = all.2.max(n);
        for (k, v) in e {
            *all.3.entry(k).or_default() += v;
        }
    }
    all
}

// --------------------------------------------------------------- per file
static SERVICES: LazyLock<(RegexSet, Vec<&'static str>)> = LazyLock::new(|| {
    const S: &[(&str, &str)] = &[
        (r"hubapi\.com|hubspot", "HubSpot"),
        (r"brevo|sendinblue", "Brevo"),
        (r"enneo", "Enneo"),
        (r"metabase", "Metabase"),
        (r"bigquery|googleapis\.com/bigquery|google\.cloud", "Google BigQuery"),
        (r"sheets\.googleapis|gspread|googleapis\.com/drive|google-api-python-client|googleapiclient", "Google Workspace"),
        (r"zapier", "Zapier"),
        (r"trustpilot", "Trustpilot"),
        (r"customer\.io|customerio|cio\.", "Customer.io"),
        (r"braze", "Braze"),
        (r"slack\.com|slack_sdk|slackapi", "Slack"),
        (r"atlassian|jira", "Jira / Confluence"),
        (r"api\.openai\.com|\bopenai\b", "OpenAI"),
        (r"anthropic|claude", "Anthropic"),
        (r"elevenlabs", "ElevenLabs"),
        (r"replicate\.com|\breplicate\b", "Replicate"),
        (r"fal\.ai|fal_client", "fal.ai"),
        (r"higgsfield", "Higgsfield"),
        (r"stripe\.com|\bstripe\b", "Stripe"),
        (r"amazonaws\.com|\bboto3\b", "AWS"),
        (r"supabase", "Supabase"),
        (r"firebase", "Firebase"),
        (r"github\.com/|api\.github|\bgh\b api", "GitHub"),
        (r"vercel", "Vercel"),
        (r"ffmpeg", "FFmpeg"),
        (r"remotion", "Remotion"),
        (r"blender|\bbpy\b", "Blender"),
        (r"airtable", "Airtable"),
        (r"klaviyo", "Klaviyo"),
        (r"intercom", "Intercom"),
    ];
    (RegexSet::new(S.iter().map(|(p, _)| format!("(?i){p}"))).expect("static services"), S.iter().map(|(_, n)| *n).collect())
});
static URL_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"https?://[^\s'"<>)\]}`]+"#).expect("static"));
static TODO_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\b(?:TODO|FIXME|HACK|XXX)\b").expect("static"));
static SIGNAL_LINE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?:import|from)\s|require\(|import\(|subprocess|Popen|exec|spawn|requests\.|httpx|fetch\(|axios|urllib|Client\(|client\.|sdk|environ|getenv|process\.env|\$env:|curl |Invoke-RestMethod|Invoke-WebRequest").expect("static")
});
static ENV_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?:os\.environ(?:\.get)?\(?\[?\s*['"]|getenv\(\s*['"]|process\.env\.|\$env:|GetEnvironmentVariable\(\s*['"]|%)([A-Z][A-Z0-9_]{2,})"#).expect("static")
});
static MENTION_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"['"`\s/\\(]([\w\-. ]+\.(?:py|js|ts|ps1|sh|bat|sql|csv|xlsx|json|jsonl|md|txt|html|mp4|png|wav|yaml|yml))\b"#).expect("static")
});

/// UTF-8 (BOM allowed), else Latin-1; a file with a NUL byte near the start is binary.
fn read_text(p: &Path) -> Option<String> {
    let raw = std::fs::read(p).ok()?;
    if raw[..raw.len().min(4096)].contains(&0) {
        return None;
    }
    let body = raw.strip_prefix(&[0xEF, 0xBB, 0xBF][..]).unwrap_or(&raw);
    Some(match std::str::from_utf8(body) {
        Ok(s) => s.to_string(),
        Err(_) => body.iter().map(|&b| b as char).collect(),
    })
}

fn file_hash(p: &Path) -> Option<String> {
    use std::io::Read;
    let mut f = std::fs::File::open(p).ok()?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Some(h.finalize().iter().take(8).map(|b| format!("{b:02x}")).collect())
}

fn keep(v: &Value) -> bool {
    !(v.is_null() || v.as_str() == Some("") || v.as_array().is_some_and(Vec::is_empty) || v.as_object().is_some_and(Map::is_empty))
}

fn scan_file(raw: &RawFile) -> Value {
    let (kind, label) = kind_of(&raw.name);
    let ext = suffix(&raw.name);
    let mut f = Map::new();
    f.insert("path".into(), raw.rel.clone().into());
    f.insert("name".into(), raw.name.clone().into());
    f.insert("dir".into(), raw.dir.clone().into());
    f.insert("ext".into(), ext.clone().into());
    f.insert("kind".into(), kind.into());
    f.insert("type".into(), label.into());
    f.insert("size".into(), raw.size.into());
    f.insert("modified".into(), raw.modified.into());
    if kind == "secret" {
        f.insert("note".into(), "Contents never read by Atlas.".into());
        return Value::Object(f);
    }
    let readable = matches!(kind, "code" | "doc" | "config" | "data" | "other") && raw.size <= TEXT_LIMIT && !NO_TEXT_EXT.contains(&ext.as_str()) && ext != ".tar" && ext != ".7z";
    let Some(text) = readable.then(|| read_text(&raw.path)).flatten() else { return Value::Object(f) };
    f.insert("lines".into(), (text.matches('\n').count() + usize::from(!(text.is_empty() || text.ends_with('\n')))).into());
    let info = match ext.as_str() {
        ".py" => parse::parse_python(&text),
        ".js" | ".mjs" | ".cjs" | ".jsx" | ".ts" | ".tsx" | ".vue" | ".svelte" => parse::parse_js(&text),
        ".ps1" | ".psm1" | ".sh" | ".bash" | ".bat" | ".cmd" => parse::parse_shellish(&text, &ext),
        ".sql" => parse::parse_sql(&text),
        ".md" | ".mdx" | ".rst" => parse::parse_markdown(&text),
        ".json" => parse::parse_json_shape(&text),
        ".csv" | ".tsv" => parse::parse_csv_shape(&text),
        ".html" | ".htm" => parse::parse_html_title(&text),
        _ => Map::new(),
    };
    for (k, v) in info {
        if keep(&v) {
            f.insert(k, v);
        }
    }
    if matches!(kind, "code" | "config" | "doc") {
        let urls: Vec<&str> = URL_RE.find_iter(&text).map(|m| m.as_str()).collect();
        let mut signal = urls.join("\n");
        let mut taken = 0;
        for line in text.lines() {
            if taken >= 400 {
                break;
            }
            if SIGNAL_LINE.is_match(line) {
                signal.push('\n');
                signal.push_str(line);
                taken += 1;
            }
        }
        let mut svcs: Vec<&str> = vec![];
        if kind == "code" {
            svcs = SERVICES.0.matches(&signal).into_iter().map(|i| SERVICES.1[i]).collect();
        } else if kind == "doc" {
            let hit: HashSet<usize> = urls.iter().flat_map(|u| SERVICES.0.matches(u).into_iter()).collect();
            svcs = hit.into_iter().map(|i| SERVICES.1[i]).collect();
        }
        svcs.sort();
        svcs.dedup();
        if !svcs.is_empty() {
            f.insert("services".into(), json!(svcs));
        }
        if kind == "code" {
            let hosts: std::collections::BTreeSet<&str> = urls.iter().map(|u| u.trim_start_matches("https://").trim_start_matches("http://").split('/').next().unwrap_or("")).collect();
            if !hosts.is_empty() {
                f.insert("hosts".into(), json!(hosts.into_iter().take(20).collect::<Vec<_>>()));
            }
            let env: std::collections::BTreeSet<&str> = ENV_RE.captures_iter(&text).filter_map(|c| c.get(1)).map(|m| m.as_str()).collect();
            if !env.is_empty() {
                f.insert("env".into(), json!(env.into_iter().take(30).collect::<Vec<_>>()));
            }
        }
        let todos = TODO_RE.find_iter(&text).count();
        if todos > 0 {
            f.insert("todos".into(), todos.into());
        }
        let mut secrets: Vec<Value> = vec![];
        if SECRET_SET.is_match(&text) {
            for (i, line) in text.lines().enumerate() {
                if SECRET_PATTERNS.iter().any(|rx| rx.is_match(line)) && !line.contains("environ") && !line.contains("getenv") && !line.contains("process.env") {
                    secrets.push(json!({ "line": i + 1, "hint": trunc(&mask(line.trim()), 80) }));
                    if secrets.len() > 5 {
                        break;
                    }
                }
            }
        }
        if !secrets.is_empty() {
            f.insert("secrets".into(), secrets.into());
        }
        // File names a script mentions (it runs them or reads/writes them); resolved to edges later.
        if kind == "code" {
            let m: std::collections::BTreeSet<String> = MENTION_RE.captures_iter(&text).map(|c| c[1].to_string()).collect();
            if !m.is_empty() {
                f.insert("mentions".into(), json!(m));
            }
        }
    }
    Value::Object(f)
}

// ------------------------------------------------------------------ edges
fn normpath(p: &str) -> String {
    let mut out: Vec<&str> = vec![];
    let unified = p.replace('\\', "/");
    for part in unified.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if out.last().is_some_and(|l| *l != "..") {
                    out.pop();
                } else {
                    out.push("..");
                }
            }
            x => out.push(x),
        }
    }
    out.join("/")
}

fn join_path(parts: &[&str]) -> String {
    parts.iter().filter(|x| !x.is_empty()).copied().collect::<Vec<_>>().join("/")
}

fn str_of<'a>(f: &'a Value, k: &str) -> &'a str {
    f.get(k).and_then(Value::as_str).unwrap_or("")
}

fn resolve_edges(files: &[Value]) -> Vec<Value> {
    let by_path: HashMap<&str, &Value> = files.iter().map(|f| (str_of(f, "path"), f)).collect();
    let mut by_name: HashMap<String, Vec<&str>> = HashMap::new();
    for f in files {
        by_name.entry(str_of(f, "name").to_lowercase()).or_default().push(str_of(f, "path"));
    }
    let mut edges = vec![];
    let mut seen: HashSet<(String, String, &'static str)> = HashSet::new();
    let mut add = |a: &str, b: &str, kind: &'static str, detail: &str| {
        if a == b || !by_path.contains_key(b) || !seen.insert((a.into(), b.into(), kind)) {
            return;
        }
        let mut e = json!({ "from": a, "to": b, "kind": kind });
        if !detail.is_empty() {
            e["detail"] = detail.into();
        }
        edges.push(e);
    };
    for f in files {
        let (src, d, ext) = (str_of(f, "path"), str_of(f, "dir"), str_of(f, "ext"));
        for imp in f.get("imports").and_then(Value::as_array).into_iter().flatten() {
            let module = str_of(imp, "module");
            if ext == ".py" {
                let level = imp.get("level").and_then(Value::as_u64).unwrap_or(0) as usize;
                let mut base = d.to_string();
                if level > 0 {
                    let parts: Vec<&str> = if d.is_empty() { vec![] } else { d.split('/').collect() };
                    let keep_n = if level > 1 { parts.len().saturating_sub(level - 1) } else { parts.len() };
                    base = parts[..keep_n].join("/");
                }
                let modpath = module.replace('.', "/");
                let names: Vec<&str> = match imp.get("names").and_then(Value::as_array) {
                    Some(n) if !n.is_empty() => n.iter().filter_map(Value::as_str).collect(),
                    _ => vec![""],
                };
                let bases: Vec<&str> = if level > 0 { vec![base.as_str()] } else { vec![d, ""] };
                let mut cands = vec![];
                for nm in &names {
                    for b in &bases {
                        let stem = join_path(&[b, &modpath, nm]);
                        let stem2 = join_path(&[b, &modpath]);
                        cands.extend([format!("{stem}.py"), format!("{stem}/__init__.py"), format!("{stem2}.py"), format!("{stem2}/__init__.py")]);
                    }
                }
                if let Some(c) = cands.iter().find(|c| by_path.contains_key(c.as_str())) {
                    add(src, c, "imports", module);
                } else {
                    let leaf = module.rsplit('.').next().unwrap_or("").to_lowercase();
                    if let Some([only]) = by_name.get(&format!("{leaf}.py")).map(Vec::as_slice) {
                        add(src, only, "imports", module);
                    }
                }
            } else if module.starts_with('.') {
                let target = normpath(&format!("{d}/{module}"));
                let exts = ["", ".js", ".ts", ".tsx", ".jsx", ".mjs", ".cjs", "/index.js", "/index.ts", "/index.tsx"];
                if let Some(c) = exts.iter().map(|e| format!("{target}{e}")).find(|c| by_path.contains_key(c.as_str())) {
                    add(src, &c, "imports", module);
                }
            }
        }
        if str_of(f, "kind") == "doc" {
            for link in f.get("links").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
                let link = link.split('#').next().unwrap_or("").trim();
                if link.is_empty() || link.starts_with("http") || link.starts_with("mailto") {
                    continue;
                }
                let target = normpath(&format!("{d}/{link}"));
                if by_path.contains_key(target.as_str()) {
                    add(src, &target, "documents", "");
                } else if let Some([only]) = by_name.get(&link.replace('\\', "/").rsplit('/').next().unwrap_or("").to_lowercase()).map(Vec::as_slice) {
                    add(src, only, "documents", "");
                }
            }
        }
        if str_of(f, "kind") == "code" {
            for m in f.get("mentions").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
                let Some(hits) = by_name.get(m.trim().to_lowercase().as_str()) else { continue };
                let tgt = hits.iter().min_by_key(|h| (!h.starts_with(d), h.len())).copied().unwrap_or("");
                let kind = match by_path.get(tgt).map_or("", |t| str_of(t, "kind")) {
                    "code" => "runs",
                    "data" | "config" | "media" => "reads/writes",
                    _ => "mentions",
                };
                add(src, tgt, kind, "");
            }
        }
    }
    edges
}

// ----------------------------------------------------------------- health
pub fn human(n: f64) -> String {
    let mut n = n;
    for unit in ["B", "KB", "MB", "GB", "TB"] {
        if n < 1024.0 || unit == "TB" {
            return if unit == "B" { format!("{n:.0} {unit}") } else { format!("{n:.1} {unit}") };
        }
        n /= 1024.0;
    }
    n.to_string()
}

static VERSIONED_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:[_\-. ](?:v\d+|old|backup|bak|copy|kopie|final|final\d*|tmp|temp|alt|neu|new|draft|test\d*)\b)|\(\d+\)|\bcopy of\b|~$|\.orig$|\.bak$").expect("static")
});
static ARCHIVE_DIR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)(^|/)(archive|old|backup|deprecated|superseded|_old)(/|$)").expect("static"));
static UNUSED_SKIP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)(test|spec|config|setup|conftest|__init__|main|index|app|action)").expect("static"));

fn stem_of(path: &str) -> &str {
    let name = path.rsplit('/').next().unwrap_or(path);
    match name.rfind('.') {
        Some(i) if i > 0 && i + 1 < name.len() => &name[..i],
        _ => name,
    }
}

fn compute_health(files: &mut [Value], bundles: &[Value], edges: &[Value]) -> Vec<Value> {
    let newest = files.iter().filter_map(|f| f["modified"].as_u64()).max().unwrap_or(0);
    let mut inbound: HashMap<&str, u64> = HashMap::new();
    let mut outbound: HashMap<&str, u64> = HashMap::new();
    for e in edges {
        *inbound.entry(str_of(e, "to")).or_default() += 1;
        *outbound.entry(str_of(e, "from")).or_default() += 1;
    }
    let mut by_hash: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for f in files.iter() {
        if let Some(h) = f.get("hash").and_then(Value::as_str) {
            if f["size"].as_u64().unwrap_or(0) > 64 {
                by_hash.entry(h).or_default().push(str_of(f, "path"));
            }
        }
    }
    let mut sizes: Vec<u64> = files.iter().filter_map(|f| f["size"].as_u64()).collect();
    sizes.sort_unstable();
    let p95 = sizes.get((sizes.len() as f64 * 0.95) as usize).copied().unwrap_or(0);
    let mut signals: Vec<Value> = vec![];
    let mut sig = |kind: &str, path: &str, detail: String, weight: u64| signals.push(json!({ "kind": kind, "path": path, "detail": detail, "weight": weight }));
    let mut dup_paths: HashSet<String> = HashSet::new();
    let size_of: HashMap<&str, u64> = files.iter().map(|f| (str_of(f, "path"), f["size"].as_u64().unwrap_or(0))).collect();
    let mut dup_signals = vec![];
    for paths in by_hash.values().filter(|p| p.len() > 1) {
        dup_paths.extend(paths.iter().map(|p| p.to_string()));
        let size = size_of.get(paths[0]).copied().unwrap_or(0);
        dup_signals.push(json!({ "kind": "duplicate", "path": paths[0], "paths": paths, "weight": 2,
            "detail": format!("{} identical copies, {} could go", paths.len(), human((size * (paths.len() as u64 - 1)) as f64)) }));
    }
    let mut per_file: Vec<(Vec<&'static str>, u64, u64)> = Vec::with_capacity(files.len());
    for f in files.iter() {
        let p = str_of(f, "path");
        let (kind, size, modified) = (str_of(f, "kind"), f["size"].as_u64().unwrap_or(0), f["modified"].as_u64().unwrap_or(0));
        let lines = f.get("lines").and_then(Value::as_u64).unwrap_or(0);
        let mut flags: Vec<&'static str> = vec![];
        if size >= 1_000_000.max(p95) && kind != "media" {
            flags.push("large");
            sig("large", p, format!("{}, in the top 5% of this project", human(size as f64)), 2);
        } else if kind == "media" && size > 20_000_000 {
            flags.push("large");
            sig("large", p, format!("{} media file", human(size as f64)), 1);
        }
        if kind == "code" && lines > 800 {
            flags.push("long");
            sig("long", p, format!("{} lines in one file, hard to change safely", parse::thousands(lines as usize)), 2);
        }
        let age_days = newest.saturating_sub(modified) as f64 / 86400.0;
        if age_days > 120.0 && matches!(kind, "code" | "doc" | "config") {
            flags.push("stale");
            sig("stale", p, format!("Untouched for {} days while the rest of the project moved on", age_days as u64), 1);
        }
        let stem = format!("{}{}", stem_of(p), if p.ends_with('~') { "~" } else { "" });
        if VERSIONED_RE.is_match(&stem) || ARCHIVE_DIR.is_match(p) {
            flags.push("versioned");
            sig("versioned", p, "Name or folder suggests an old copy, backup or variant".into(), 1);
        }
        let entry = f.get("entry").and_then(Value::as_bool).unwrap_or(false);
        if kind == "code" && matches!(str_of(f, "ext"), ".py" | ".js" | ".ts" | ".mjs") && inbound.get(p).copied().unwrap_or(0) == 0 && !entry && !UNUSED_SKIP.is_match(str_of(f, "name")) {
            flags.push("unused");
            sig("unused", p, "Nothing in the project imports or runs it, and it has no main entry point".into(), 1);
        }
        if size == 0 {
            flags.push("empty");
            sig("empty", p, "Empty file".into(), 1);
        }
        if let Some(first) = f.get("secrets").and_then(Value::as_array).and_then(|s| s.first()) {
            flags.push("secret");
            sig("secret", p, format!("Looks like a hard-coded credential on line {}", first["line"]), 3);
        }
        for s in f.get("symbols").and_then(Value::as_array).into_iter().flatten() {
            if str_of(s, "kind") != "class" && s["lines"].as_u64().unwrap_or(0) > 120 {
                sig("long-function", p, format!("{}() is {} lines long", str_of(s, "name"), s["lines"]), 1);
            }
        }
        let todos = f.get("todos").and_then(Value::as_u64).unwrap_or(0);
        if todos >= 3 {
            sig("todos", p, format!("{todos} TODO/FIXME notes left in the code"), 1);
        }
        if dup_paths.contains(p) {
            flags.push("duplicate");
        }
        flags.sort_unstable();
        flags.dedup();
        per_file.push((flags, inbound.get(p).copied().unwrap_or(0), outbound.get(p).copied().unwrap_or(0)));
    }
    for b in bundles {
        if b["size"].as_u64().unwrap_or(0) > 200_000_000 {
            sig("heavy-bundle", str_of(b, "path"), format!("{}: {} files, {}", str_of(b, "reason"), parse::thousands(b["files"].as_u64().unwrap_or(0) as usize), human(b["size"].as_u64().unwrap_or(0) as f64)), 2);
        }
    }
    dup_signals.append(&mut signals);
    for (f, (flags, i, o)) in files.iter_mut().zip(per_file) {
        f["flags"] = json!(flags);
        f["in"] = i.into();
        f["out"] = o.into();
    }
    dup_signals
}

fn todo_list(files: &[Value], limit: usize) -> Vec<String> {
    let mut v: Vec<(f64, &Value)> = files
        .iter()
        .filter(|f| matches!(str_of(f, "kind"), "code" | "doc" | "config"))
        .map(|f| {
            let mut s = f["in"].as_f64().unwrap_or(0.0) * 3.0 + f["out"].as_f64().unwrap_or(0.0) + f.get("symbols").and_then(Value::as_array).map_or(0, Vec::len) as f64 * 0.5;
            if f.get("entry").and_then(Value::as_bool).unwrap_or(false) {
                s += 4.0;
            }
            if matches!(str_of(f, "name").to_lowercase().as_str(), "readme.md" | "rules.md" | "claude.md" | "skill.md") {
                s += 3.0;
            }
            if f.get("services").is_some() {
                s += 2.0;
            }
            if f["flags"].as_array().is_some_and(|a| a.iter().any(|x| x == "versioned")) {
                s -= 3.0;
            }
            if str_of(f, "kind") == "config" {
                s -= 2.0;
            }
            (s, f)
        })
        .collect();
    v.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    v.into_iter().take(limit).map(|(_, f)| str_of(f, "path").to_string()).collect()
}

// ------------------------------------------------------------------- scan
/// What a scan did, for logs and the progress line.
#[derive(Debug, Default, Clone)]
pub struct ScanInfo {
    pub reused: usize,
    pub parsed: usize,
    pub hashed: usize,
}

/// Scan `root`. `prev` is the earlier scan.json: a file with the same path, size and mtime is reused
/// as it was (the expensive read + parse is skipped); everything derived (edges, health) is recomputed.
pub fn scan(root: &Path, prev: Option<&Value>) -> Result<(Value, ScanInfo), String> {
    if !root.is_dir() {
        return Err(format!("not a folder: {}", root.display()));
    }
    let prev_ok = prev.filter(|p| p["scanner"].as_u64() == Some(SCANNER_VERSION));
    let prev_files: HashMap<&str, &Value> = prev_ok.and_then(|p| p["files"].as_array()).into_iter().flatten().map(|f| (str_of(f, "path"), f)).collect();
    let (raw, raw_bundles) = walk(root);
    let reused = AtomicUsize::new(0);
    let mut files = par_map(&raw, |r| {
        if let Some(old) = prev_files.get(r.rel.as_str()) {
            if old["size"].as_u64() == Some(r.size) && old["modified"].as_u64() == Some(r.modified) {
                reused.fetch_add(1, Ordering::Relaxed);
                return (*old).clone();
            }
        }
        scan_file(r)
    });
    let mut info = ScanInfo { reused: reused.load(Ordering::Relaxed), ..Default::default() };
    info.parsed = files.len() - info.reused;
    // Hash only files that share a size with another (an identical copy needs the same size); reuse old hashes.
    let mut by_size: HashMap<u64, Vec<usize>> = HashMap::new();
    for (i, f) in files.iter().enumerate() {
        let s = f["size"].as_u64().unwrap_or(0);
        if s > 64 && s <= HASH_LIMIT && f["kind"] != "secret" {
            by_size.entry(s).or_default().push(i);
        }
    }
    let todo: Vec<usize> = by_size.values().filter(|v| v.len() > 1).flatten().copied().filter(|&i| files[i].get("hash").is_none()).collect();
    let hashes = par_map(&todo, |&i| file_hash(&raw[i].path));
    info.hashed = hashes.len();
    for (i, h) in todo.iter().zip(hashes) {
        if let Some(h) = h {
            files[*i]["hash"] = h.into();
        }
    }
    // A reused entry's hash only stays if its size still collides; drop stale ones so health is exact.
    let colliding: HashSet<usize> = by_size.values().filter(|v| v.len() > 1).flatten().copied().collect();
    for (i, f) in files.iter_mut().enumerate() {
        if !colliding.contains(&i) {
            if let Some(o) = f.as_object_mut() {
                o.remove("hash");
            }
        }
    }
    let prev_bundles: HashMap<&str, &Value> = prev_ok.and_then(|p| p["bundles"].as_array()).into_iter().flatten().map(|b| (str_of(b, "path"), b)).collect();
    let bundles: Vec<Value> = raw_bundles
        .iter()
        .map(|b| {
            let top_mtime = std::fs::metadata(&b.path).map_or(0, |m| mtime_secs(&m));
            if let Some(old) = prev_bundles.get(b.rel.as_str()) {
                if old["top"].as_u64() == Some(top_mtime) && str_of(old, "reason") == b.reason {
                    return (*old).clone();
                }
            }
            let (count, size, newest, exts) = dir_stats(&b.path);
            let mut e: Vec<(String, u64)> = exts.into_iter().collect();
            e.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
            json!({ "path": b.rel, "reason": b.reason, "files": count, "size": size, "modified": newest, "top": top_mtime,
                "exts": e.into_iter().take(6).collect::<BTreeMap<_, _>>() })
        })
        .collect();
    let edges = resolve_edges(&files);
    let health = compute_health(&mut files, &bundles, &edges);
    let total_size: u64 = files.iter().map(|f| f["size"].as_u64().unwrap_or(0)).sum::<u64>() + bundles.iter().map(|b| b["size"].as_u64().unwrap_or(0)).sum::<u64>();
    let mut by_kind: BTreeMap<&str, u64> = BTreeMap::new();
    for f in &files {
        *by_kind.entry(str_of(f, "kind")).or_default() += 1;
    }
    let code_lines: u64 = files.iter().filter(|f| f["kind"] == "code").map(|f| f.get("lines").and_then(Value::as_u64).unwrap_or(0)).sum();
    let todo = todo_list(&files, 400);
    let scanned_at = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs());
    let out = json!({
        "atlas": 1, "scanner": SCANNER_VERSION, "root": root.file_name().map_or_else(|| root.to_string_lossy().into_owned(), |n| n.to_string_lossy().into_owned()),
        "scannedAt": scanned_at,
        "stats": { "files": files.len(), "bundles": bundles.len(), "size": total_size, "codeLines": code_lines,
                   "newest": files.iter().filter_map(|f| f["modified"].as_u64()).max().unwrap_or(0), "byKind": by_kind },
        "files": files, "bundles": bundles, "edges": edges, "health": health, "todo": todo,
    });
    Ok((out, info))
}

// -------------------------------------------------------------------- run
#[derive(Debug, Clone)]
pub struct Built {
    pub index: PathBuf,
    pub scan_json: PathBuf,
    pub files: usize,
    #[allow(dead_code)]
    pub bundles: usize,
    pub edges: usize,
    pub health: usize,
    pub html_bytes: u64,
    pub reused: usize,
    pub scan_ms: u64,
    pub build_ms: u64,
}

static RUN_LOCK: Mutex<()> = Mutex::new(());

/// Scan `root` (reusing `<out>/scan.json`), then build `<out>/index.html`. `out` defaults to `<root>/.atlas`.
/// Blocking: call it from `spawn_blocking`. Builds are serialised, so two taps never scan twice at once.
pub fn run(root: &Path, out: Option<&Path>) -> Result<Built, String> {
    let _g = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let out_dir = out.map_or_else(|| root.join(".atlas"), Path::to_path_buf);
    std::fs::create_dir_all(&out_dir).map_err(|e| format!("cannot create {}: {e}", out_dir.display()))?;
    let scan_json = out_dir.join("scan.json");
    let prev: Option<Value> = std::fs::read(&scan_json).ok().and_then(|b| serde_json::from_slice(&b).ok());
    let t0 = std::time::Instant::now();
    let (data, info) = scan(root, prev.as_ref())?;
    let scan_ms = t0.elapsed().as_millis() as u64;
    std::fs::write(&scan_json, serde_json::to_vec(&data).map_err(|e| e.to_string())?).map_err(|e| format!("cannot write scan.json: {e}"))?;
    let gi = out_dir.join(".gitignore");
    if !gi.exists() {
        let _ = std::fs::write(&gi, "*\n");
    }
    let t1 = std::time::Instant::now();
    let html = build::build(data.clone(), build::load_story(&out_dir))?;
    let index = out_dir.join("index.html");
    std::fs::write(&index, &html).map_err(|e| format!("cannot write index.html: {e}"))?;
    Ok(Built {
        index,
        scan_json,
        files: data["files"].as_array().map_or(0, Vec::len),
        bundles: data["bundles"].as_array().map_or(0, Vec::len),
        edges: data["edges"].as_array().map_or(0, Vec::len),
        health: data["health"].as_array().map_or(0, Vec::len),
        html_bytes: html.len() as u64,
        reused: info.reused,
        scan_ms,
        build_ms: t1.elapsed().as_millis() as u64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("pegasus-atlas-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }
    fn put(root: &Path, rel: &str, text: &str) {
        let p = root.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }
    fn file<'a>(scan: &'a Value, path: &str) -> &'a Value {
        scan["files"].as_array().unwrap().iter().find(|f| f["path"] == path).unwrap_or_else(|| panic!("no {path}"))
    }

    fn sample(root: &Path) {
        put(root, "app/main.py", "\"\"\"Entry point.\"\"\"\nfrom .util import helper\nimport requests\n\ndef run():\n    return helper()\n\nif __name__ == '__main__':\n    run()\n");
        put(root, "app/util.py", "def helper():\n    return 'x'  # TODO\n# padding to pass the 64 byte duplicate floor padding to pass the 64 byte duplicate floor \n");
        put(root, "web/index.ts", "import { a } from './lib';\nexport function go() { return a(); }\nconst k = 'hello.csv';\n");
        put(root, "web/lib.ts", "export const a = () => 1;\n");
        put(root, "web/hello.csv", "id,name\n1,Ada\n2,Grace\n");
        put(root, "README.md", "# Demo\n\nSee [util](app/util.py).\n");
        put(root, "old/util_copy.py", "def helper():\n    return 'x'  # TODO\n# padding to pass the 64 byte duplicate floor padding to pass the 64 byte duplicate floor \n");
        put(root, "key.py", "API = \"sk-abcdefghijklmnopqrstuvwxyz\"\nmail = 'me@example.com'\n");
        put(root, ".env", "SECRET=\"sk-do-not-read-this-value-12345\"\n");
        put(root, "node_modules/dep/index.js", "module.exports = 1;\n");
        put(root, "node_modules/dep/package.json", "{}");
    }

    #[test]
    fn scan_finds_symbols_edges_services_and_health() {
        let root = tmp("scan");
        sample(&root);
        let (s, info) = scan(&root, None).unwrap();
        assert_eq!(info.reused, 0);
        let main = file(&s, "app/main.py");
        assert_eq!(main["entry"], true);
        assert_eq!(main["symbols"][0]["name"], "run");
        assert_eq!(main["services"], Value::Null, "requests is not a service");
        assert_eq!(file(&s, "web/index.ts")["symbols"][0]["name"], "go");
        let has = |from: &str, to: &str, kind: &str| s["edges"].as_array().unwrap().iter().any(|e| e["from"] == from && e["to"] == to && e["kind"] == kind);
        assert!(has("app/main.py", "app/util.py", "imports"), "{}", s["edges"]);
        assert!(has("web/index.ts", "web/lib.ts", "imports"));
        assert!(has("web/index.ts", "web/hello.csv", "reads/writes"));
        assert!(has("README.md", "app/util.py", "documents"));
        assert_eq!(file(&s, "app/util.py")["in"], 2, "the import and the README link");
        let kinds: Vec<(&str, &str)> = s["health"].as_array().unwrap().iter().map(|h| (h["kind"].as_str().unwrap(), h["path"].as_str().unwrap())).collect();
        assert!(kinds.contains(&("duplicate", "app/util.py")) || kinds.contains(&("duplicate", "old/util_copy.py")), "{kinds:?}");
        assert!(kinds.contains(&("secret", "key.py")));
        assert!(kinds.contains(&("versioned", "old/util_copy.py")));
        assert!(s["bundles"].as_array().unwrap().iter().any(|b| b["path"] == "node_modules" && b["files"] == 2), "{}", s["bundles"]);
        assert!(s["files"].as_array().unwrap().iter().all(|f| !f["path"].as_str().unwrap().starts_with("node_modules")));
        assert_eq!(file(&s, "web/hello.csv")["keys"], json!(["id", "name"]));
    }

    #[test]
    fn secrets_and_credential_files_are_never_stored() {
        let root = tmp("mask");
        sample(&root);
        let (s, _) = scan(&root, None).unwrap();
        let all = serde_json::to_string(&s).unwrap();
        assert!(!all.contains("abcdefghijklmnopqrstuvwxyz".get(6..).unwrap()), "secret value leaked");
        assert!(!all.contains("do-not-read-this"), ".env content was read");
        assert!(!all.contains("me@example.com"), "email leaked");
        let env = file(&s, ".env");
        assert_eq!((env["kind"].as_str(), env["note"].as_str()), (Some("secret"), Some("Contents never read by Atlas.")));
        assert!(env.get("lines").is_none() && env.get("secrets").is_none());
        assert!(file(&s, "key.py")["secrets"][0]["hint"].as_str().unwrap().contains("[masked]"));
    }

    #[test]
    fn rescan_reuses_unchanged_files_and_notices_edits() {
        let root = tmp("incr");
        sample(&root);
        let (first, _) = scan(&root, None).unwrap();
        let (second, info) = scan(&root, Some(&first)).unwrap();
        assert_eq!((info.reused, info.parsed), (first["files"].as_array().unwrap().len(), 0));
        let strip = |v: &Value| {
            let mut v = v.clone();
            v["scannedAt"] = 0.into();
            v
        };
        assert_eq!(strip(&first), strip(&second), "a reused scan must equal a fresh one");
        // An edit with a different size is re-read.
        put(&root, "app/util.py", "def helper():\n    return 'changed value'\n\ndef extra():\n    pass\n");
        let (third, info) = scan(&root, Some(&second)).unwrap();
        assert_eq!(info.parsed, 1);
        assert_eq!(file(&third, "app/util.py")["symbols"].as_array().unwrap().len(), 2);
        // A scan from another scanner version is not trusted.
        let mut old = first.clone();
        old["scanner"] = 0.into();
        assert_eq!(scan(&root, Some(&old)).unwrap().1.reused, 0);
    }

    #[test]
    fn run_writes_scan_and_a_standalone_index_without_touching_the_project() {
        let root = tmp("run");
        sample(&root);
        let out = tmp("run-out");
        let before: Vec<_> = std::fs::read_dir(&root).unwrap().map(|e| e.unwrap().file_name()).collect();
        let b = run(&root, Some(&out)).unwrap();
        assert!(b.html_bytes > 100_000 && b.index.exists() && b.scan_json.exists());
        let html = std::fs::read_to_string(&b.index).unwrap();
        assert!(html.contains("<title>") && !html.contains("/*__ATLAS_DATA__*/null") && !html.contains("__ATLAS_TITLE__"));
        assert!(html.contains("app/main.py"));
        assert_eq!(before.len(), std::fs::read_dir(&root).unwrap().count(), "run() with an out dir must not write into the project");
        // Second run reuses everything.
        assert_eq!(run(&root, Some(&out)).unwrap().reused, b.files);
    }

    #[test]
    #[ignore = "timing probe: ATLAS_ROOT=<folder> ATLAS_OUT=<temp dir> cargo test --release -p pegasus-host atlas_timing -- --ignored --nocapture"]
    fn atlas_timing() {
        let root = PathBuf::from(std::env::var("ATLAS_ROOT").expect("ATLAS_ROOT"));
        let out = PathBuf::from(std::env::var("ATLAS_OUT").expect("ATLAS_OUT"));
        let _ = std::fs::remove_dir_all(&out);
        let t = std::time::Instant::now();
        let first = run(&root, Some(&out)).unwrap();
        println!("first : {} ms total, scan {} ms, build {} ms, {:?}", t.elapsed().as_millis(), first.scan_ms, first.build_ms, first);
        let t = std::time::Instant::now();
        let again = run(&root, Some(&out)).unwrap();
        println!("rescan: {} ms total, scan {} ms, build {} ms, reused {}/{}", t.elapsed().as_millis(), again.scan_ms, again.build_ms, again.reused, again.files);
    }
}
