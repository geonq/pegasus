//! Per-language readers for Atlas: symbols, imports, headings, shapes. Pattern based (no compilers),
//! like the Python scanner this was ported from; the output keys are the scan.json schema.
use super::re::{Captures, Regex, RegexSet};
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::sync::LazyLock;

pub const SNIPPET_MAX_LINES: usize = 90;

fn re(p: &str) -> Regex {
    Regex::new(p).expect("static regex")
}

pub static SECRET_PATTERNS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    vec![
        re(r"(?i)(pat-(?:eu|na)\d-[0-9a-f-]{20,})"),
        re(r"(?i)(xkeysib-[0-9a-z-]{20,})"),
        re(r"(sk-[A-Za-z0-9_\-]{20,})"),
        re(r"(ghp_[A-Za-z0-9]{20,})"),
        re(r"(AKIA[0-9A-Z]{16})"),
        re(r"(xox[abpr]-[A-Za-z0-9-]{10,})"),
        re(r"(Bearer\s+[A-Za-z0-9._\-]{24,})"),
        re(r#"(?i)((?:api[_-]?key|secret|token|password|passwd|pwd)\s*[:=]\s*['"][^'"\s]{8,}['"])"#),
    ]
});
pub static SECRET_SET: LazyLock<RegexSet> = LazyLock::new(|| RegexSet::new(SECRET_PATTERNS.iter().map(|r| r.as_str())).expect("static regex set"));
static EMAIL_RE: LazyLock<Regex> = LazyLock::new(|| re(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"));

/// Secrets keep their first 6 characters, emails vanish: nothing that leaves Atlas holds a live value.
pub fn mask(text: &str) -> String {
    let mut t = text.to_string();
    if SECRET_SET.is_match(&t) {
        for rx in SECRET_PATTERNS.iter() {
            t = rx.replace_all(&t, |c: &Captures| format!("{}…[masked]", c[1].chars().take(6).collect::<String>())).into_owned();
        }
    }
    if t.contains('@') {
        t = EMAIL_RE.replace_all(&t, "<email>").into_owned();
    }
    t
}

pub fn trunc(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

fn lines_of(text: &str) -> Vec<&str> {
    text.lines().collect()
}

fn snippet(lines: &[&str], start: usize, end: usize) -> String {
    let stop = end.min(start + SNIPPET_MAX_LINES);
    mask(&lines[start.min(lines.len())..stop.min(lines.len())].join("\n"))
}

fn line_starts(text: &str) -> Vec<usize> {
    let mut v = vec![0];
    v.extend(text.bytes().enumerate().filter(|(_, b)| *b == b'\n').map(|(i, _)| i + 1));
    v
}

fn line_at(starts: &[usize], off: usize) -> usize {
    starts.partition_point(|&s| s <= off)
}

fn sorted_calls(rx: &Regex, body: &str, skip: &HashSet<&str>, own: &str) -> Vec<String> {
    let mut v: Vec<String> = rx.captures_iter(body).map(|c| c[1].to_string()).filter(|n| !skip.contains(n.as_str()) && n != own).collect::<HashSet<_>>().into_iter().collect();
    v.sort();
    v.truncate(40);
    v
}

fn clean_doc(raw: &str) -> String {
    let mut it = raw.lines();
    let first = it.next().unwrap_or("").trim().to_string();
    let rest: Vec<&str> = it.collect();
    let indent = rest.iter().filter(|l| !l.trim().is_empty()).map(|l| l.len() - l.trim_start().len()).min().unwrap_or(0);
    let mut out = vec![first];
    // `get`: Unicode whitespace in the indent can put `indent` mid-character.
    out.extend(rest.iter().map(|l| l.get(indent..).map_or_else(|| l.trim(), str::trim_end).to_string()));
    out.join("\n").trim().to_string()
}

// ------------------------------------------------------------------ python
#[derive(Clone, Copy, PartialEq)]
enum L {
    Blank,
    Stmt,
    Cont,
}

/// Which lines start a statement (not blank, comment, string body or bracket continuation).
fn classify_py(lines: &[&str]) -> Vec<L> {
    let mut out = Vec::with_capacity(lines.len());
    let mut in_str: Option<&'static str> = None;
    let mut depth: i32 = 0;
    for line in lines {
        let was_str = in_str.is_some();
        let start_depth = depth;
        let t = line.trim();
        let b = line.as_bytes();
        let mut i = 0;
        while i < b.len() {
            if let Some(d) = in_str {
                // Bytes, not `line[i..]`: inside a string `i` can land mid-character.
                if b[i..].starts_with(d.as_bytes()) {
                    in_str = None;
                    i += 3;
                } else if b[i] == b'\\' {
                    i += 2;
                } else {
                    i += 1;
                }
                continue;
            }
            match b[i] {
                b'#' => break,
                b'"' | b'\'' => {
                    let q = b[i];
                    let triple = if q == b'"' { "\"\"\"" } else { "'''" };
                    if line[i..].starts_with(triple) {
                        in_str = Some(triple);
                        i += 3;
                    } else {
                        i += 1;
                        while i < b.len() && b[i] != q {
                            i += if b[i] == b'\\' { 2 } else { 1 };
                        }
                        i += 1;
                    }
                }
                b'(' | b'[' | b'{' => {
                    depth += 1;
                    i += 1;
                }
                b')' | b']' | b'}' => {
                    depth = (depth - 1).max(0);
                    i += 1;
                }
                _ => i += 1,
            }
        }
        out.push(if was_str || start_depth > 0 {
            if t.is_empty() { L::Blank } else { L::Cont }
        } else if t.is_empty() || t.starts_with('#') {
            L::Blank
        } else {
            L::Stmt
        });
    }
    out
}

fn indent_of(line: &str) -> usize {
    line.len() - line.trim_start().len()
}

/// Last line (0-based) of the block opened at `i`: the statement lines deeper than `i`.
fn py_block_end(lines: &[&str], kinds: &[L], i: usize) -> usize {
    let base = indent_of(lines[i]);
    let mut last = i;
    for j in i + 1..lines.len() {
        match kinds[j] {
            L::Stmt if indent_of(lines[j]) <= base => break,
            L::Blank => {}
            _ => last = j,
        }
    }
    last
}

/// The header's closing line: where the opening bracket balance returns to zero and a `:` ends it.
fn py_header_end(kinds: &[L], i: usize) -> usize {
    let mut j = i;
    while j + 1 < kinds.len() && kinds[j + 1] == L::Cont {
        j += 1;
    }
    j
}

fn py_doc_at(lines: &[&str], kinds: &[L], from: usize) -> String {
    let Some(j) = (from..lines.len()).find(|&j| kinds[j] == L::Stmt) else { return String::new() };
    static OPEN: LazyLock<Regex> = LazyLock::new(|| re(r#"^[rRuUbB]{0,2}("""|'''|"|')"#));
    let t = lines[j].trim_start();
    let Some(c) = OPEN.captures(t) else { return String::new() };
    let q = c[1].to_string();
    let body_start = t.len() - OPEN.replace(t, "").len();
    let mut collected = String::new();
    let mut rest = &t[body_start..];
    let mut k = j;
    loop {
        if let Some(p) = rest.find(&q) {
            collected.push_str(&rest[..p]);
            return clean_doc(&collected);
        }
        if q.len() == 1 || k + 1 >= lines.len() {
            return String::new();
        }
        collected.push_str(rest);
        collected.push('\n');
        k += 1;
        rest = lines[k];
    }
}

static PY_DEF: LazyLock<Regex> = LazyLock::new(|| re(r"^(\s*)(async\s+def|def|class)\s+([A-Za-z_]\w*)"));
static PY_CALL: LazyLock<Regex> = LazyLock::new(|| re(r"\b([A-Za-z_]\w*)\s*\("));
static PY_BRANCH: LazyLock<Regex> = LazyLock::new(|| re(r"\b(?:if|elif|for|while|try|with|and|or)\b"));
static PY_IMPORT: LazyLock<Regex> = LazyLock::new(|| re(r"^import\s+(.+)$"));
static PY_FROM: LazyLock<Regex> = LazyLock::new(|| re(r"^from\s+(\.*)([\w.]*)\s+import\s+(.+)$"));
static PY_MAIN: LazyLock<Regex> = LazyLock::new(|| re(r"^if\s+__name__\s*(==|!=|is)"));
static PY_RUNS: LazyLock<Regex> = LazyLock::new(|| re(r#"^(?:(?:for|while|with|try)\b|[A-Za-z_][\w.]*\s*\(|[rRuUbBfF]{0,2}["'])"#));
static PY_ASSIGN_CALL: LazyLock<Regex> = LazyLock::new(|| re(r#"^[A-Za-z_][\w., \[\]'"*]*=[^=]\s*[A-Za-z_][\w.]*\s*\("#));
const PY_NOT_CALLS: [&str; 24] = [
    "def", "class", "if", "elif", "while", "for", "return", "and", "or", "not", "in", "is", "lambda", "with", "assert", "yield", "await", "except", "raise", "del", "import", "from", "else", "async",
];

pub fn parse_python(text: &str) -> Map<String, Value> {
    let lines = lines_of(text);
    let kinds = classify_py(&lines);
    let skip: HashSet<&str> = PY_NOT_CALLS.into_iter().collect();
    let mut out = Map::new();
    let mut symbols: Vec<Value> = vec![];
    let mut imports: Vec<Value> = vec![];
    let module_doc = py_doc_at(&lines, &kinds, 0);
    // The module docstring is the first statement; the "runs at import" check skips it, as the AST version did.
    let first_stmt = (0..lines.len()).find(|&j| kinds[j] == L::Stmt);
    let mut entry = false;
    let mut class_ctx: Option<(usize, Option<usize>, String)> = None; // (class line, body indent, name)
    for i in 0..lines.len() {
        if kinds[i] != L::Stmt {
            continue;
        }
        let line = lines[i];
        let ind = indent_of(line);
        let t = line.trim();
        if ind == 0 {
            class_ctx = None;
            if PY_MAIN.is_match(t) {
                entry = true;
            } else if !(module_doc.is_empty() == false && Some(i) == first_stmt) && (PY_RUNS.is_match(t) || PY_ASSIGN_CALL.is_match(t)) && !t.starts_with("def ") && !t.starts_with("class ") {
                entry = true;
            }
        } else if let Some((_, body_indent, _)) = class_ctx.as_mut() {
            if body_indent.is_none() {
                *body_indent = Some(ind);
            }
        }
        // imports anywhere (the AST walk saw nested ones too)
        if t.starts_with("import ") || t.starts_with("from ") {
            let mut logical = t.to_string();
            let mut k = i;
            while k + 1 < lines.len() && kinds[k + 1] == L::Cont {
                k += 1;
                logical.push(' ');
                logical.push_str(lines[k].trim());
            }
            let logical = logical.split('#').next().unwrap_or("").replace(['(', ')'], " ");
            let logical = logical.trim();
            if let Some(c) = PY_IMPORT.captures(logical) {
                for part in c[1].split(',') {
                    let m = part.split(" as ").next().unwrap_or("").trim();
                    if !m.is_empty() {
                        imports.push(json!({ "module": m, "level": 0 }));
                    }
                }
            } else if let Some(c) = PY_FROM.captures(logical) {
                let names: Vec<String> = c[3].split(',').map(|n| n.split(" as ").next().unwrap_or("").trim().to_string()).filter(|n| !n.is_empty()).collect();
                imports.push(json!({ "module": &c[2], "level": c[1].len(), "names": names }));
            }
        }
        let Some(d) = PY_DEF.captures(line) else { continue };
        let kind_word = d[2].split_whitespace().next_back().unwrap_or("def").to_string();
        let name = d[3].to_string();
        let is_class = d[2].starts_with("class");
        let parent: Option<String> = if ind == 0 {
            None
        } else {
            match &class_ctx {
                Some((_, Some(bi), cname)) if *bi == ind => Some(cname.clone()),
                _ => continue,
            }
        };
        if parent.is_some() && is_class {
            continue;
        }
        let end = py_block_end(&lines, &kinds, i);
        let n = end - i + 1;
        let header_end = py_header_end(&kinds, i);
        let doc = trunc(&py_doc_at(&lines, &kinds, header_end + 1), 600);
        if is_class {
            class_ctx = Some((i, None, name.clone()));
            symbols.push(json!({
                "name": name, "kind": "class", "line": i + 1, "end": end + 1, "lines": n,
                "signature": format!("class {name}"), "doc": doc, "calls": [], "branches": 0,
                "code": if n <= 30 { snippet(&lines, i, end + 1) } else { String::new() },
            }));
            continue;
        }
        // signature: text between the first "(" and its match, whitespace collapsed
        let header: String = lines[i..=header_end].join(" ");
        let sig_args = header.find('(').map(|a| {
            let mut depth = 0;
            let mut stop = header.len();
            for (k, ch) in header[a..].char_indices() {
                match ch {
                    '(' => depth += 1,
                    ')' => {
                        depth -= 1;
                        if depth == 0 {
                            stop = a + k;
                            break;
                        }
                    }
                    _ => {}
                }
            }
            header[a + 1..stop].split_whitespace().collect::<Vec<_>>().join(" ")
        });
        let body = lines[header_end + 1..=end.max(header_end)].join("\n");
        let calls = sorted_calls(&PY_CALL, &body, &skip, "");
        let branches = PY_BRANCH.find_iter(&body).count();
        symbols.push(json!({
            "name": match &parent { Some(p) => format!("{p}.{name}"), None => name.clone() },
            "kind": if parent.is_some() { "method" } else if kind_word == "def" && d[2].starts_with("async") { "async function" } else { "function" },
            "line": i + 1, "end": end + 1, "lines": n,
            "signature": format!("{name}({})", sig_args.unwrap_or_else(|| "…".into())),
            "doc": doc, "calls": calls, "branches": branches, "code": snippet(&lines, i, end + 1),
        }));
    }
    out.insert("symbols".into(), Value::Array(symbols));
    out.insert("imports".into(), Value::Array(imports));
    out.insert("entry".into(), entry.into());
    out.insert("docstring".into(), module_doc.trim().into());
    out
}

// -------------------------------------------------------------- javascript
static JS_FN: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    vec![
        re(r"(?m)^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(([^)]*)\)"),
        re(r"(?m)^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\b[^(]*)?\(([^)]*)\)\s*(?:=>|\{)"),
        re(r"(?m)^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*=>"),
        re(r"(?m)^\s*(?:export\s+)?(?:default\s+)?class\s+([A-Za-z_$][\w$]*)"),
        re(r"(?m)^\s*exports\.([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\b[^(]*)?\(([^)]*)\)"),
        re(r"(?m)^\s{2,}(?:async\s+)?([A-Za-z_$][\w$]*)\s*\(([^)]*)\)\s*\{"),
    ]
});
static JS_IMPORT: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    vec![
        re(r#"import\s+(?:[^'"]+?\s+from\s+)?['"]([^'"]+)['"]"#),
        re(r#"require\(\s*['"]([^'"]+)['"]\s*\)"#),
        re(r#"import\(\s*['"]([^'"]+)['"]\s*\)"#),
    ]
});
static JS_KEYWORDS: [&str; 12] = ["if", "for", "while", "switch", "catch", "function", "return", "else", "do", "try", "with", "constructor"];
static JS_CALL: LazyLock<Regex> = LazyLock::new(|| re(r"\b([A-Za-z_$][\w$]*)\s*\("));
static JS_BRANCH: LazyLock<Regex> = LazyLock::new(|| re(r"\b(?:if|for|while|case|catch)\b|\?\s|&&|\|\|"));
static JS_ENTRY: LazyLock<Regex> = LazyLock::new(|| re(r"exports\.main\s*=|module\.exports|#!/usr/bin/env node|process\.argv|listen\("));
static JS_BLOCK_DOC: LazyLock<Regex> = LazyLock::new(|| re(r"(?s)^\s*/\*\*?(.*?)\*/"));
static JS_LINE_DOC: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*((?://[^\n]*\n)+)"));
static DOC_PREFIX: LazyLock<Regex> = LazyLock::new(|| re(r"(?m)^\s*(?:\*|//)\s?"));
static LEAD_COMMENT: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*(//|\*|/\*)"));
static LEAD_STRIP: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*(?:/\*\*?|\*/|\*|//)\s?"));

/// (net brace change, opens any) per line with string literals and `//` comments removed.
fn brace_deltas(lines: &[&str]) -> Vec<(i32, bool)> {
    lines
        .iter()
        .map(|l| {
            let mut cleaned = String::with_capacity(l.len());
            let mut quote: Option<char> = None;
            for ch in l.chars() {
                match quote {
                    Some(q) => {
                        if ch == q {
                            quote = None;
                        }
                    }
                    None if matches!(ch, '\'' | '"' | '`') => quote = Some(ch),
                    None => cleaned.push(ch),
                }
            }
            // an unterminated quote means the "string" was an apostrophe: count that line as written
            let cleaned = if quote.is_some() { l.to_string() } else { cleaned };
            let cleaned = cleaned.split("//").next().unwrap_or("");
            let (o, c) = cleaned.bytes().fold((0, 0), |(o, c), b| (o + (b == b'{') as i32, c + (b == b'}') as i32));
            (o - c, o > 0)
        })
        .collect()
}

fn block_end(deltas: &[(i32, bool)], start: usize) -> usize {
    let (mut depth, mut seen) = (0, false);
    for i in start..deltas.len().min(start + 2000) {
        depth += deltas[i].0;
        seen |= deltas[i].1 || depth > 0;
        if seen && depth <= 0 {
            return i;
        }
        if !seen && i > start + 3 {
            return start;
        }
    }
    start
}

pub fn parse_js(text: &str) -> Map<String, Value> {
    let lines = lines_of(text);
    let deltas = brace_deltas(&lines);
    let starts = line_starts(text);
    let skip: HashSet<&str> = JS_KEYWORDS.into_iter().collect();
    let mut out = Map::new();
    if let Some(c) = JS_BLOCK_DOC.captures(text).or_else(|| JS_LINE_DOC.captures(text)) {
        out.insert("docstring".into(), trunc(DOC_PREFIX.replace_all(&c[1], "").trim(), 600).into());
    }
    let mut symbols: Vec<Value> = vec![];
    let mut used: HashSet<usize> = HashSet::new();
    for (i, rx) in JS_FN.iter().enumerate() {
        for c in rx.captures_iter(text) {
            let g = c.get(1).expect("group 1");
            let name = g.as_str();
            if skip.contains(name) {
                continue;
            }
            let line = line_at(&starts, g.start());
            if !used.insert(line) {
                continue;
            }
            let end = block_end(&deltas, line - 1) + 1;
            let n = end - line + 1;
            if i == 5 && n < 2 {
                continue;
            }
            let mut doc: Vec<String> = vec![];
            let mut j = line as isize - 2;
            while j >= 0 && LEAD_COMMENT.is_match(lines[j as usize]) {
                doc.insert(0, LEAD_STRIP.replace(lines[j as usize], "").trim().trim_end_matches("*/").trim().to_string());
                j -= 1;
            }
            let body = lines[line - 1..end.min(line - 1 + SNIPPET_MAX_LINES).min(lines.len())].join("\n");
            let args = c.get(2).map_or("", |m| m.as_str().trim());
            symbols.push(json!({
                "name": name, "kind": if i == 3 { "class" } else if i == 5 { "method" } else { "function" },
                "line": line, "end": end, "lines": n,
                "signature": if i != 3 { format!("{name}({args})") } else { format!("class {name}") },
                "doc": trunc(&doc.into_iter().filter(|d| !d.is_empty()).collect::<Vec<_>>().join(" "), 600),
                "calls": sorted_calls(&JS_CALL, &body, &skip, name),
                "branches": JS_BRANCH.find_iter(&body).count(),
                "code": mask(&body),
            }));
        }
    }
    symbols.sort_by_key(|s| s["line"].as_u64().unwrap_or(0));
    let mut imports: Vec<Value> = vec![];
    for rx in JS_IMPORT.iter() {
        imports.extend(rx.captures_iter(text).map(|c| json!({ "module": &c[1], "level": 0 })));
    }
    out.insert("symbols".into(), Value::Array(symbols));
    out.insert("imports".into(), Value::Array(imports));
    out.insert("entry".into(), JS_ENTRY.is_match(text).into());
    out
}

// ------------------------------------------------------------------- shell
static SH_LEAD: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^\s*((?:(?:#|::|REM)[^\n]*\n)+)"));
static SH_PREFIX: LazyLock<Regex> = LazyLock::new(|| re(r"(?im)^\s*(?:#!?|::|REM)\s?"));

pub fn parse_shellish(text: &str, ext: &str) -> Map<String, Value> {
    let lines = lines_of(text);
    let starts = line_starts(text);
    let rx = match ext {
        ".ps1" | ".psm1" => Some(re(r"(?im)^\s*function\s+([\w-]+)")),
        ".sh" | ".bash" => Some(re(r"(?m)^\s*(?:function\s+)?([A-Za-z_]\w*)\s*\(\)\s*\{")),
        ".bat" | ".cmd" => Some(re(r"(?m)^:([A-Za-z_]\w*)")),
        _ => None,
    };
    let deltas = brace_deltas(&lines);
    let mut symbols: Vec<Value> = vec![];
    if let Some(rx) = rx {
        for c in rx.captures_iter(text) {
            let g = c.get(1).expect("group 1");
            let line = line_at(&starts, g.start());
            let end = if matches!(ext, ".bat" | ".cmd") { lines.len().min(line + 15) } else { block_end(&deltas, line - 1) + 1 };
            symbols.push(json!({
                "name": g.as_str(), "kind": "function", "line": line, "end": end, "lines": end - line + 1,
                "signature": g.as_str(), "doc": "", "calls": [], "branches": 0, "code": snippet(&lines, line - 1, end),
            }));
        }
    }
    let mut out = Map::new();
    out.insert("symbols".into(), Value::Array(symbols));
    out.insert("imports".into(), json!([]));
    out.insert("entry".into(), true.into());
    if let Some(c) = SH_LEAD.captures(text) {
        out.insert("docstring".into(), trunc(SH_PREFIX.replace_all(&c[1], "").trim(), 600).into());
    }
    out
}

// --------------------------------------------------------------------- sql
pub fn parse_sql(text: &str) -> Map<String, Value> {
    static TABLES: LazyLock<Regex> = LazyLock::new(|| re(r#"(?i)\b(?:FROM|JOIN|INTO|UPDATE)\s+([`"\[\]\w.]+)"#));
    static LEAD: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*((?:--[^\n]*\n)+)"));
    static PREFIX: LazyLock<Regex> = LazyLock::new(|| re(r"(?m)^\s*--\s?"));
    let mut tables: Vec<String> = TABLES.captures_iter(text).map(|c| c[1].trim_matches(|ch| matches!(ch, '`' | '"' | '[' | ']')).to_string()).collect::<std::collections::BTreeSet<_>>().into_iter().collect();
    tables.retain(|t| !matches!(t.to_lowercase().as_str(), "select" | "("));
    tables.truncate(40);
    let mut out = Map::new();
    out.insert("symbols".into(), json!([]));
    out.insert("imports".into(), json!([]));
    out.insert("entry".into(), false.into());
    out.insert("tables".into(), json!(tables));
    if let Some(c) = LEAD.captures(text) {
        out.insert("docstring".into(), trunc(PREFIX.replace_all(&c[1], "").trim(), 600).into());
    }
    out
}

// ---------------------------------------------------------------- markdown
pub fn parse_markdown(text: &str) -> Map<String, Value> {
    static HEAD: LazyLock<Regex> = LazyLock::new(|| re(r"^(#{1,4})\s+(.+)"));
    static FENCE: LazyLock<Regex> = LazyLock::new(|| re(r"(?s)```.*?```"));
    static PARA: LazyLock<Regex> = LazyLock::new(|| re(r"\n\s*\n"));
    static LINKS: LazyLock<Regex> = LazyLock::new(|| re(r"\]\(([^)\s]+)\)"));
    static CODE_FILES: LazyLock<Regex> = LazyLock::new(|| re(r"`([\w./\\-]+\.[a-z]{1,5})`"));
    static WORDS: LazyLock<Regex> = LazyLock::new(|| re(r"\w+"));
    let mut heads: Vec<(usize, String, usize)> = vec![];
    let mut in_code = false;
    for (i, line) in text.lines().enumerate() {
        if line.trim().starts_with("```") {
            in_code = !in_code;
        } else if !in_code {
            if let Some(c) = HEAD.captures(line) {
                heads.push((c[1].len(), trunc(c[2].trim(), 120), i + 1));
            }
        }
    }
    let title = heads.iter().find(|h| h.0 == 1).or(heads.first()).map(|h| h.1.clone()).unwrap_or_default();
    let body = FENCE.replace_all(text, "");
    let first_para = PARA
        .split(&body)
        .map(str::trim)
        .find(|p| !p.is_empty() && !["#", "|", "-", "*", ">", "<", "!["].iter().any(|s| p.starts_with(s)))
        .map(|p| mask(&trunc(p, 500)))
        .unwrap_or_default();
    let mut links: Vec<String> = LINKS.captures_iter(text).map(|c| c[1].to_string()).collect();
    links.extend(CODE_FILES.captures_iter(text).map(|c| c[1].to_string()));
    links.truncate(200);
    let mut out = Map::new();
    out.insert("symbols".into(), json!([]));
    out.insert("imports".into(), json!([]));
    out.insert("entry".into(), false.into());
    out.insert("title".into(), title.into());
    out.insert("headings".into(), heads.into_iter().take(60).map(|h| json!({ "level": h.0, "text": h.1, "line": h.2 })).collect::<Vec<_>>().into());
    out.insert("docstring".into(), first_para.into());
    out.insert("links".into(), json!(links));
    out.insert("words".into(), WORDS.find_iter(&body).count().into());
    out
}

pub fn parse_json_shape(text: &str) -> Map<String, Value> {
    let shape = match serde_json::from_str::<Value>(text) {
        Err(_) => json!({ "shape": "invalid or partial JSON" }),
        Ok(Value::Object(o)) => json!({ "shape": format!("object with {} keys", o.len()), "keys": o.keys().take(25).collect::<Vec<_>>() }),
        Ok(Value::Array(a)) => {
            let keys: Vec<&String> = a.first().and_then(Value::as_object).map(|o| o.keys().take(20).collect()).unwrap_or_default();
            json!({ "shape": format!("list of {} items", a.len()), "keys": keys })
        }
        Ok(Value::String(_)) => json!({ "shape": "str" }),
        Ok(Value::Number(_)) => json!({ "shape": "number" }),
        Ok(Value::Bool(_)) => json!({ "shape": "bool" }),
        Ok(Value::Null) => json!({ "shape": "NoneType" }),
    };
    shape.as_object().cloned().unwrap_or_default()
}

pub fn thousands(n: usize) -> String {
    let s = n.to_string();
    let mut out = String::new();
    for (i, ch) in s.chars().enumerate() {
        if i > 0 && (s.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

pub fn parse_csv_shape(text: &str) -> Map<String, Value> {
    let first = text.split('\n').next().unwrap_or("");
    let sep = if first.matches(';').count() > first.matches(',').count() { ';' } else if first.contains('\t') { '\t' } else { ',' };
    let cols: Vec<String> = first.split(sep).map(|c| c.trim().trim_matches('"').to_string()).take(40).collect();
    let rows = text.matches('\n').count().saturating_sub(1);
    json!({ "shape": format!("table, ~{} rows", thousands(rows)), "keys": cols }).as_object().cloned().unwrap_or_default()
}

pub fn parse_html_title(text: &str) -> Map<String, Value> {
    static TITLE: LazyLock<Regex> = LazyLock::new(|| re(r"(?is)<title>(.*?)</title>"));
    let t = TITLE.captures(text).map(|c| trunc(c[1].trim(), 200)).unwrap_or_default();
    json!({ "docstring": t }).as_object().cloned().unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn python_symbols_imports_docs_and_entry() {
        let src = "\"\"\"Syncs things.\n\nMore.\"\"\"\nimport os, sys as s\nfrom .util import (a,\n    b)\nfrom .. import c\n\ndef top(x, y=2):\n    \"\"\"Adds.\"\"\"\n    if x and y:\n        return helper(x)\n    return 0\n\nclass Box:\n    \"\"\"A box.\"\"\"\n    def open(self):\n        text = \"\"\"\ndef not_a_def():\n\"\"\"\n        return text\n\nasync def later():\n    pass\n\nif __name__ == '__main__':\n    top(1)\n";
        let p = parse_python(src);
        let names: Vec<(&str, &str)> = p["symbols"].as_array().unwrap().iter().map(|s| (s["name"].as_str().unwrap(), s["kind"].as_str().unwrap())).collect();
        assert_eq!(names, [("top", "function"), ("Box", "class"), ("Box.open", "method"), ("later", "async function")]);
        let top = &p["symbols"][0];
        assert_eq!((top["line"].as_u64(), top["end"].as_u64(), top["doc"].as_str()), (Some(9), Some(13), Some("Adds.")));
        assert_eq!(top["signature"], "top(x, y=2)");
        assert_eq!(top["calls"], json!(["helper"]));
        assert_eq!(p["docstring"], "Syncs things.\n\nMore.");
        assert_eq!(p["entry"], true);
        let mods: Vec<String> = p["imports"].as_array().unwrap().iter().map(|i| format!("{}:{}", i["level"], i["module"].as_str().unwrap())).collect();
        assert_eq!(mods, ["0:os", "0:sys", "1:util", "2:"]);
        assert_eq!(p["imports"][2]["names"], json!(["a", "b"]));
    }

    #[test]
    fn python_non_ascii_inside_a_triple_quoted_string_does_not_panic() {
        let p = parse_python("x = \"\"\"\nhé \\ü — ok\n\"\"\"\n\ndef f():\n    return 1\n");
        assert_eq!(p["symbols"][0]["name"], "f");
        // A docstring indented with multi-byte whitespace (NBSP) next to an ASCII-indented line.
        assert_eq!(clean_doc("Doc.\n é\n\u{a0}x"), "Doc.\né\nx");
    }

    #[test]
    fn python_module_without_main_or_work_is_not_an_entry() {
        assert_eq!(parse_python("import os\n\ndef f():\n    return 1\n")["entry"], false);
        assert_eq!(parse_python("import os\nprint('hi')\n")["entry"], true);
    }

    #[test]
    fn js_symbols_imports_and_braces_in_strings() {
        let src = "// Helper tools\nimport fs from \"fs\";\nconst x = require('./x');\n\n/** Reads it. */\nexport async function readIt(a, b) {\n  const s = \"}}}\";\n  if (a) { return load(a); }\n  return s;\n}\n\nexport const twice = (n) => n * 2;\nclass Foo {\n  bar(z) {\n    return z;\n    //\n  }\n}\n";
        let p = parse_js(src);
        let s = p["symbols"].as_array().unwrap();
        let by = |n: &str| s.iter().find(|x| x["name"] == n).unwrap().clone();
        assert_eq!((by("readIt")["line"].as_u64(), by("readIt")["end"].as_u64()), (Some(6), Some(10)));
        assert_eq!(by("readIt")["doc"], "Reads it.");
        assert_eq!(by("readIt")["calls"], json!(["load"]));
        assert_eq!(by("twice")["kind"], "function");
        assert_eq!(by("Foo")["kind"], "class");
        assert_eq!(by("bar")["kind"], "method");
        let mods: Vec<&str> = p["imports"].as_array().unwrap().iter().map(|i| i["module"].as_str().unwrap()).collect();
        assert_eq!(mods, ["fs", "./x"]);
    }

    #[test]
    fn mask_hides_secret_values_and_emails() {
        let m = mask("key = \"sk-abcdefghijklmnopqrstuvwxyz\" mail me@example.com ghp_abcdefghijklmnopqrstuv");
        assert!(!m.contains("klmnop") && !m.contains("me@example.com"), "{m}");
        assert!(m.contains("sk-abc…[masked]") && m.contains("<email>") && m.contains("ghp_ab…[masked]"), "{m}");
    }

    #[test]
    fn markdown_csv_and_sql_shapes() {
        let md = parse_markdown("# Title\n\nFirst paragraph [x](./a.md).\n\n```\n# not a heading\n```\n## Two\n");
        assert_eq!(md["title"], "Title");
        assert_eq!(md["headings"].as_array().unwrap().len(), 2);
        assert_eq!(md["links"], json!(["./a.md"]));
        assert_eq!(parse_csv_shape("a;b;c\n1;2;3\n4;5;6\n")["keys"], json!(["a", "b", "c"]));
        assert_eq!(parse_sql("-- notes\nselect * from `t1` join t2 on 1")["tables"], json!(["t1", "t2"]));
    }
}
