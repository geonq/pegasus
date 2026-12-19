//! Kill-as-a-unit handle for the worker and everything it spawns afterwards.
//! Windows: a job object with KILL_ON_JOB_CLOSE, so even a killed host takes the tree with it.
//! Unix: the worker leads its own process group.
// shortcut: on unix a SIGKILLed host leaves the group running, upgrade with PR_SET_PDEATHSIG when the Mac/Linux host ships the worker by default.
use tokio::process::{Child, Command};

#[cfg(windows)]
pub struct Job(windows_sys::Win32::Foundation::HANDLE);

// SAFETY: a job handle is a kernel object id; any thread may use or close it.
#[cfg(windows)]
unsafe impl Send for Job {}

#[cfg(windows)]
impl Job {
    pub fn new() -> std::io::Result<Self> {
        use windows_sys::Win32::System::JobObjects::{
            CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        // SAFETY: null attributes/name are allowed; `info` is a zeroed plain-data struct of the size passed.
        unsafe {
            let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if handle.is_null() {
                return Err(std::io::Error::last_os_error());
            }
            let job = Job(handle);
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                std::ptr::from_ref(&info).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if ok == 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(job)
        }
    }

    pub fn configure(_command: &mut Command) {}

    pub fn assign(&self, child: &Child) -> std::io::Result<()> {
        use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
        let process = child.raw_handle().ok_or_else(|| std::io::Error::other("worker already exited"))?;
        // SAFETY: both handles are open for the duration of the call.
        if unsafe { AssignProcessToJobObject(self.0, process) } == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }

    pub fn terminate(&self) {
        // SAFETY: the handle is open until drop.
        unsafe { windows_sys::Win32::System::JobObjects::TerminateJobObject(self.0, 1) };
    }
}

#[cfg(windows)]
impl Drop for Job {
    fn drop(&mut self) {
        // SAFETY: closed exactly once; KILL_ON_JOB_CLOSE ends any member still running.
        unsafe { windows_sys::Win32::Foundation::CloseHandle(self.0) };
    }
}

#[cfg(unix)]
pub struct Job(std::sync::atomic::AtomicI32);

#[cfg(unix)]
impl Job {
    pub fn new() -> std::io::Result<Self> {
        Ok(Job(0.into()))
    }

    pub fn configure(command: &mut Command) {
        command.process_group(0);
    }

    pub fn assign(&self, child: &Child) -> std::io::Result<()> {
        let pid = child.id().ok_or_else(|| std::io::Error::other("worker already exited"))?;
        self.0.store(pid as i32, std::sync::atomic::Ordering::Relaxed);
        Ok(())
    }

    pub fn terminate(&self) {
        let pgid = self.0.load(std::sync::atomic::Ordering::Relaxed);
        // SAFETY: killpg with a group this job created; pgid 0 (never assigned) is skipped.
        if pgid > 0 {
            unsafe { libc::killpg(pgid, libc::SIGKILL) };
        }
    }
}

#[cfg(unix)]
impl Drop for Job {
    fn drop(&mut self) {
        self.terminate();
    }
}
