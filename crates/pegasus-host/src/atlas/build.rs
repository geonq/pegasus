//! Atlas builder: scan data + optional `story.json` (and `story/*.json`) -> one offline index.html.
use super::{parse::trunc, str_of};
use super::re::{self as regex, Regex};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::LazyLock;

/// The viewer. A fixed template with two placeholders: the title and the data.
const TEMPLATE: &str = include_str!("../../assets/atlas-template.html");

fn deep_merge(a: Value, b: Value) -> Value {
    match (a, b) {
        (Value::Object(mut x), Value::Object(y)) => {
            for (k, v) in y {
                let merged = match x.remove(&k) {
                    Some(old) => deep_merge(old, v),
                    None => v,
                };
                x.insert(k, merged);
            }
            Value::Object(x)
        }
        (Value::Array(mut x), Value::Array(y)) => {
            x.extend(y);
            Value::Array(x)
        }
        (_, b) => b,
    }
}

/// `story.json` and `story/*.json` (sorted) merged; an invalid file is skipped.
pub fn load_story(atlas: &Path) -> (Value, f64) {
    let mut files = vec![atlas.join("story.json")];
    if let Ok(rd) = std::fs::read_dir(atlas.join("story")) {
        let mut v: Vec<_> = rd.flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|e| e == "json")).collect();
        v.sort();
        files.extend(v);
    }
    let mut story = Value::Object(Map::new());
    let mut newest = 0.0f64;
    for f in files {
        let Ok(md) = std::fs::metadata(&f) else { continue };
        newest = newest.max(md.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0.0, |d| d.as_secs_f64()));
        if let Some(v) = std::fs::read(&f).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).filter(Value::is_object) {
            story = deep_merge(story, v);
        }
    }
    (story, newest)
}

