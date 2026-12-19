//! Long-lived Node runtime worker supervision. The host owns this child so Electron can quit
//! without interrupting an agent run. The worker speaks the same length-prefixed JSON framing as
//! the host connection; protocol-specific requests are added by the runtime slice.
//! The worker and its descendants live in one job (see `job`); a hung worker is killed after
//! `MISSES` unanswered pings and restarts back off exponentially.
mod job;

use job::Job;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;

const PING: Duration = Duration::from_secs(5);
const MISSES: u32 = 2;
const START: Duration = Duration::from_secs(30);
const BACKOFF_BASE: Duration = Duration::from_millis(100);
const BACKOFF_MAX: Duration = Duration::from_secs(10);
/// A worker that ran this long was healthy; the next failure starts the backoff over.
const STABLE: Duration = Duration::from_secs(30);
const MAX_FRAME: usize = 32 * 1024 * 1024;

struct Spec {
    executable: OsString,
    script: Option<OsString>,
    log_path: Option<PathBuf>,
    ping: Duration,
}

impl Spec {
    /// `PEGASUS_RUNTIME_WORKER` (+ `_SCRIPT`) wins; otherwise a `node` and `runtime-worker.js` shipped
    /// next to the host binary turn supervision on. No worker present means no supervision.
    fn discover(log_dir: Option<&Path>) -> Option<Self> {
        let (executable, script) = match std::env::var_os("PEGASUS_RUNTIME_WORKER") {
            Some(exe) => (exe, std::env::var_os("PEGASUS_RUNTIME_WORKER_SCRIPT")),
            None => {
                let dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
                let node = dir.join(if cfg!(windows) { "node.exe" } else { "node" });
                let script = dir.join("runtime-worker.js");
                if !node.is_file() || !script.is_file() {
                    return None;
                }
                (node.into(), Some(script.into()))
            }
        };
        let ping = std::env::var("PEGASUS_RUNTIME_PING_MS")
            .ok()
            .and_then(|v| v.parse().ok())
            .map_or(PING, Duration::from_millis);
        Some(Spec { executable, script, log_path: log_dir.map(|dir| dir.join("runtime-worker.log")), ping })
    }
}

struct Running {
    child: Child,
    stdin: ChildStdin,
    frames: mpsc::Receiver<()>,
    job: Job,
}

enum Ended {
    HostExiting,
    Worker(String),
}

pub struct RuntimeWorker;

impl RuntimeWorker {
    /// Start supervision when a worker is configured or shipped.
    pub fn start(log_dir: Option<&Path>, exiting: watch::Receiver<bool>) -> Option<tokio::task::JoinHandle<()>> {
        let spec = Spec::discover(log_dir)?;
        Some(tokio::spawn(supervise(spec, exiting)))
    }
}

fn backoff(failures: u32) -> Duration {
    BACKOFF_BASE.saturating_mul(1 << failures.min(10)).min(BACKOFF_MAX)
}

async fn supervise(spec: Spec, mut exiting: watch::Receiver<bool>) {
    let mut failures = 0u32;
    loop {
        let began = Instant::now();
        match Running::spawn(&spec).await {
            Ok(mut worker) => {
                crate::info!("runtime worker started pid {:?}", worker.child.id());
                let ended = worker.watch(spec.ping, &mut exiting).await;
                worker.job.terminate();
                let _ = worker.child.wait().await;
                match ended {
                    Ended::HostExiting => return,
                    Ended::Worker(why) => crate::warn!("runtime worker {why}; restarting"),
                }
            }
            Err(error) => crate::warn!("runtime worker spawn failed ({error}); retrying"),
        }
        if began.elapsed() >= STABLE {
            failures = 0;
        }
        let delay = backoff(failures);
        failures += 1;
        tokio::select! {
            _ = tokio::time::sleep(delay) => {}
            _ = host_exiting(&mut exiting) => return,
        }
    }
}

