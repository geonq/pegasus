
use std::io;
use std::sync::{Arc, Mutex, MutexGuard};

use super::time::iso_from_ms;

const MAX_UUID_V7_TIMESTAMP: f64 = 281_474_976_710_655.0;
const MAX_SEQUENCE: u64 = (1 << 41) - 1;

#[derive(Clone)]
pub struct Env(Arc<Mutex<Inner>>);

type RandomBytes = dyn FnMut(&mut [u8]) + Send;

struct Inner {
    now_ms: Box<dyn FnMut() -> f64 + Send>,
    random_uuid: Box<dyn FnMut() -> String + Send>,
    random_bytes: Box<RandomBytes>,
    last_ordinary_timestamp: f64,
    sequence: Option<u64>,
}

impl Env {
    pub fn new(
        now_ms: impl FnMut() -> f64 + Send + 'static,
        random_uuid: impl FnMut() -> String + Send + 'static,
        random_bytes: impl FnMut(&mut [u8]) + Send + 'static,
    ) -> Env {
        Env(Arc::new(Mutex::new(Inner {
            now_ms: Box::new(now_ms),
            random_uuid: Box::new(random_uuid),
            random_bytes: Box::new(random_bytes),
            last_ordinary_timestamp: -1.0,
            sequence: None,
        })))
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn system() -> Env {
        Env::new(crate::providers::now_ms, random_uuid_v4, fill_random)
    }

    pub fn now(&self) -> f64 {
        (self.lock().now_ms)()
    }

    pub fn iso_now(&self) -> String {
        iso_from_ms(self.now())
    }

    pub fn random_uuid(&self) -> String {
        (self.lock().random_uuid)()
    }

    pub fn short_id(&self, taken: impl Fn(&str) -> bool) -> String {
        for _ in 0..100 {
            let uuid = self.random_uuid();
            if !taken(&uuid[..8]) {
                return uuid[..8].to_owned();
            }
        }
        self.random_uuid()
    }

    pub fn uuid_v7(&self) -> io::Result<String> {
        let mut inner = self.lock();
        let now = (inner.now_ms)();
        if now.fract() != 0.0 || !(0.0..=MAX_UUID_V7_TIMESTAMP).contains(&now) {
            return Err(io::Error::other(format!("UUIDv7 timestamp must be an integer between 0 and {MAX_UUID_V7_TIMESTAMP}")));
        }
        let timestamp = now.max(inner.last_ordinary_timestamp);
        inner.last_ordinary_timestamp = timestamp;
        let mut bytes = [0u8; 16];
        (inner.random_bytes)(&mut bytes);
        let sequence = match inner.sequence {
            None => bytes[1..6].iter().fold(0u64, |acc, b| acc << 8 | u64::from(*b)),
            Some(MAX_SEQUENCE) => return Err(io::Error::other("UUIDv7 generator sequence exhausted")),
            Some(last) => last + 1,
        };
        inner.sequence = Some(sequence);
        let timestamp = timestamp as u64;
        for (index, byte) in bytes.iter_mut().take(6).enumerate() {
            *byte = (timestamp >> ((5 - index) * 8)) as u8;
        }
        bytes[6] = 0x70 | ((sequence >> 37) & 0x0f) as u8;
        bytes[7] = ((sequence >> 29) & 0xff) as u8;
        bytes[8] = 0x80 | ((sequence >> 23) & 0x3f) as u8;
        bytes[9] = ((sequence >> 15) & 0xff) as u8;
        bytes[10] = ((sequence >> 7) & 0xff) as u8;
        bytes[11] = (((sequence & 0x7f) << 1) as u8) | (bytes[11] & 1);
        Ok(format_uuid(&bytes))
    }
}

fn format_uuid(bytes: &[u8; 16]) -> String {
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

fn fill_random(buf: &mut [u8]) {
    use std::hash::{BuildHasher, Hasher};
    for chunk in buf.chunks_mut(8) {
        let word = std::collections::hash_map::RandomState::new().build_hasher().finish().to_le_bytes();
        chunk.copy_from_slice(&word[..chunk.len()]);
    }
}

fn random_uuid_v4() -> String {
    let mut bytes = [0u8; 16];
    fill_random(&mut bytes);
    bytes[6] = bytes[6] & 0x0f | 0x40;
    bytes[8] = bytes[8] & 0x3f | 0x80;
    format_uuid(&bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uuid_v7_is_ordered_and_versioned() {
        let env = Env::system();
        let (a, b) = (env.uuid_v7().unwrap(), env.uuid_v7().unwrap());
        assert!(a < b, "{a} {b}");
        assert_eq!(&a[14..15], "7");
        assert!(matches!(&a[19..20], "8" | "9" | "a" | "b"));
    }

    #[test]
    fn short_id_retries_collisions() {
        let mut n = 0;
        let env = Env::new(|| 0.0, move || { n += 1; format!("{n:08x}-0000-4000-8000-000000000000") }, |_| {});
        assert_eq!(env.short_id(|id| id == "00000001"), "00000002");
    }
}
