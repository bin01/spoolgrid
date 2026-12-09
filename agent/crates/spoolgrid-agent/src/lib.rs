//! # spoolgrid-agent
//!
//! The SpoolGrid local packing-station agent. It keeps one outbound
//! WebSocket to the warehouse's `SiteRelayDO`, receives `job.dispatch`
//! messages and drives real hardware:
//!
//! * Zebra printers over raw TCP 9100 with `~HS` host-status verification
//!   ([`transports::tcp9100`]),
//! * OS print queues through CUPS ([`transports::cups`]),
//! * USB HID shipping scales ([`scale`]).
//!
//! Wire types in [`protocol`] mirror `@spoolgrid/protocol` exactly.

pub mod blob;
pub mod config;
pub mod enroll;
pub mod protocol;
pub mod relay_client;
pub mod scale;
#[doc(hidden)]
pub mod testing;
pub mod transports;

/// Version reported in `agent.hello`.
pub const AGENT_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Milliseconds since the Unix epoch.
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