impl Running {
    async fn spawn(spec: &Spec) -> std::io::Result<Self> {
        let mut command = Command::new(&spec.executable);
        if let Some(script) = &spec.script {
            command.arg(script);
        }
        command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
        if let Some(path) = &spec.log_path {
            if let Some(parent) = path.parent() {
                tokio::fs::create_dir_all(parent).await?;
            }
            let file = std::fs::OpenOptions::new().create(true).append(true).open(path)?;
            command.stderr(Stdio::from(file));
        }
        #[cfg(windows)]
        command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
        Job::configure(&mut command);
        let job = Job::new()?;
        let mut child = command.spawn()?;
        // Fail closed: a worker outside the job could outlive a host kill.
        if let Err(error) = job.assign(&child) {
            let _ = child.kill().await;
            return Err(error);
        }
        let mut stdin = child.stdin.take().ok_or_else(|| std::io::Error::other("worker stdin missing"))?;
        let mut stdout = child.stdout.take().ok_or_else(|| std::io::Error::other("worker stdout missing"))?;
        write_frame(&mut stdin, br#"{"v":1,"type":"hello","role":"pegasus-runtime"}"#).await?;
        // Every complete frame counts as a sign of life; `RPC` slices will parse them.
        let (tx, frames) = mpsc::channel(16);
        tokio::spawn(async move {
            let mut head = [0u8; 4];
            while stdout.read_exact(&mut head).await.is_ok() {
                let len = u32::from_be_bytes(head) as usize;
                if len > MAX_FRAME || !matches!(tokio::io::copy(&mut (&mut stdout).take(len as u64), &mut tokio::io::sink()).await, Ok(n) if n == len as u64) {
                    return;
                }
                if tx.send(()).await.is_err() {
                    return;
                }
            }
        });
        Ok(Self { child, stdin, frames, job })
    }

    async fn watch(&mut self, ping: Duration, exiting: &mut watch::Receiver<bool>) -> Ended {
        let mut tick = tokio::time::interval(ping);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut missed = 0u32;
        let mut awaiting = false;
        // Node start-up can take seconds on a loaded machine; pings begin only after a first frame.
        let mut ready = false;
        let started = Instant::now();
        loop {
            tokio::select! {
                status = self.child.wait() => return Ended::Worker(match status {
                    Ok(status) => format!("exited ({status})"),
                    Err(error) => format!("wait failed ({error})"),
                }),
                frame = self.frames.recv() => match frame {
                    Some(()) => { ready = true; missed = 0; awaiting = false; }
                    None => return Ended::Worker("closed stdout".into()),
                },
                _ = tick.tick() => {
                    if !ready {
                        if started.elapsed() >= START {
                            return Ended::Worker("sent nothing at start; killing".into());
                        }
                        continue;
                    }
                    if awaiting {
                        missed += 1;
                        if missed >= MISSES {
                            return Ended::Worker(format!("missed {missed} pings; killing"));
                        }
                    }
                    if let Err(error) = write_frame(&mut self.stdin, br#"{"v":1,"type":"ping"}"#).await {
                        return Ended::Worker(format!("stdin write failed ({error})"));
                    }
                    awaiting = true;
                }
                _ = host_exiting(exiting) => return Ended::HostExiting,
            }
        }
    }
}

/// Resolves once the host is exiting (or gone); the `Ref` stays inside so the future is `Send`.
async fn host_exiting(exiting: &mut watch::Receiver<bool>) {
    let _ = exiting.wait_for(|x| *x).await;
}

async fn write_frame(stdin: &mut ChildStdin, body: &[u8]) -> std::io::Result<()> {
    stdin.write_all(&(body.len() as u32).to_be_bytes()).await?;
    stdin.write_all(body).await?;
    stdin.flush().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_doubles_then_caps() {
        let ms: Vec<u128> = (0..9).map(|n| backoff(n).as_millis()).collect();
        assert_eq!(ms, [100, 200, 400, 800, 1600, 3200, 6400, 10000, 10000]);
        assert_eq!(backoff(u32::MAX), BACKOFF_MAX);
    }
}