fn first_sentence(text: &str, limit: usize) -> String {
    static WS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s+").expect("static"));
    static MD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[*_`#>]+").expect("static"));
    static SENT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(.+?[.!?])(?:\s|$)").expect("static"));
    let t = WS.replace_all(text, " ");
    let t = MD.replace_all(t.trim(), "");
    let s = SENT.captures(&t).map_or_else(|| t.to_string(), |c| c[1].to_string());
    if s.chars().count() > limit { format!("{}…", trunc(&s, limit - 1)) } else { s }
}

fn kind_word(k: &str) -> &'static str {
    match k {
        "code" => "Code",
        "doc" => "Document",
        "config" => "Settings file",
        "data" => "Data file",
        "media" => "Media file",
        "binary" => "Compiled program",
        "secret" => "Secrets or local settings",
        _ => "File",
    }
}

fn auto_what(f: &Value) -> String {
    let doc = str_of(f, "docstring");
    if !doc.is_empty() {
        return first_sentence(doc, 180);
    }
    if !str_of(f, "title").is_empty() {
        return format!("Document: {}", str_of(f, "title"));
    }
    let keys: Vec<&str> = f.get("keys").and_then(Value::as_array).map(|k| k.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
    if str_of(f, "kind") == "data" && !keys.is_empty() {
        return format!("{} ({}) with columns {}", str_of(f, "type"), f.get("shape").and_then(Value::as_str).unwrap_or("table"), keys.iter().take(5).copied().collect::<Vec<_>>().join(", "));
    }
    if str_of(f, "kind") == "config" && !str_of(f, "shape").is_empty() {
        return format!("{} settings, {}", str_of(f, "type"), str_of(f, "shape"));
    }
    if let Some(sy) = f.get("symbols").and_then(Value::as_array).filter(|s| !s.is_empty()) {
        let names: Vec<&str> = sy.iter().filter(|s| str_of(s, "kind") != "method").filter_map(|s| s["name"].as_str()).take(3).collect();
        return format!("{} with {} functions, e.g. {}", str_of(f, "type"), sy.len(), names.join(", "));
    }
    if str_of(f, "type") != "File" { str_of(f, "type").to_string() } else { kind_word(str_of(f, "kind")).to_string() }
}

/// Python's `fnmatch` for the characters a story path uses: `*`, `?`, `[seq]`.
fn fnmatch(pat: &str, name: &str) -> bool {
    let mut rx = String::from("(?s)^");
    let mut it = pat.chars().peekable();
    while let Some(c) = it.next() {
        match c {
            '*' => rx.push_str(".*"),
            '?' => rx.push('.'),
            '[' => {
                let mut cls = String::new();
                let mut closed = false;
                for n in it.by_ref() {
                    if n == ']' && !cls.is_empty() {
                        closed = true;
                        break;
                    }
                    cls.push(n);
                }
                if closed {
                    rx.push('[');
                    rx.push_str(&cls.replacen('!', "^", 1).replace('\\', "\\\\"));
                    rx.push(']');
                } else {
                    rx.push_str("\\[");
                    rx.push_str(&regex::escape(&cls));
                }
            }
            c => rx.push_str(&regex::escape(&c.to_string())),
        }
    }
    rx.push('$');
    Regex::new(&rx).is_ok_and(|r| r.is_match(name))
}

fn matches(path: &str, patterns: &[String]) -> bool {
    patterns.iter().any(|p| {
        let p = p.trim_end_matches('/');
        fnmatch(p, path) || path == p || path.starts_with(&format!("{p}/")) || fnmatch(&format!("{p}/*"), path)
    })
}

fn slug(s: &str) -> String {
    static NON: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[^a-z0-9]+").expect("static"));
    let t = NON.replace_all(&s.to_lowercase(), "-").trim_matches('-').to_string();
    if t.is_empty() { "area".into() } else { t }
}

fn sorted_counts(it: impl Iterator<Item = String>) -> Vec<(String, u64)> {
    let mut m: BTreeMap<String, u64> = BTreeMap::new();
    for k in it {
        *m.entry(k).or_default() += 1;
    }
    let mut v: Vec<_> = m.into_iter().collect();
    v.sort_by(|a, b| b.1.cmp(&a.1));
    v
}

pub fn build(scan: Value, story: (Value, f64)) -> Result<String, String> {
    let (story, story_mtime) = story;
    let has_story = story.as_object().is_some_and(|o| !o.is_empty());
    let mut files: Vec<Value> = scan["files"].as_array().cloned().ok_or("scan has no files")?;
    let mut bundles: Vec<Value> = scan["bundles"].as_array().cloned().unwrap_or_default();
    let by_path: HashMap<String, usize> = files.iter().enumerate().map(|(i, f)| (str_of(f, "path").to_string(), i)).collect();

    // ---- areas: the story's, else the biggest top-level folders
    let mut areas: Vec<Value> = story.get("areas").and_then(Value::as_array).cloned().unwrap_or_default();
    if areas.is_empty() {
        let tops = sorted_counts(files.iter().map(|f| str_of(f, "path").split_once('/').map_or(String::new(), |(a, _)| a.to_string())));
        areas = tops
            .into_iter()
            .take(7)
            .filter(|(t, _)| !t.is_empty())
            .map(|(t, _)| json!({ "id": slug(&t), "name": t, "summary": format!("Everything in the {t} folder."), "paths": [t] }))
            .collect();
    }
    for a in areas.iter_mut() {
        if a.get("id").is_none() {
            a["id"] = slug(str_of(a, "name")).into();
        }
        if a.get("paths").is_none() {
            a["paths"] = json!([]);
        }
        a["files"] = json!([]);
    }
    let paths_of = |a: &Value| -> Vec<String> { a["paths"].as_array().map(|p| p.iter().filter_map(Value::as_str).map(String::from).collect()).unwrap_or_default() };
    let area_paths: Vec<Vec<String>> = areas.iter().map(paths_of).collect();
    let mut rest_files: Vec<String> = vec![];
    for f in files.iter_mut() {
        let p = str_of(f, "path").to_string();
        let hit = area_paths.iter().position(|pp| matches(&p, pp));
        match hit {
            Some(i) => {
                f["area"] = areas[i]["id"].clone();
                areas[i]["files"].as_array_mut().expect("files array").push(p.into());
            }
            None => {
                f["area"] = "everything-else".into();
                rest_files.push(p);
            }
        }
    }
    for b in bundles.iter_mut() {
        let bp = str_of(b, "path").to_string();
        b["area"] = area_paths.iter().position(|pp| matches(&bp, pp)).map_or_else(|| "everything-else".into(), |i| areas[i]["id"].clone());
    }
    if !rest_files.is_empty() {
        areas.push(json!({ "id": "everything-else", "name": "Everything else", "paths": [],
            "summary": "Loose files that don't belong to one of the parts above.", "files": rest_files, "status": "reference", "auto": true }));
    }
    for a in areas.iter_mut() {
        let id = str_of(a, "id").to_string();
        let fs: Vec<&Value> = a["files"].as_array().into_iter().flatten().filter_map(Value::as_str).filter_map(|p| by_path.get(p)).map(|&i| &files[i]).collect();
        let bs: Vec<&Value> = bundles.iter().filter(|b| str_of(b, "area") == id).collect();
        let count = fs.len() as u64 + bs.iter().map(|b| b["files"].as_u64().unwrap_or(0)).sum::<u64>();
        let size = fs.iter().map(|f| f["size"].as_u64().unwrap_or(0)).sum::<u64>() + bs.iter().map(|b| b["size"].as_u64().unwrap_or(0)).sum::<u64>();
        let code_lines: u64 = fs.iter().filter(|f| f["kind"] == "code").map(|f| f.get("lines").and_then(Value::as_u64).unwrap_or(0)).sum();
        let modified = fs.iter().map(|f| f["modified"].as_u64().unwrap_or(0)).chain(bs.iter().map(|b| b["modified"].as_u64().unwrap_or(0))).max().unwrap_or(0);
        let kinds: BTreeMap<String, u64> = sorted_counts(fs.iter().map(|f| str_of(f, "kind").to_string())).into_iter().collect();
        let svc = sorted_counts(fs.iter().flat_map(|f| f.get("services").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(String::from)));
        let flags: BTreeMap<String, u64> = sorted_counts(fs.iter().flat_map(|f| f.get("flags").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(String::from))).into_iter().collect();
        a["count"] = count.into();
        a["size"] = size.into();
        a["codeLines"] = code_lines.into();
        a["modified"] = modified.into();
        a["kinds"] = json!(kinds);
        a["services"] = json!(svc.into_iter().take(8).map(|(s, _)| s).collect::<Vec<_>>());
        a["flags"] = json!(flags);
    }

    // ---- file-level story
    let fstory = story.get("files").cloned().unwrap_or(Value::Null);
    let fnstory = story.get("functions").cloned().unwrap_or(Value::Null);
    for f in files.iter_mut() {
        let path = str_of(f, "path").to_string();
        let s = match fstory.get(&path) {
            Some(Value::String(w)) => json!({ "what": w }),
            Some(v) => v.clone(),
            None => Value::Null,
        };
        let what = s.get("what").and_then(Value::as_str).filter(|w| !w.is_empty()).map(String::from);
        let described = what.is_some();
        f["what"] = what.unwrap_or_else(|| auto_what(f)).into();
        f["described"] = described.into();
        if described && story_mtime > 0.0 && f["modified"].as_f64().unwrap_or(0.0) > story_mtime + 60.0 {
            f["storyStale"] = true.into();
        }
        for k in ["status", "note", "why"] {
            if let Some(v) = s.get(k).filter(|v| !v.is_null() && v.as_str() != Some("")) {
                f[k] = v.clone();
            }
        }
        if let Some(symbols) = f.get_mut("symbols").and_then(Value::as_array_mut) {
            for sym in symbols.iter_mut() {
                let name = str_of(sym, "name").to_string();
                let leaf = name.rsplit('.').next().unwrap_or("");
                let hit = fnstory.get(format!("{path}::{name}")).or_else(|| fnstory.get(format!("{path}::{leaf}"))).cloned();
                let hit = match hit {
                    Some(Value::String(p)) => Some(json!({ "plain": p })),
                    other => other.filter(Value::is_object),
                };
                if let Some(h) = hit.filter(|h| h.as_object().is_some_and(|o| !o.is_empty())) {
                    for k in ["plain", "logic", "watch", "inputs", "outputs"] {
                        if let Some(v) = h.get(k) {
                            sym[k] = v.clone();
                        }
                    }
                } else if !str_of(sym, "doc").is_empty() {
                    sym["plain"] = first_sentence(str_of(sym, "doc"), 260).into();
                }
            }
        }
        if let Some(o) = f.as_object_mut() {
            for k in ["docstring", "hash", "links", "mentions"] {
                o.remove(k);
            }
        }
    }
    let area_of = |p: &str| -> String { by_path.get(p).map(|&i| str_of(&files[i], "area").to_string()).unwrap_or_default() };

    // ---- area edges and services
    let mut pair: BTreeMap<(String, String), (u64, BTreeMap<String, u64>)> = BTreeMap::new();
    for e in scan["edges"].as_array().into_iter().flatten() {
        let (fa, ta) = (area_of(str_of(e, "from")), area_of(str_of(e, "to")));
        if fa != ta {
            let p = pair.entry((fa, ta)).or_default();
            p.0 += 1;
            *p.1.entry(str_of(e, "kind").to_string()).or_default() += 1;
        }
    }
    for fl in story.get("flows").and_then(Value::as_array).into_iter().flatten() {
        let steps: Vec<&Value> = fl.get("steps").and_then(Value::as_array).into_iter().flatten().filter(|s| s.get("file").and_then(Value::as_str).is_some_and(|f| by_path.contains_key(f))).collect();
        for w in steps.windows(2) {
            let (fa, ta) = (area_of(str_of(w[0], "file")), area_of(str_of(w[1], "file")));
            if fa != ta {
                let p = pair.entry((fa, ta)).or_default();
                p.0 += 1;
                *p.1.entry("flow".into()).or_default() += 1;
            }
        }
    }
    let mut area_edges: Vec<Value> = pair.into_iter().map(|((a, b), (n, k))| json!({ "from": a, "to": b, "count": n, "kinds": k })).collect();
    for ae in story.get("areaLinks").and_then(Value::as_array).into_iter().flatten() {
        area_edges.push(json!({ "from": ae["from"], "to": ae["to"], "count": ae.get("count").cloned().unwrap_or(json!(1)),
            "label": ae.get("label").cloned().unwrap_or(json!("")), "kinds": { "story": 1 } }));
    }
    let svc_desc = story.get("services").or_else(|| story.get("external")).cloned().unwrap_or(Value::Null);
    let mut services: BTreeMap<String, (std::collections::BTreeSet<String>, Vec<String>)> = BTreeMap::new();
    for f in &files {
        for s in f.get("services").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
            let e = services.entry(s.to_string()).or_default();
            e.0.insert(str_of(f, "area").to_string());
            e.1.push(str_of(f, "path").to_string());
        }
    }
    if let Some(o) = svc_desc.as_object() {
        for k in o.keys() {
            services.entry(k.clone()).or_default();
        }
    }
    let ignore: Vec<&str> = story.get("ignoreServices").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
    let mut svc_list: Vec<Value> = services
        .into_iter()
        .map(|(name, (areas, files))| {
            let d = match svc_desc.get(&name) {
                Some(Value::Object(o)) => o.get("what").and_then(Value::as_str).unwrap_or("").to_string(),
                Some(Value::String(s)) => s.clone(),
                _ => String::new(),
            };
            json!({ "name": name, "what": d, "areas": areas, "count": files.len(), "files": files.iter().take(200).collect::<Vec<_>>() })
        })
        .filter(|s| !ignore.contains(&s["name"].as_str().unwrap_or("")))
        .collect();
    svc_list.sort_by_key(|s| (s["what"].as_str().unwrap_or("").is_empty(), std::cmp::Reverse(s["count"].as_u64().unwrap_or(0))));

    let mut project = story.get("project").cloned().filter(Value::is_object).unwrap_or(json!({}));
    if project.get("name").is_none() {
        project["name"] = scan["root"].clone();
    }
    let title = project["name"].as_str().or(scan["root"].as_str()).unwrap_or("Project").replace('<', "");
    let data = json!({
        "project": project, "generatedAt": scan["scannedAt"], "stats": scan["stats"], "areas": areas, "areaEdges": area_edges,
        "services": svc_list, "flows": story.get("flows").cloned().unwrap_or(json!([])), "files": files,
        "bundles": bundles, "edges": scan["edges"], "health": scan["health"],
        "findings": story.get("findings").cloned().unwrap_or(json!([])), "glossary": story.get("glossary").cloned().unwrap_or(json!([])),
        "hasStory": has_story,
    });
    let payload = serde_json::to_string(&data).map_err(|e| e.to_string())?.replace("</", "<\\/");
    // The data goes in last: a title or a file name that looks like a placeholder cannot be replaced twice.
    let html = TEMPLATE.replace("__ATLAS_TITLE__", &title);
    let at = html.find("/*__ATLAS_DATA__*/null").ok_or("template has no data slot")?;
    Ok(format!("{}{}{}", &html[..at], payload, &html[at + "/*__ATLAS_DATA__*/null".len()..]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fnmatch_and_area_paths_match_like_the_python_builder() {
        assert!(fnmatch("src/*.py", "src/a.py") && fnmatch("a?c", "abc") && fnmatch("[ab]x", "bx") && !fnmatch("[!ab]x", "bx"));
        assert!(matches("video/tools/x.py", &["video/tools".into()]));
        assert!(matches("video/tools", &["video/tools/".into()]));
        assert!(!matches("video/toolsx/x.py", &["video/tools".into()]));
    }

    #[test]
    fn story_areas_flows_and_descriptions_reach_the_page() {
        let file = |p: &str, kind: &str, extra: Value| {
            let mut f = json!({ "path": p, "name": p.rsplit('/').next().unwrap(), "dir": "", "ext": ".py", "kind": kind, "type": "Python", "size": 10, "modified": 100 });
            f.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            f
        };
        let scan = json!({ "root": "demo</title>", "scannedAt": 1, "stats": {}, "bundles": [], "health": [],
            "files": [file("a/x.py", "code", json!({ "symbols": [{ "name": "go", "kind": "function", "line": 1, "end": 2, "lines": 2, "doc": "Does it. More." }] })), file("b/y.py", "code", json!({}))],
            "edges": [{ "from": "a/x.py", "to": "b/y.py", "kind": "imports" }] });
        let story = json!({ "project": { "whatItIs": "A demo." }, "areas": [{ "name": "Alpha", "paths": ["a"] }],
            "files": { "a/x.py": "Runs the demo" }, "functions": { "a/x.py::go": { "plain": "Goes.", "logic": ["one"] } } });
        let html = build(scan, (story, 0.0)).unwrap();
        let json_start = html.find("id=\"atlas-data\">").unwrap() + "id=\"atlas-data\">".len();
        let data: Value = serde_json::from_str(&html[json_start..html[json_start..].find("</script>").unwrap() + json_start].replace("<\\/", "</")).unwrap();
        assert_eq!(data["areas"][0]["id"], "alpha");
        assert_eq!(data["areas"][1]["id"], "everything-else");
        assert_eq!(data["areaEdges"][0], json!({ "from": "alpha", "to": "everything-else", "count": 1, "kinds": { "imports": 1 } }));
        assert_eq!((data["files"][0]["what"].as_str(), data["files"][0]["described"].as_bool()), (Some("Runs the demo"), Some(true)));
        assert_eq!(data["files"][0]["symbols"][0]["plain"], "Goes.");
        assert_eq!(data["files"][1]["described"], false);
        assert!(html.contains("<title>demo/title> Atlas</title>"), "title must be tag-safe");
        assert!(!html.contains("</title> Atlas"));
    }

    #[test]
    fn invalid_story_files_are_skipped_and_fragments_merge() {
        let d = std::env::temp_dir().join(format!("pegasus-atlas-story-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("story")).unwrap();
        std::fs::write(d.join("story.json"), r#"{"areas":[{"name":"A"}],"project":{"name":"P"}}"#).unwrap();
        std::fs::write(d.join("story").join("b.json"), r#"{"areas":[{"name":"B"}]}"#).unwrap();
        std::fs::write(d.join("story").join("c.json"), "{broken").unwrap();
        let (s, _) = load_story(&d);
        assert_eq!(s["areas"].as_array().unwrap().len(), 2);
        assert_eq!(s["project"]["name"], "P");
    }
}
