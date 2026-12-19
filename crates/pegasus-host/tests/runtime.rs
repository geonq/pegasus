//! Supervisor behaviour against a scripted Node worker: job-object kill, crash backoff, ping kill.
//! The worker appends `<pid> <epoch ms>` per start (and `child <pid>`, `die <ms>`) to a log.
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const WORKER: &str = r#"
const fs = require("fs"), cp = require("child_process");
const log = (s) => fs.appendFileSync(process.env.FAKE_LOG, s + "\n");
const mode = process.env.FAKE_MODE;
let answered = 0;
const first = !fs.existsSync(process.env.FAKE_LOG);
log(`${process.pid} ${Date.now()}`);
if (mode === "crash") { log(`die ${Date.now()}`); process.exit(1); }
if (mode === "dieonce" && first) setTimeout(() => { log(`die ${Date.now()}`); process.exit(1); }, 500);
if (mode === "tree") log(`child ${cp.spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" }).pid}`);
process.stdin.on("data", () => {
  if (mode === "hang" && answered++) return;
  const body = Buffer.from('{"v":1,"type":"pong"}');
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  process.stdout.write(Buffer.concat([head, body]));
});
"#;

struct Fixture {
    dir: PathBuf,
    log: PathBuf,
    host: Child,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = self.host.kill();
        let _ = self.host.wait();
        // The worker ends with the host's job; give the OS a moment before removing its files.
        std::thread::sleep(Duration::from_millis(100));
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn node() -> &'static str {
    "node"
}

fn start(tag: &str, mode: &str) -> Fixture {
    let dir = std::env::temp_dir().join(format!("pegasus-runtime-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let script = dir.join("worker.js");
    std::fs::write(&script, WORKER).unwrap();
    let log = dir.join("worker.log");
    let endpoint = if cfg!(windows) {
        format!(r"\\.\pipe\pegasus-runtime-test-{tag}-{}", std::process::id())
    } else {
        dir.join("host.sock").to_string_lossy().into()
    };
    let host = Command::new(env!("CARGO_BIN_EXE_pegasus-host"))
        .args(["--endpoint", &endpoint, "--sessions-root"])
        .arg(dir.join("sessions"))
        .arg("--log-dir").arg(dir.join("logs"))
        .args(["--idle-exit-secs", "600"])
        .env("PEGASUS_RUNTIME_WORKER", node())
        .env("PEGASUS_RUNTIME_WORKER_SCRIPT", &script)
        .env("PEGASUS_RUNTIME_PING_MS", "200")
        .env("FAKE_LOG", &log)
        .env("FAKE_MODE", mode)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    Fixture { dir, log, host }
}

/// `(kind, value)` per log line: `("pid", n)` for a start, else the line's own tag.
fn lines(log: &Path) -> Vec<(String, Vec<u64>)> {
    let text = std::fs::read_to_string(log).unwrap_or_default();
    text.lines()
        .filter(|l| l.ends_with(|c: char| c.is_ascii_digit()))
        .map(|l| {
            let mut parts = l.split(' ');
            let first = parts.next().unwrap();
            match first.parse::<u64>() {
                Ok(pid) => ("start".to_string(), std::iter::once(pid).chain(parts.map(|p| p.parse().unwrap())).collect()),
                Err(_) => (first.to_string(), parts.map(|p| p.parse().unwrap()).collect()),
            }
        })
        .collect()
}

fn starts(log: &Path) -> Vec<(u64, u64)> {
    lines(log).into_iter().filter(|(k, _)| k == "start").map(|(_, v)| (v[0], v[1])).collect()
}

fn wait_for<T>(secs: u64, what: &str, mut probe: impl FnMut() -> Option<T>) -> T {
    let deadline = Instant::now() + Duration::from_secs(secs);
    loop {
        if let Some(v) = probe() {
            return v;
        }
        assert!(Instant::now() < deadline, "timed out after {secs}s waiting for {what}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn alive(pid: u64) -> bool {
    #[cfg(windows)]
    {
        let out = Command::new("tasklist").args(["/FI", &format!("PID eq {pid}"), "/NH"]).output().unwrap();
        String::from_utf8_lossy(&out.stdout).split_whitespace().any(|w| w == pid.to_string())
    }
    #[cfg(unix)]
    {
        // SAFETY: signal 0 only probes existence.
        unsafe { libc::kill(pid as i32, 0) == 0 }
    }
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64
}

#[cfg(windows)]
#[test]
fn killing_the_host_kills_worker_and_its_children() {
    let mut f = start("job", "tree");
    let (worker, child) = wait_for(15, "worker and its child", || {
        let all = lines(&f.log);
        let w = all.iter().find(|(k, _)| k == "start")?.1[0];
        let c = all.iter().find(|(k, _)| k == "child")?.1[0];
        Some((w, c))
    });
    assert!(alive(worker) && alive(child), "worker {worker} alive={} child {child} alive={}", alive(worker), alive(child));
    f.host.kill().unwrap();
    f.host.wait().unwrap();
    wait_for(5, "worker tree to die", || (!alive(worker) && !alive(child)).then_some(()));
}

#[test]
fn crashing_worker_restarts_with_growing_backoff() {
    let f = start("crash", "crash");
    let (starts, dies) = wait_for(30, "5 starts", || {
        let all = lines(&f.log);
        let dies: Vec<u64> = all.iter().filter(|(k, _)| k == "die").map(|(_, v)| v[0]).collect();
        let starts = starts(&f.log);
        (starts.len() >= 5 && dies.len() >= 4).then_some((starts, dies))
    });
    // Death to next start is at least the backoff 100·2^n ms (node boot time comes on top).
    let gaps: Vec<u64> = (0..4).map(|n| starts[n + 1].1 - dies[n]).collect();
    for (n, gap) in gaps.iter().enumerate() {
        assert!(*gap >= 100 << n, "gap {n} was {gap} ms: {gaps:?}");
    }
}

#[test]
fn hung_worker_is_killed_and_restarted() {
    let f = start("hang", "hang");
    let first = wait_for(15, "first start", || starts(&f.log).first().copied()).0;
    wait_for(15, "restart after missed pings", || (starts(&f.log).len() >= 2).then_some(()));
    assert!(!alive(first), "hung worker {first} still alive after restart");
}

#[test]
fn healthy_worker_is_not_restarted() {
    let f = start("healthy", "ok");
    wait_for(15, "first start", || starts(&f.log).first().copied());
    std::thread::sleep(Duration::from_millis(1500));
    assert_eq!(starts(&f.log).len(), 1);
}

/// Prints the worker-died → next-worker-running latency over 20 fresh hosts.
#[test]
#[ignore = "measurement: cargo test -p pegasus-host --test runtime restart_latency -- --ignored --nocapture"]
fn restart_latency() {
    let mut ms: Vec<u64> = (0..20)
        .map(|n| {
            let f = start(&format!("lat{n}"), "dieonce");
            wait_for(20, "restart", || {
                let all = lines(&f.log);
                let die = all.iter().find(|(k, _)| k == "die")?.1[0];
                let next = starts(&f.log).get(1)?.1;
                Some(next.saturating_sub(die))
            })
        })
        .collect();
    ms.sort_unstable();
    println!("restart latency ms n={} median={} p95={} all={ms:?} (now {})", ms.len(), ms[ms.len() / 2], ms[(ms.len() * 95).div_ceil(100) - 1], now_ms());
}
