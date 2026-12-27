use super::{error, header, json_response, Routed};
use http_body_util::BodyExt;
use hyper::body::Incoming;
use hyper::header::HeaderMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::io::AsyncWriteExt;

pub const MAX_UPLOAD_BYTES: u64 = 100 * 1024 * 1024;
const NAME_MAX_CHARS: usize = 120;
const RESERVED: [&str; 30] = [
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9", "COM¹", "COM²", "COM³", "LPT¹", "LPT²", "LPT³", "CONIN$", "CONOUT$",
];

pub async fn handle(root: &Path, client_id: &str, headers: &HeaderMap, mut body: Incoming, origin: &str) -> Routed {
    let fail = |status: u16, code: &str, message: &str| error(status, code, message, Some(origin));
    if !client_id.starts_with("phone-") {
        return Routed::Drain(body, fail(403, "phone_only", "Only a paired phone can upload files."));
    }
    let field = |name: &str| header(headers, name).and_then(percent_decode).filter(|v| !v.is_empty() && v.len() <= 1024 && !v.contains('\0'));
    let (Some(workspace), Some(session), Some(raw_name)) = (field("x-pegasus-workspace"), field("x-pegasus-session"), field("x-pegasus-name")) else {
        return Routed::Drain(body, fail(400, "invalid_request", "The upload needs the chat and the file name."));
    };
    let Some(length) = header(headers, "content-length").filter(|l| l.bytes().all(|b| b.is_ascii_digit())).and_then(|l| l.parse::<u64>().ok()) else {
        return Routed::Drain(body, fail(411, "length_required", "The upload needs its Content-Length."));
    };
    if length == 0 {
        return Routed::Done(fail(400, "empty_file", "The file is empty."));
    }
    if length > MAX_UPLOAD_BYTES {
        return Routed::Drain(body, fail(413, "file_too_large", "The file is larger than 100 MB."));
    }
    let name = sanitize_name(&raw_name);
    let dir = root.join(chat_folder(&workspace, &session)).join(unique());
    let path = dir.join(&name);
    let file = match tokio::fs::create_dir_all(&dir).await {
        Ok(()) => tokio::fs::File::create_new(&path).await,
        Err(e) => Err(e),
    };
    let Ok(mut file) = file else {
        return Routed::Drain(body, fail(500, "upload_failed", "The PC could not store the file."));
    };
    let mut written = 0u64;
    let outcome = loop {
        match tokio::time::timeout(Duration::from_secs(60), body.frame()).await {
            Err(_) => break Err((408, "upload_timeout", "The upload stalled.")),
            Ok(None) => break Ok(()),
            Ok(Some(Err(_))) => break Err((400, "upload_aborted", "The upload was interrupted.")),
            Ok(Some(Ok(frame))) => {
                let Some(data) = frame.data_ref() else { continue };
                written += data.len() as u64;
                if written > length {
                    break Err((400, "length_mismatch", "The upload is longer than its Content-Length."));
                }
                if file.write_all(data).await.is_err() {
                    break Err((500, "upload_failed", "The PC could not store the file."));
                }
            }
        }
    };
    let outcome = outcome.and_then(|()| if written == length { Ok(()) } else { Err((400, "length_mismatch", "The upload is shorter than its Content-Length.")) });
    let outcome = match outcome {
        Ok(()) => file.flush().await.map_err(|_| (500, "upload_failed", "The PC could not store the file.")),
        Err(e) => Err(e),
    };
    drop(file);
    if let Err((status, code, message)) = outcome {
        let _ = tokio::fs::remove_dir_all(&dir).await;
        return Routed::Drain(body, fail(status, code, message));
    }
    crate::info!("phone upload stored ({written} bytes)");
    let reply = serde_json::json!({ "version": 1, "result": { "fsPath": path.to_string_lossy(), "name": name, "sizeBytes": written } });
    Routed::Done(json_response(200, serde_json::to_vec(&reply).unwrap_or_default(), false, origin).await)
}

pub fn chat_folder(workspace_id: &str, session_id: &str) -> String {
    crate::review::digest(format!("{workspace_id}\n{session_id}").as_bytes())[..32].to_string()
}

fn unique() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let seed = format!("{nanos}-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed));
    crate::review::digest(seed.as_bytes())[..16].to_string()
}

fn percent_decode(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = std::str::from_utf8(bytes.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

pub fn sanitize_name(raw: &str) -> String {
    let last = raw.rsplit(['/', '\\']).next().unwrap_or("");
    let cleaned: String = last.chars().map(|c| if c.is_control() || "<>:\"|?*".contains(c) { '_' } else { c }).collect();
    let trimmed = cleaned.trim_matches(|c: char| c == '.' || c.is_whitespace());
    let mut name = if trimmed.is_empty() { "file".to_string() } else { trimmed.to_string() };
    let stem = name.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
    if RESERVED.contains(&stem.as_str()) {
        name.insert(0, '_');
    }
    if name.chars().count() > NAME_MAX_CHARS {
        let ext = name.rsplit_once('.').map(|(_, e)| e).filter(|e| e.chars().count() <= 16).map(|e| format!(".{e}")).unwrap_or_default();
        let stem: String = name.chars().take(NAME_MAX_CHARS - ext.chars().count()).collect();
        name = format!("{}{ext}", stem.trim_end_matches(['.', ' ']));
    }
    name
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_lose_paths_reserved_devices_and_forbidden_characters() {
        assert_eq!(sanitize_name("../../etc/passwd"), "passwd");
        assert_eq!(sanitize_name("..\\..\\Windows\\win.ini"), "win.ini");
        assert_eq!(sanitize_name(".."), "file");
        assert_eq!(sanitize_name(" . "), "file");
        assert_eq!(sanitize_name("CON.txt"), "_CON.txt");
        assert_eq!(sanitize_name("nul"), "_nul");
        assert_eq!(sanitize_name("com¹.log"), "_com¹.log");
        assert_eq!(sanitize_name("CONIN$"), "_CONIN$");
        assert_eq!(sanitize_name("aux .txt"), "_aux .txt");
        assert_eq!(sanitize_name("notes.txt:hidden"), "notes.txt_hidden");
        assert_eq!(sanitize_name("a<b>:c\"|?*\u{7}.pdf"), "a_b__c_____.pdf");
        assert_eq!(sanitize_name("Résumé 2026.pdf"), "Résumé 2026.pdf");
        assert_eq!(sanitize_name(".env."), "env");
        let long = sanitize_name(&format!("{}.tar.gz", "x".repeat(300)));
        assert_eq!(long.chars().count(), NAME_MAX_CHARS);
        assert!(long.ends_with("x.gz"));
    }

    #[test]
    fn headers_are_percent_decoded_and_bad_escapes_refused() {
        assert_eq!(percent_decode("R%C3%A9sum%C3%A9%20a.pdf").as_deref(), Some("Résumé a.pdf"));
        assert_eq!(percent_decode("%2e%2e%2Fx").as_deref(), Some("../x"));
        assert_eq!(percent_decode("%zz"), None);
        assert_eq!(percent_decode("%4"), None);
        assert_eq!(percent_decode("%FF"), None);
    }

    #[test]
    fn chat_folder_matches_the_desktop() {
        assert_eq!(chat_folder("w1", "s1"), "0ad1c48e6e21887a17cbe05484b50b5a");
    }
}
