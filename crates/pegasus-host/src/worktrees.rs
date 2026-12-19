//! `git.worktrees`: each folder's git checkout and every worktree of its repository, as
//! `git rev-parse` and `git worktree list --porcelain` report them. Plain repositories are read from
//! their files, so a refresh starts no process. Layouts that reader does not model (bare, reftable,
//! `core.worktree`) fall back to the git CLI, run in parallel and cached until the files that
//! shape the listing change.
use pegasus_core::protocol::{GitCheckout, GitWorktree, GitWorktreesParams, GitWorktreesResult};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

const ZERO_SHA: &str = "0000000000000000000000000000000000000000";
const MAX_GIT_BYTES: u64 = 4 * 1024 * 1024;
const CLI_PARALLEL: usize = 8;

struct Found {
    canonical: String,
    common_dir: PathBuf,
}

pub fn list(p: GitWorktreesParams) -> GitWorktreesResult {
    let found: Vec<Result<Found, String>> = p.paths.iter().map(|path| discover(Path::new(path))).collect();
    let mut repos: Vec<PathBuf> = found.iter().filter_map(|f| f.as_ref().ok().map(|f| f.common_dir.clone())).collect();
    repos.sort();
    repos.dedup();
    let listed: HashMap<PathBuf, Result<Vec<GitWorktree>, String>> = std::thread::scope(|s| {
        let mut out = HashMap::new();
        for chunk in repos.chunks(CLI_PARALLEL) {
            let jobs: Vec<_> = chunk.iter().map(|r| (r.clone(), s.spawn(move || worktrees(r)))).collect();
            for (repo, job) in jobs {
                out.insert(repo, job.join().unwrap_or_else(|_| Err("worktree listing panicked".into())));
            }
        }
        out
    });
    let checkouts = p
        .paths
        .into_iter()
        .zip(found)
        .map(|(path, f)| match f {
            Ok(f) => {
                let (worktrees, error) = match &listed[&f.common_dir] {
                    Ok(w) => (w.clone(), None),
                    Err(e) => (vec![], Some(e.clone())),
                };
                GitCheckout { path, canonical_path: f.canonical, common_dir: Some(text(&f.common_dir)), worktrees, error }
            }
            Err(e) => GitCheckout { canonical_path: text(&realpath(Path::new(&path))), path, common_dir: None, worktrees: vec![], error: Some(e) },
        })
        .collect();
    GitWorktreesResult { checkouts }
}

/// `realpath` with the fallback Node's `canonicalPath` uses: the resolved path when it cannot be read.
fn realpath(p: &Path) -> PathBuf {
    match std::fs::canonicalize(p) {
        Ok(c) => {
            let s = c.to_string_lossy();
            match s.strip_prefix(r"\\?\") {
                Some(rest) if !rest.starts_with("UNC\\") => PathBuf::from(rest),
                _ => c,
            }
        }
        Err(_) => resolve(p),
    }
}

