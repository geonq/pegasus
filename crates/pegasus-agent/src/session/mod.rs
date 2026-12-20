pub mod compact;
mod branch;
mod context;
pub mod env;
pub mod json;
pub mod time;
pub mod tree;
pub mod writer;

pub use context::{Leaf, ProjectedEntry, Projection, build_context_entries, build_session_path, build_session_projection, content_text, current_system_message, entry_to_context_messages, project_context_entry};
pub use env::Env;
pub use json::Value;
pub use tree::{BranchSummary, ForkPosition, NavigateOptions, NavigateResult, NewSessionOptions, SessionManager, Tree, TreeNode, assert_valid_session_id};
pub use writer::{SessionFile, load_entries};

pub const CURRENT_SESSION_VERSION: u32 = 3;
