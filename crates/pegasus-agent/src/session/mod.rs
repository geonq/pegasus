pub mod json;
pub mod writer;

pub use json::Value;
pub use writer::{SessionFile, load_entries};

pub const CURRENT_SESSION_VERSION: u32 = 3;