fn resolve(p: &Path) -> PathBuf {
    let abs = if p.is_absolute() { p.to_path_buf() } else { std::env::current_dir().unwrap_or_default().join(p) };
    let mut out = PathBuf::new();
    for c in abs.components() {
        match c {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn text(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

fn read_trim(p: &Path) -> Option<String> {
    std::fs::read_to_string(p).ok().map(|s| s.trim().to_string())
}

/// `<dir>/.git` as a repository: the git dir it names (a folder, or a `gitdir:` file).
fn git_dir_at(dir: &Path) -> Option<PathBuf> {
    let dot = dir.join(".git");
    let meta = std::fs::metadata(&dot).ok()?;
    let git_dir = if meta.is_dir() {
        dot
    } else {
        let target = read_trim(&dot)?.strip_prefix("gitdir:")?.trim().to_string();
        resolve(&dir.join(target))
    };
    git_dir.join("HEAD").is_file().then_some(git_dir)
}

fn discover(path: &Path) -> Result<Found, String> {
    let canonical = realpath(path);
    let mut dir = Some(canonical.as_path());
    while let Some(d) = dir {
        if let Some(git_dir) = git_dir_at(d) {
            let common = match read_trim(&git_dir.join("commondir")) {
                Some(c) => resolve(&git_dir.join(c)),
                None => git_dir,
            };
            return Ok(Found { canonical: text(&canonical), common_dir: realpath(&common) });
        }
        // Like git: a broken `.git` stops the search instead of reaching an enclosing repository.
        if d.join(".git").exists() {
            break;
        }
        dir = d.parent();
    }
    Err(format!("not a git repository: {}", path.display()))
}

fn worktrees(common: &Path) -> Result<Vec<GitWorktree>, String> {
    match read_files(common) {
        Some(list) => Ok(list),
        None => cached_cli(common),
    }
}

/// None when the repository uses something this reader does not model.
fn read_files(common: &Path) -> Option<Vec<GitWorktree>> {
    let config = std::fs::read_to_string(common.join("config")).unwrap_or_default().to_ascii_lowercase();
    let squeezed: String = config.chars().filter(|c| !c.is_whitespace()).collect();
    if squeezed.contains("bare=true") || squeezed.contains("refstorage") || squeezed.contains("worktree=") {
        return None;
    }
    if common.file_name()? != ".git" {
        return None;
    }
    let packed = std::fs::read_to_string(common.join("packed-refs")).unwrap_or_default();
    let mut out = vec![head_entry(common, common, common.parent()?, &packed, false)?];
    let Ok(dirs) = std::fs::read_dir(common.join("worktrees")) else { return Some(out) };
    for d in dirs.flatten() {
        let admin = d.path();
        if !admin.is_dir() {
            continue;
        }
        // git skips admin folders without a readable `gitdir` file in its listing.
        let Some(target) = read_trim(&admin.join("gitdir")) else { continue };
        let dot_git = resolve(&admin.join(&target));
        let prunable = !dot_git.exists() && !admin.join("locked").exists();
        let worktree = dot_git.parent().map(Path::to_path_buf).unwrap_or(dot_git);
        out.push(head_entry(common, &admin, &worktree, &packed, prunable)?);
    }
    Some(out)
}

fn head_entry(common: &Path, admin: &Path, worktree: &Path, packed: &str, prunable: bool) -> Option<GitWorktree> {
    let head = read_trim(&admin.join("HEAD"))?;
    let (head_sha, branch) = match head.strip_prefix("ref:") {
        Some(r) => {
            let r = r.trim();
            (resolve_ref(common, r, packed, 0).unwrap_or_else(|| ZERO_SHA.into()), Some(r.strip_prefix("refs/heads/").unwrap_or(r).to_string()))
        }
        None => (head, None),
    };
    Some(GitWorktree { path: text(&realpath(worktree)), head_sha: Some(head_sha), branch, prunable })
}

fn resolve_ref(common: &Path, name: &str, packed: &str, depth: u8) -> Option<String> {
    if depth > 5 {
        return None;
    }
    if let Some(v) = read_trim(&common.join(name)) {
        return match v.strip_prefix("ref:") {
            Some(next) => resolve_ref(common, next.trim(), packed, depth + 1),
            None => Some(v),
        };
    }
    packed.lines().find_map(|l| {
        let (sha, r) = l.split_once(' ')?;
        (r == name && !l.starts_with('#') && !l.starts_with('^')).then(|| sha.to_string())
    })
}

/// Modification times of everything the CLI listing depends on; a change in any reruns git.
type Stamp = Vec<(PathBuf, Option<SystemTime>)>;

static CLI_CACHE: Mutex<Vec<(PathBuf, Stamp, Vec<GitWorktree>)>> = Mutex::new(Vec::new());

fn stamp(common: &Path) -> Stamp {
    let mut paths = vec![
        common.to_path_buf(),
        common.join("HEAD"),
        common.join("config"),
        common.join("packed-refs"),
        common.join("reftable").join("tables.list"),
        common.join("worktrees"),
    ];
    if let Ok(dirs) = std::fs::read_dir(common.join("worktrees")) {
        for d in dirs.flatten() {
            let admin = d.path();
            if let Some(t) = read_trim(&admin.join("gitdir")) {
                paths.push(resolve(&admin.join(t)));
            }
            paths.extend([admin.join("HEAD"), admin.join("gitdir"), admin.join("locked")]);
        }
    }
    let heads: Vec<PathBuf> = paths.iter().filter(|p| p.ends_with("HEAD")).cloned().collect();
    for h in heads {
        if let Some(r) = read_trim(&h).and_then(|v| v.strip_prefix("ref:").map(|r| r.trim().to_string())) {
            paths.push(common.join(r));
        }
    }
    paths.into_iter().map(|p| {
        let m = std::fs::metadata(&p).ok().and_then(|m| m.modified().ok());
        (p, m)
    }).collect()
}

fn cached_cli(common: &Path) -> Result<Vec<GitWorktree>, String> {
    let now = stamp(common);
    let mut cache = CLI_CACHE.lock().unwrap_or_else(|p| p.into_inner());
    if let Some((_, _, list)) = cache.iter().find(|(c, s, _)| c == common && *s == now) {
        return Ok(list.clone());
    }
    drop(cache);
    let list = cli(common)?;
    cache = CLI_CACHE.lock().unwrap_or_else(|p| p.into_inner());
    cache.retain(|(c, _, _)| c != common);
    cache.push((common.to_path_buf(), now, list.clone()));
    Ok(list)
}

fn cli(common: &Path) -> Result<Vec<GitWorktree>, String> {
    let r = crate::review::git(common, &["worktree", "list", "--porcelain"], MAX_GIT_BYTES)?;
    if r.code != 0 || r.truncated {
        return Err("git worktree list failed".into());
    }
    Ok(parse_porcelain(&String::from_utf8_lossy(&r.stdout)))
}

fn parse_porcelain(out: &str) -> Vec<GitWorktree> {
    out.split("\n\n")
        .filter_map(|block| {
            let lines: Vec<&str> = block.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
            let path = lines.iter().find_map(|l| l.strip_prefix("worktree "))?;
            Some(GitWorktree {
                path: text(&realpath(Path::new(path.trim()))),
                head_sha: lines.iter().find_map(|l| l.strip_prefix("HEAD ")).map(|s| s.trim().to_string()),
                branch: lines.iter().find_map(|l| l.strip_prefix("branch ")).map(|b| b.trim().trim_start_matches("refs/heads/").to_string()),
                prunable: lines.iter().any(|l| *l == "prunable" || l.starts_with("prunable ")),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn git(dir: &Path, args: &[&str]) -> String {
        let o = Command::new("git").args(["-c", "user.email=t@t", "-c", "user.name=t"]).args(args).current_dir(dir).output().unwrap();
        assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8_lossy(&o.stdout).into_owned()
    }

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("pegasus-worktrees-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        realpath(&d)
    }

    /// The file reader must report exactly what `git worktree list --porcelain` does.
    #[test]
    fn file_reader_matches_git() {
        let root = scratch("parity");
        let main = root.join("main");
        std::fs::create_dir(&main).unwrap();
        git(&main, &["init", "-q", "-b", "main"]);
        git(&main, &["commit", "-q", "--allow-empty", "-m", "a"]);
        git(&main, &["worktree", "add", "-q", "-b", "pi/feature", "../linked"]);
        git(&main, &["worktree", "add", "-q", "--detach", "../detached"]);
        git(&main, &["worktree", "add", "-q", "-b", "gone", "../gone"]);
        git(&main, &["worktree", "add", "-q", "-b", "kept", "../kept"]);
        git(&main, &["worktree", "lock", "../kept"]);
        std::fs::remove_dir_all(root.join("gone")).unwrap();
        std::fs::remove_dir_all(root.join("kept")).unwrap();
        git(&root.join("linked"), &["commit", "-q", "--allow-empty", "-m", "b"]);
        git(&main, &["branch", "packed"]);
        git(&main, &["pack-refs", "--all"]);
        git(&root.join("detached"), &["checkout", "-q", "--orphan", "unborn"]);

        let common = realpath(&main.join(".git"));
        let mut native = read_files(&common).expect("plain repository");
        let mut cli = cli(&common).unwrap();
        native.sort_by(|a, b| a.path.cmp(&b.path));
        cli.sort_by(|a, b| a.path.cmp(&b.path));
        assert_eq!(native, cli);
        assert_eq!(native.len(), 5);
        assert!(native.iter().any(|w| w.prunable && w.path.ends_with("gone")));
        assert!(native.iter().any(|w| w.head_sha.as_deref() == Some(ZERO_SHA)));

        let r = list(GitWorktreesParams { paths: vec![text(&root.join("linked").join(".")), text(&root)] });
        assert_eq!(r.checkouts[0].common_dir.as_deref(), Some(text(&common).as_str()));
        assert_eq!(r.checkouts[0].canonical_path, text(&root.join("linked")));
        assert!(r.checkouts[1].error.is_some() && r.checkouts[1].worktrees.is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn cli_fallback_is_cached_until_a_ref_moves() {
        let root = scratch("reftable");
        git(&root, &["init", "-q", "--ref-format=reftable", "-b", "main", "repo"]);
        let repo = root.join("repo");
        git(&repo, &["commit", "-q", "--allow-empty", "-m", "a"]);
        let common = realpath(&repo.join(".git"));
        assert!(read_files(&common).is_none());
        let first = cached_cli(&common).unwrap();
        assert_eq!(first[0].branch.as_deref(), Some("main"));
        let cached = |sha: &str| {
            let mut c = CLI_CACHE.lock().unwrap();
            let e = c.iter_mut().find(|(p, _, _)| *p == common).unwrap();
            e.2[0].head_sha = Some(sha.into());
        };
        cached("from-cache");
        assert_eq!(cached_cli(&common).unwrap()[0].head_sha.as_deref(), Some("from-cache"));
        std::thread::sleep(std::time::Duration::from_millis(20));
        git(&repo, &["commit", "-q", "--allow-empty", "-m", "b"]);
        let head = git(&repo, &["rev-parse", "HEAD"]);
        assert_eq!(cached_cli(&common).unwrap()[0].head_sha.as_deref(), Some(head.trim()));
        let _ = std::fs::remove_dir_all(&root);
    }
}
