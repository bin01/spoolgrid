//! The agent's core loop: one outbound WebSocket to `SiteRelayDO`, per-printer
//! job queues, safe RPCs and telemetry.
//!
//! ## Guarantees
//!
//! * **No interleaving** — each printer has its own worker task and an I/O
//!   lock, so two jobs (or a job and an RPC) never share a TCP 9100 stream.
//!   Different printers print concurrently.
//! * **No lost acknowledgements** — `job.ack` and `rpc.result` produced while
//!   the socket is down are buffered and flushed after the next
//!   `agent.hello`.
//! * **No duplicate labels on redelivery** — a `job.dispatch` for a job that
//!   is already printing is ignored, and one for a job that already printed
//!   is answered with the stored ack instead of printing again.
//! * **Honest confirmation** — the ack carries exactly what the transport
//!   observed (`device_verified_printed`, `spooled_to_os`,
//!   `held_printer_fault`, `failed`).

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use thiserror::Error;
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::AUTHORIZATION;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message;
use url::Url;

use crate::blob::BlobFetcher;
use crate::config::{slug, AgentConfig, PrinterConfig};
use crate::protocol::{
    AgentHello, AgentToRelayMessage, ConfirmationTier, DispatchFormat, HelloPrinter, JobAck,
    JobAckStatus, JobDispatch, PrinterCapabilities, PrinterHealthStatus, PrinterProtocol,
    PrinterTelemetry, PrinterTelemetryUpdate, PrinterTransport, RelayToAgentMessage, RpcInvoke,
    RpcResult, SafeRpcAction,
};
use crate::transports::cups::{CupsBackend, CupsPrintRequest, CupsPrinter};
use crate::transports::tcp9100::{HostStatusReply, Tcp9100Transport};
use crate::{now_ms, AGENT_VERSION};

/// How many finished jobs are remembered for redelivery de-duplication.
const JOB_LEDGER_CAPACITY: usize = 4096;

#[derive(Debug, Error)]
pub enum AgentError {
    #[error("invalid relay url `{0}`")]
    InvalidRelayUrl(String),
    #[error("api_key contains characters that cannot be sent in an HTTP header")]
    InvalidApiKey,
    #[error(transparent)]
    Blob(#[from] crate::blob::BlobError),
    #[error(transparent)]
    Config(#[from] crate::config::ConfigError),
}

/// Tunables of the agent loop. Defaults are production values; tests shrink
/// the intervals.
#[derive(Debug, Clone)]
pub struct AgentOptions {
    pub tcp: Tcp9100Transport,
    pub cups: CupsBackend,
    /// Interval of the `"ping"` text frame. `SiteRelayDO` answers `"pong"`
    /// via `setWebSocketAutoResponse` without waking the Durable Object.
    pub ping_interval: Duration,
    /// Reconnect when nothing (not even a pong) arrives for this long.
    pub idle_timeout: Duration,
    pub connect_timeout: Duration,
    pub backoff_initial: Duration,
    pub backoff_max: Duration,
    /// How often idle Zebra printers are polled with `~HS`.
    pub telemetry_interval: Duration,
    /// On shutdown, how long to wait for in-flight jobs and their acks.
    pub shutdown_grace: Duration,
}

impl Default for AgentOptions {
    fn default() -> Self {
        Self {
            tcp: Tcp9100Transport::default(),
            cups: CupsBackend::default(),
            ping_interval: Duration::from_secs(25),
            idle_timeout: Duration::from_secs(70),
            connect_timeout: Duration::from_secs(15),
            backoff_initial: Duration::from_secs(1),
            backoff_max: Duration::from_secs(60),
            telemetry_interval: Duration::from_secs(30),
            shutdown_grace: Duration::from_secs(10),
        }
    }
}

/// How a printer is physically reached.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrinterBackend {
    /// Raw socket, usually port 9100.
    Tcp9100 { host: String, port: u16 },
    /// A CUPS queue; `raw` bypasses filters for ZPL / ESC/POS queues.
    Cups { queue: String, raw: bool },
}

/// A printer this agent advertises in `agent.hello`.
#[derive(Debug, Clone, PartialEq)]
pub struct PrinterSpec {
    pub printer_id: String,
    pub name: String,
    pub model: String,
    pub roles: Vec<String>,
    pub station_id: Option<String>,
    pub capabilities: PrinterCapabilities,
    pub backend: PrinterBackend,
}

impl PrinterSpec {
    /// A statically configured TCP 9100 printer.
    pub fn from_config(printer: &PrinterConfig) -> Self {
        let is_zpl = printer.protocol == PrinterProtocol::Zpl;
        Self {
            printer_id: printer.printer_id(),
            name: printer.name.clone(),
            model: printer.model.clone(),
            roles: printer.roles.clone(),
            station_id: printer.station_id.clone(),
            capabilities: PrinterCapabilities {
                protocol: printer.protocol,
                transport: PrinterTransport::Tcp9100,
                dpi: printer.dpi,
                media_width_mm: printer.media_width_mm,
                media_height_mm: None,
                // Only Zebra `~HS` lets the agent see the device's own state.
                supports_device_verification: is_zpl,
            },
            backend: PrinterBackend::Tcp9100 {
                host: printer.host.clone(),
                port: printer.port,
            },
        }
    }

    /// An auto-discovered CUPS queue. Never device-verifiable.
    pub fn from_cups(printer: &CupsPrinter) -> Self {
        let inferred = printer.infer_capabilities();
        let role = match inferred.protocol {
            PrinterProtocol::Zpl | PrinterProtocol::RasterThermal | PrinterProtocol::Tspl => {
                "shipping_label_4x6"
            }
            PrinterProtocol::Escpos => "receipt",
            PrinterProtocol::PdfLaser => "packing_slip",
        };
        Self {
            printer_id: format!("cups-{}", slug(&printer.queue)),
            name: printer.queue.clone(),
            model: inferred.model,
            roles: vec![role.to_string()],
            station_id: None,
            capabilities: PrinterCapabilities {
                protocol: inferred.protocol,
                transport: PrinterTransport::CupsIpp,
                dpi: inferred.dpi,
                media_width_mm: inferred.media_width_mm,
                media_height_mm: None,
                supports_device_verification: false,
            },
            backend: PrinterBackend::Cups {
                queue: printer.queue.clone(),
                raw: inferred.raw,
            },
        }
    }
}

/// Configured printers plus (optionally) discovered OS queues. Configured
/// printers win when ids collide.
pub async fn collect_printers(config: &AgentConfig, cups: &CupsBackend) -> Vec<PrinterSpec> {
    let mut printers: Vec<PrinterSpec> =
        config.printers.iter().map(PrinterSpec::from_config).collect();
    if config.discover_os_printers {
        for discovered in cups.discover().await {
            let spec = PrinterSpec::from_cups(&discovered);
            if printers.iter().all(|p| p.printer_id != spec.printer_id) {
                printers.push(spec);
            }
        }
    }
    printers
}

/// `{relay_url}/v1/ws/agent?location_id=..&station_id=..&agent_id=..&location_hint=..&token=..`
pub fn build_agent_ws_url(config: &AgentConfig) -> Result<Url, AgentError> {
    let invalid = || AgentError::InvalidRelayUrl(config.relay_url.clone());
    let mut url = Url::parse(&config.relay_url).map_err(|_| invalid())?;
    let scheme = match url.scheme() {
        "ws" | "http" => "ws",
        "wss" | "https" => "wss",
        _ => return Err(invalid()),
    };
    url.set_scheme(scheme).map_err(|_| invalid())?;
    let base_path = url.path().trim_end_matches('/').to_string();
    url.set_path(&format!("{base_path}/v1/ws/agent"));
    url.set_fragment(None);
    url.query_pairs_mut()
        .clear()
        .append_pair("location_id", &config.location_id)
        .append_pair("station_id", &config.station_id)
        .append_pair("agent_id", &config.agent_id)
        .append_pair("location_hint", config.location_hint.as_str())
        .append_pair("token", &config.api_key);
    Ok(url)
}

/// Exponential backoff with jitter: the delay is drawn from the upper half of
/// `min(max, initial * 2^attempt)`, so reconnect storms after a relay deploy
/// spread out while never retrying instantly. `jitter` is in `[0, 1)`.
pub fn backoff_delay(attempt: u32, initial: Duration, max: Duration, jitter: f64) -> Duration {
    let ceiling = initial
        .saturating_mul(2u32.saturating_pow(attempt.min(20)))
        .min(max);
    let jitter = jitter.clamp(0.0, 1.0);
    ceiling.mul_f64(0.5 + 0.5 * jitter)
}

struct ManagedPrinter {
    spec: PrinterSpec,
    /// Serialises every byte written to the device (jobs, RPCs, polling).
    io_lock: tokio::sync::Mutex<()>,
    /// Last telemetry published to the relay.
    telemetry: Mutex<Option<PrinterTelemetry>>,
}

struct QueuedJob {
    dispatch: JobDispatch,
    received_at: Instant,
}

enum LedgerEntry {
    InProgress,
    Done(JobAck),
}

/// Remembers recent jobs so a redelivered dispatch never prints twice.
#[derive(Default)]
struct JobLedger {
    entries: HashMap<String, LedgerEntry>,
    order: VecDeque<String>,
}

enum Admission {
    /// First sighting (or a retry after a non-printed outcome): print it.
    Accept,
    /// Already printing; drop the duplicate.
    AlreadyInProgress,
    /// Already printed; re-send this ack.
    AlreadyPrinted(JobAck),
}

impl JobLedger {
    fn admit(&mut self, job_id: &str) -> Admission {
        match self.entries.get(job_id) {
            Some(LedgerEntry::InProgress) => Admission::AlreadyInProgress,
            Some(LedgerEntry::Done(ack)) if ack.status.is_printed() => {
                Admission::AlreadyPrinted(ack.clone())
            }
            // Held or failed jobs are legitimately re-dispatched by the
            // relay once the fault clears.
            Some(LedgerEntry::Done(_)) => {
                self.entries
                    .insert(job_id.to_string(), LedgerEntry::InProgress);
                Admission::Accept
            }
            None => {
                self.entries
                    .insert(job_id.to_string(), LedgerEntry::InProgress);
                self.order.push_back(job_id.to_string());
                while self.order.len() > JOB_LEDGER_CAPACITY {
                    if let Some(oldest) = self.order.pop_front() {
                        self.entries.remove(&oldest);
                    }
                }
                Admission::Accept
            }
        }
    }

    fn complete(&mut self, ack: &JobAck) {
        if let Some(entry) = self.entries.get_mut(&ack.job_id) {
            *entry = LedgerEntry::Done(ack.clone());
        }
    }
}

struct Shared {
    config: AgentConfig,
    options: AgentOptions,
    printers: Vec<Arc<ManagedPrinter>>,
    queues: HashMap<String, mpsc::UnboundedSender<QueuedJob>>,
    blob: BlobFetcher,
    outbox: mpsc::UnboundedSender<AgentToRelayMessage>,
    ledger: Mutex<JobLedger>,
    /// Jobs and RPCs currently executing or queued.
    in_flight: AtomicUsize,
}

impl Shared {
    fn printer(&self, printer_id: &str) -> Option<&Arc<ManagedPrinter>> {
        self.printers
            .iter()
            .find(|p| p.spec.printer_id == printer_id)
    }

    fn send(&self, message: AgentToRelayMessage) {
        // The receiver lives as long as the agent loop; a send error only
        // happens during teardown.
        let _ = self.outbox.send(message);
    }

    /// Publishes telemetry when the device state changed (or `force`).
    fn publish_telemetry(&self, printer: &ManagedPrinter, telemetry: PrinterTelemetry, force: bool) {
        let mut cached = printer.telemetry.lock().unwrap();
        let changed = cached.as_ref().is_none_or(|prev| !prev.same_state(&telemetry));
        *cached = Some(telemetry.clone());
        drop(cached);
        if changed || force {
            self.send(AgentToRelayMessage::PrinterTelemetry(PrinterTelemetryUpdate {
                printer_id: printer.spec.printer_id.clone(),
                telemetry,
            }));
        }
    }
}

/// Samples a printer's current state. Must be called with the I/O lock held.
async fn sample_telemetry(shared: &Shared, printer: &ManagedPrinter) -> PrinterTelemetry {
    let offline = || PrinterTelemetry::simple(PrinterHealthStatus::Offline, now_ms());
    match &printer.spec.backend {
        PrinterBackend::Tcp9100 { host, port } => {
            if printer.spec.capabilities.protocol == PrinterProtocol::Zpl {
                match shared.options.tcp.query_host_status_reply(host, *port).await {
                    Ok(reply) => reply.telemetry(now_ms()),
                    Err(error) => {
                        tracing::debug!(printer = %printer.spec.printer_id, %error, "~HS failed");
                        offline()
                    }
                }
            } else {
                // Write-only devices: reachability is all that can be known.
                match shared.options.tcp.send_raw(host, *port, &[]).await {
                    Ok(()) => PrinterTelemetry::simple(PrinterHealthStatus::Online, now_ms()),
                    Err(_) => offline(),
                }
            }
        }
        PrinterBackend::Cups { queue, .. } => {
            let queues = shared.options.cups.discover().await;
            match queues.iter().find(|q| &q.queue == queue) {
                Some(q) if q.enabled => {
                    PrinterTelemetry::simple(PrinterHealthStatus::Online, now_ms())
                }
                Some(_) => PrinterTelemetry {
                    paused: true,
                    ..PrinterTelemetry::simple(PrinterHealthStatus::Paused, now_ms())
                },
                None => offline(),
            }
        }
    }
}

async fn build_hello(shared: &Shared) -> AgentToRelayMessage {
    let samples = shared.printers.iter().map(|printer| async move {
        // A printer that is mid-job keeps its last known state rather than
        // delaying the handshake behind the print.
        let telemetry = match printer.io_lock.try_lock() {
            Ok(_guard) => {
                let fresh = sample_telemetry(shared, printer).await;
                *printer.telemetry.lock().unwrap() = Some(fresh.clone());
                fresh
            }
            Err(_) => printer
                .telemetry
                .lock()
                .unwrap()
                .clone()
                .unwrap_or_else(|| PrinterTelemetry::simple(PrinterHealthStatus::Online, now_ms())),
        };
        HelloPrinter {
            printer_id: printer.spec.printer_id.clone(),
            station_id: printer.spec.station_id.clone(),
            name: printer.spec.name.clone(),
            model: printer.spec.model.clone(),
            roles: printer.spec.roles.clone(),
            capabilities: printer.spec.capabilities.clone(),
            telemetry,
        }
    });
    let printers = futures_util::future::join_all(samples).await;
    AgentToRelayMessage::AgentHello(AgentHello {
        agent_id: shared.config.agent_id.clone(),
        station_id: shared.config.station_id.clone(),
        agent_version: AGENT_VERSION.to_string(),
        os: std::env::consts::OS.to_string(),
        printers,
    })
}

/// Decodes or downloads the document for a dispatch. `Err` is the
/// `fault_reason` of a failed ack.
async fn resolve_payload(shared: &Shared, dispatch: &JobDispatch) -> Result<Vec<u8>, String> {
    let bytes = match (&dispatch.payload_inline, &dispatch.blob_path) {
        (Some(inline), _) => match dispatch.format {
            DispatchFormat::Zpl | DispatchFormat::RasterInstructions => inline.clone().into_bytes(),
            DispatchFormat::Pdf | DispatchFormat::Escpos => base64::engine::general_purpose::STANDARD
                .decode(inline.trim())
                .map_err(|e| format!("payload_decode_failed: {e}"))?,
        },
        (None, Some(path)) => shared
            .blob
            .fetch_verified(path, dispatch.blob_sha256.as_deref())
            .await
            .map_err(|e| {
                tracing::warn!(job_id = %dispatch.job_id, error = %e, "blob rejected");
                format!("{}: {e}", e.fault_reason())
            })?,
        (None, None) => return Err("missing_payload".to_string()),
    };
    if bytes.is_empty() {
        return Err("empty_payload".to_string());
    }
    Ok(bytes)
}

struct Execution {
    status: JobAckStatus,
    confirmation_tier: Option<ConfirmationTier>,
    fault_reason: Option<String>,
    host_status: Option<HostStatusReply>,
}

impl Execution {
    fn failed(reason: impl Into<String>) -> Self {
        Self {
            status: JobAckStatus::Failed,
            confirmation_tier: None,
            fault_reason: Some(reason.into()),
            host_status: None,
        }
    }

    fn spooled() -> Self {
        Self {
            status: JobAckStatus::SpooledToOs,
            confirmation_tier: Some(ConfirmationTier::SpooledToOs),
            fault_reason: None,
            host_status: None,
        }
    }
}

/// Sends `payload` to the device. Must be called with the I/O lock held.
async fn drive_hardware(
    shared: &Shared,
    printer: &ManagedPrinter,
    dispatch: &JobDispatch,
    payload: &[u8],
) -> Execution {
    let copies = dispatch.copies.clamp(1, 100);
    let protocol = printer.spec.capabilities.protocol;
    let crop_requested = dispatch
        .transcode_instructions
        .as_ref()
        .is_some_and(|t| t.crop_to_4x6 == Some(true));

    // Conversions this build cannot perform are failed explicitly. Printing
    // an unconverted document would produce a wrong label that looks like a
    // success.
    match dispatch.format {
        DispatchFormat::RasterInstructions => {
            return Execution::failed(
                "unsupported_by_agent: ZPL rasterization for raster thermal printers is not available in this agent build",
            );
        }
        DispatchFormat::Pdf if protocol == PrinterProtocol::Zpl => {
            return Execution::failed(
                "unsupported_by_agent: PDF to ZPL rasterization is not available in this agent build",
            );
        }
        DispatchFormat::Pdf if crop_requested => {
            return Execution::failed(
                "unsupported_by_agent: PDF crop_to_4x6 is not available in this agent build",
            );
        }
        _ => {}
    }

    match (&printer.spec.backend, dispatch.format) {
        (PrinterBackend::Tcp9100 { host, port }, DispatchFormat::Zpl)
            if protocol == PrinterProtocol::Zpl =>
        {
            let outcome = shared
                .options
                .tcp
                .print_and_verify(host, *port, payload, copies)
                .await;
            Execution {
                status: outcome.status,
                confirmation_tier: outcome.confirmation_tier,
                fault_reason: outcome.fault_reason,
                host_status: outcome.host_status,
            }
        }
        (PrinterBackend::Tcp9100 { host, port }, DispatchFormat::Escpos)
            if protocol == PrinterProtocol::Escpos =>
        {
            // ESC/POS over a raw socket is write-only: delivery is the
            // strongest claim available.
            let mut stream = Vec::with_capacity(payload.len() * copies as usize);
            for _ in 0..copies {
                stream.extend_from_slice(payload);
            }
            match shared.options.tcp.send_raw(host, *port, &stream).await {
                Ok(()) => Execution::spooled(),
                Err(e) => Execution::failed(format!("printer_unreachable: {e}")),
            }
        }
        (PrinterBackend::Cups { queue, raw }, format) => {
            let payload_is_raw = matches!(format, DispatchFormat::Zpl | DispatchFormat::Escpos);
            if payload_is_raw != *raw {
                return Execution::failed(format!(
                    "unsupported_by_agent: {format:?} payload does not match CUPS queue `{queue}`"
                ));
            }
            let request = CupsPrintRequest {
                queue,
                copies,
                raw: *raw,
                title: Some(&dispatch.job_id),
            };
            match shared.options.cups.print(&request, payload).await {
                Ok(job) => {
                    tracing::info!(job_id = %dispatch.job_id, cups_request = ?job.request_id, "spooled to CUPS");
                    Execution::spooled()
                }
                Err(e) => Execution::failed(format!("spooler_rejected: {e}")),
            }
        }
        (PrinterBackend::Tcp9100 { .. }, format) => Execution::failed(format!(
            "unsupported_by_agent: {format:?} payload cannot be sent to a {protocol:?} TCP 9100 printer"
        )),
    }
}

async fn execute_job(shared: &Shared, printer: &ManagedPrinter, job: QueuedJob) -> JobAck {
    let QueuedJob {
        dispatch,
        received_at,
    } = job;
    let ack = |execution: Execution, agent_ms: u64, hardware_ms: Option<u64>| JobAck {
        job_id: dispatch.job_id.clone(),
        status: execution.status,
        confirmation_tier: execution.confirmation_tier,
        fault_reason: execution.fault_reason,
        agent_ms: Some(agent_ms),
        hardware_ms,
    };

    let payload = match resolve_payload(shared, &dispatch).await {
        Ok(payload) => payload,
        Err(reason) => {
            let agent_ms = received_at.elapsed().as_millis() as u64;
            return ack(Execution::failed(reason), agent_ms, None);
        }
    };

    let _io = printer.io_lock.lock().await;
    // agent_ms: receive, queue, decode/download. hardware_ms: spool to
    // device confirmation.
    let agent_ms = received_at.elapsed().as_millis() as u64;
    let hardware_started = Instant::now();
    let mut execution = drive_hardware(shared, printer, &dispatch, &payload).await;
    let hardware_ms = hardware_started.elapsed().as_millis() as u64;

    if let Some(reply) = execution.host_status.take() {
        // A fault is always published so the relay's view matches the ack.
        let force = execution.status == JobAckStatus::HeldPrinterFault;
        shared.publish_telemetry(printer, reply.telemetry(now_ms()), force);
    }
    tracing::info!(
        job_id = %dispatch.job_id,
        printer = %printer.spec.printer_id,
        status = ?execution.status,
        fault = execution.fault_reason.as_deref().unwrap_or(""),
        agent_ms,
        hardware_ms,
        "job finished"
    );
    ack(execution, agent_ms, Some(hardware_ms))
}

/// One worker per printer: strictly sequential, so jobs for the same device
/// never interleave.
async fn printer_worker(
    shared: Arc<Shared>,
    printer: Arc<ManagedPrinter>,
    mut jobs: mpsc::UnboundedReceiver<QueuedJob>,
) {
    while let Some(job) = jobs.recv().await {
        let ack = execute_job(&shared, &printer, job).await;
        shared.ledger.lock().unwrap().complete(&ack);
        shared.send(AgentToRelayMessage::JobAck(ack));
        shared.in_flight.fetch_sub(1, Ordering::SeqCst);
    }
}

fn handle_dispatch(shared: &Arc<Shared>, dispatch: JobDispatch, received_at: Instant) {
    let failed = |reason: &str| {
        AgentToRelayMessage::JobAck(JobAck {
            job_id: dispatch.job_id.clone(),
            status: JobAckStatus::Failed,
            confirmation_tier: None,
            fault_reason: Some(reason.to_string()),
            agent_ms: Some(received_at.elapsed().as_millis() as u64),
            hardware_ms: None,
        })
    };
    let Some(queue) = shared.queues.get(&dispatch.printer_id) else {
        tracing::warn!(job_id = %dispatch.job_id, printer = %dispatch.printer_id, "dispatch for unknown printer");
        shared.send(failed("unknown_printer"));
        return;
    };
    let admission = shared.ledger.lock().unwrap().admit(&dispatch.job_id);
    match admission {
        Admission::AlreadyInProgress => {
            tracing::info!(job_id = %dispatch.job_id, "duplicate dispatch ignored; job is printing");
        }
        Admission::AlreadyPrinted(ack) => {
            tracing::info!(job_id = %dispatch.job_id, "duplicate dispatch; re-sending stored ack");
            shared.send(AgentToRelayMessage::JobAck(ack));
        }
        Admission::Accept => {
            shared.in_flight.fetch_add(1, Ordering::SeqCst);
            let job_id = dispatch.job_id.clone();
            if queue
                .send(QueuedJob {
                    dispatch,
                    received_at,
                })
                .is_err()
            {
                shared.in_flight.fetch_sub(1, Ordering::SeqCst);
                tracing::error!(%job_id, "printer worker is gone");
            }
        }
    }
}

async fn execute_rpc(shared: &Shared, invoke: &RpcInvoke) -> RpcResult {
    let result = |ok: bool, message: String, details: Option<serde_json::Map<String, serde_json::Value>>| RpcResult {
        rpc_id: invoke.rpc_id.clone(),
        ok,
        message,
        details,
    };
    let Some(printer) = shared.printer(&invoke.printer_id) else {
        return result(false, format!("unknown printer `{}`", invoke.printer_id), None);
    };
    let _io = printer.io_lock.lock().await;
    match &printer.spec.backend {
        PrinterBackend::Tcp9100 { host, port }
            if printer.spec.capabilities.protocol == PrinterProtocol::Zpl =>
        {
            match shared.options.tcp.send_safe_rpc(host, *port, invoke.action).await {
                Ok(outcome) => {
                    let mut details = serde_json::Map::new();
                    details.insert("command".into(), outcome.command.into());
                    if let Some(reply) = &outcome.host_status {
                        let telemetry = reply.telemetry(now_ms());
                        details.insert("status".into(), telemetry.status.as_str().into());
                        details.insert(
                            "formats_in_buffer".into(),
                            reply.status.formats_in_buffer.into(),
                        );
                        shared.publish_telemetry(printer, telemetry, true);
                    }
                    result(true, format!("sent {}", outcome.command), Some(details))
                }
                Err(e) => result(false, e.to_string(), None),
            }
        }
        _ if invoke.action == SafeRpcAction::RefreshTelemetry => {
            let telemetry = sample_telemetry(shared, printer).await;
            let mut details = serde_json::Map::new();
            details.insert("status".into(), telemetry.status.as_str().into());
            shared.publish_telemetry(printer, telemetry, true);
            result(true, "telemetry refreshed".into(), Some(details))
        }
        _ => result(
            false,
            format!(
                "{:?} is only supported on Zebra TCP 9100 printers",
                invoke.action
            ),
            None,
        ),
    }
}

fn handle_rpc(shared: &Arc<Shared>, invoke: RpcInvoke) {
    let shared = shared.clone();
    shared.in_flight.fetch_add(1, Ordering::SeqCst);
    tokio::spawn(async move {
        let result = execute_rpc(&shared, &invoke).await;
        shared.send(AgentToRelayMessage::RpcResult(result));
        shared.in_flight.fetch_sub(1, Ordering::SeqCst);
    });
}

/// Polls idle Zebra printers so fault and recovery transitions reach the
/// relay (an `online` transition is what auto-resumes held jobs).
async fn telemetry_poller(shared: Arc<Shared>, mut shutdown: watch::Receiver<bool>) {
    let mut ticker = tokio::time::interval(shared.options.telemetry_interval);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    ticker.tick().await; // the hello already carried a fresh sample
    loop {
        tokio::select! {
            _ = ticker.tick() => {}
            _ = shutdown.changed() => return,
        }
        for printer in &shared.printers {
            let is_zebra = matches!(printer.spec.backend, PrinterBackend::Tcp9100 { .. })
                && printer.spec.capabilities.protocol == PrinterProtocol::Zpl;
            if !is_zebra {
                continue;
            }
            // Never contend with a print; busy printers report via their job.
            let Ok(_io) = printer.io_lock.try_lock() else {
                continue;
            };
            let telemetry = sample_telemetry(&shared, printer).await;
            shared.publish_telemetry(printer, telemetry, false);
        }
    }
}

#[cfg(feature = "usb-hid")]
fn spawn_scale_task(shared: Arc<Shared>, stop: Arc<AtomicBool>) {
    use crate::scale::{hid, run_scale_loop, ScaleEvent, ScaleIdentity};
    if !shared.config.scales.enabled {
        return;
    }
    let poll = Duration::from_millis(shared.config.scales.poll_interval_ms);
    tokio::task::spawn_blocking(move || {
        while !stop.load(Ordering::Relaxed) {
            match hid::open_first_scale() {
                Ok(mut source) => {
                    let identity = ScaleIdentity {
                        scale_id: source.scale_id.clone(),
                        agent_id: shared.config.agent_id.clone(),
                        location_id: shared.config.location_id.clone(),
                        station_id: shared.config.station_id.clone(),
                        model: source.model.clone(),
                    };
                    tracing::info!(scale = %identity.scale_id, model = %identity.model, "scale connected");
                    let result = run_scale_loop(&mut source, &identity, poll, &stop, now_ms, |event| {
                        match event {
                            ScaleEvent::Reading(reading) => shared.send(
                                AgentToRelayMessage::ScaleReading(
                                    crate::protocol::ScaleReadingMessage { reading },
                                ),
                            ),
                            ScaleEvent::Condition(status) => {
                                tracing::warn!(status = status.as_str(), "scale condition")
                            }
                        }
                    });
                    if let Err(error) = result {
                        tracing::warn!(%error, "scale disconnected");
                    }
                }
                Err(error) => tracing::debug!(%error, "no scale available"),
            }
            // Re-scan for a (re)plugged scale every few seconds.
            for _ in 0..50 {
                if stop.load(Ordering::Relaxed) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        }
    });
}

#[cfg(not(feature = "usb-hid"))]
fn spawn_scale_task(shared: Arc<Shared>, _stop: Arc<AtomicBool>) {
    if shared.config.scales.enabled {
        tracing::warn!(
            "scales.enabled is set but this build has no USB HID support; rebuild with `--features usb-hid`"
        );
    }
}

enum SessionEnd {
    Shutdown,
    Disconnected(String),
}

type WsStream = tokio_tungstenite::WebSocketStream<
    tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
>;

async fn connect(shared: &Shared) -> Result<WsStream, String> {
    let url = build_agent_ws_url(&shared.config).map_err(|e| e.to_string())?;
    let mut request = url
        .as_str()
        .into_client_request()
        .map_err(|e| format!("invalid websocket request: {e}"))?;
    let bearer = HeaderValue::from_str(&format!("Bearer {}", shared.config.api_key))
        .map_err(|_| AgentError::InvalidApiKey.to_string())?;
    request.headers_mut().insert(AUTHORIZATION, bearer);
    match tokio::time::timeout(
        shared.options.connect_timeout,
        tokio_tungstenite::connect_async(request),
    )
    .await
    {
        Ok(Ok((stream, _response))) => Ok(stream),
        Ok(Err(e)) => Err(e.to_string()),
        Err(_) => Err("timed out connecting to relay".to_string()),
    }
}

/// Runs one connected session until the socket drops or shutdown is asked.
async fn run_session(
    shared: &Arc<Shared>,
    ws: WsStream,
    outbox: &mut mpsc::UnboundedReceiver<AgentToRelayMessage>,
    pending: &mut VecDeque<AgentToRelayMessage>,
    shutdown: &mut watch::Receiver<bool>,
) -> SessionEnd {
    let (mut sink, mut stream) = ws.split();
    macro_rules! send_or_end {
        ($message:expr) => {
            if let Err(e) = sink.send(Message::text($message.to_json())).await {
                return SessionEnd::Disconnected(format!("send failed: {e}"));
            }
        };
    }

    // Anything produced while offline: keep acks/results, drop stale samples.
    while let Ok(message) = outbox.try_recv() {
        if message.is_durable() {
            pending.push_back(message);
        }
    }

    // Hello first so the relay knows the printers the acks refer to.
    let hello = build_hello(shared).await;
    send_or_end!(hello);
    while let Some(message) = pending.front() {
        send_or_end!(message);
        pending.pop_front();
    }

    let mut ping = tokio::time::interval(shared.options.ping_interval);
    ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    ping.tick().await;
    let mut last_heard = Instant::now();

    loop {
        let idle_deadline = tokio::time::Instant::from_std(last_heard + shared.options.idle_timeout);
        tokio::select! {
            _ = shutdown.changed() => {
                // Let in-flight prints finish and report before closing.
                let deadline = tokio::time::Instant::now() + shared.options.shutdown_grace;
                loop {
                    while let Ok(message) = outbox.try_recv() {
                        if sink.send(Message::text(message.to_json())).await.is_err() {
                            if message.is_durable() {
                                pending.push_back(message);
                            }
                            return SessionEnd::Shutdown;
                        }
                    }
                    if shared.in_flight.load(Ordering::SeqCst) == 0 && outbox.is_empty() {
                        break;
                    }
                    if tokio::time::Instant::now() >= deadline {
                        tracing::warn!("shutdown grace period elapsed with jobs still in flight");
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                let _ = sink.send(Message::Close(None)).await;
                let _ = sink.close().await;
                return SessionEnd::Shutdown;
            }
            _ = ping.tick() => {
                if let Err(e) = sink.send(Message::text("ping")).await {
                    return SessionEnd::Disconnected(format!("ping failed: {e}"));
                }
            }
            _ = tokio::time::sleep_until(idle_deadline) => {
                return SessionEnd::Disconnected(format!(
                    "no traffic from relay for {:?}",
                    shared.options.idle_timeout
                ));
            }
            outgoing = outbox.recv() => {
                let Some(message) = outgoing else {
                    return SessionEnd::Shutdown;
                };
                if let Err(e) = sink.send(Message::text(message.to_json())).await {
                    if message.is_durable() {
                        pending.push_back(message);
                    }
                    return SessionEnd::Disconnected(format!("send failed: {e}"));
                }
            }
            incoming = stream.next() => {
                let frame = match incoming {
                    Some(Ok(frame)) => frame,
                    Some(Err(e)) => return SessionEnd::Disconnected(e.to_string()),
                    None => return SessionEnd::Disconnected("relay closed the connection".into()),
                };
                last_heard = Instant::now();
                let received_at = last_heard;
                match frame {
                    Message::Text(text) => {
                        let text = text.as_str();
                        if text == "pong" {
                            continue;
                        }
                        match serde_json::from_str::<RelayToAgentMessage>(text) {
                            Ok(RelayToAgentMessage::RelayWelcome(welcome)) => {
                                tracing::info!(
                                    location_id = %welcome.location_id,
                                    clock_skew_ms = now_ms() - welcome.server_time_ms,
                                    "relay welcomed agent"
                                );
                            }
                            Ok(RelayToAgentMessage::JobDispatch(dispatch)) => {
                                handle_dispatch(shared, dispatch, received_at);
                            }
                            Ok(RelayToAgentMessage::RpcInvoke(invoke)) => {
                                handle_rpc(shared, invoke);
                            }
                            Err(error) => {
                                tracing::warn!(%error, "ignoring unrecognised relay message");
                            }
                        }
                    }
                    Message::Close(frame) => {
                        return SessionEnd::Disconnected(format!("relay sent close: {frame:?}"));
                    }
                    // Protocol-level pings are answered by tungstenite.
                    _ => {}
                }
            }
        }
    }
}

/// Runs the agent with printers from the config plus discovered OS queues
/// until `shutdown` flips to `true`.
pub async fn run_agent(
    config: AgentConfig,
    options: AgentOptions,
    shutdown: watch::Receiver<bool>,
) -> Result<(), AgentError> {
    let printers = collect_printers(&config, &options.cups).await;
    run_agent_with_printers(config, options, printers, shutdown).await
}

/// Like [`run_agent`] with an explicit printer list.
pub async fn run_agent_with_printers(
    config: AgentConfig,
    options: AgentOptions,
    printers: Vec<PrinterSpec>,
    mut shutdown: watch::Receiver<bool>,
) -> Result<(), AgentError> {
    config.validate()?;
    build_agent_ws_url(&config)?;
    if HeaderValue::from_str(&format!("Bearer {}", config.api_key)).is_err() {
        return Err(AgentError::InvalidApiKey);
    }
    let blob = BlobFetcher::new(&config.relay_url)?;
    let (outbox_tx, mut outbox_rx) = mpsc::unbounded_channel();

    let printers: Vec<Arc<ManagedPrinter>> = printers
        .into_iter()
        .map(|spec| {
            Arc::new(ManagedPrinter {
                spec,
                io_lock: tokio::sync::Mutex::new(()),
                telemetry: Mutex::new(None),
            })
        })
        .collect();
    let mut queues = HashMap::new();
    let mut receivers = Vec::new();
    for printer in &printers {
        let (tx, rx) = mpsc::unbounded_channel();
        queues.insert(printer.spec.printer_id.clone(), tx);
        receivers.push((printer.clone(), rx));
    }

    tracing::info!(
        agent_id = %config.agent_id,
        station_id = %config.station_id,
        printers = printers.len(),
        maintenance_window_open = config.maintenance_window.is_open_now(),
        "agent starting"
    );

    let shared = Arc::new(Shared {
        config,
        options,
        printers,
        queues,
        blob,
        outbox: outbox_tx,
        ledger: Mutex::new(JobLedger::default()),
        in_flight: AtomicUsize::new(0),
    });

    let mut tasks = Vec::new();
    for (printer, rx) in receivers {
        tasks.push(tokio::spawn(printer_worker(shared.clone(), printer, rx)));
    }
    tasks.push(tokio::spawn(telemetry_poller(
        shared.clone(),
        shutdown.clone(),
    )));
    let scale_stop = Arc::new(AtomicBool::new(false));
    spawn_scale_task(shared.clone(), scale_stop.clone());

    let mut pending: VecDeque<AgentToRelayMessage> = VecDeque::new();
    let mut attempt: u32 = 0;
    loop {
        if *shutdown.borrow() {
            break;
        }
        let connected = tokio::select! {
            result = connect(&shared) => result,
            _ = shutdown.changed() => break,
        };
        match connected {
            Ok(ws) => {
                tracing::info!(relay = %shared.config.relay_url, "connected to relay");
                attempt = 0;
                match run_session(&shared, ws, &mut outbox_rx, &mut pending, &mut shutdown).await {
                    SessionEnd::Shutdown => break,
                    SessionEnd::Disconnected(reason) => {
                        tracing::warn!(%reason, "relay connection lost");
                    }
                }
            }
            Err(error) => tracing::warn!(%error, attempt, "cannot connect to relay"),
        }
        let delay = backoff_delay(
            attempt,
            shared.options.backoff_initial,
            shared.options.backoff_max,
            fastrand::f64(),
        );
        attempt = attempt.saturating_add(1);
        tracing::info!(delay_ms = delay.as_millis() as u64, "reconnecting after backoff");
        tokio::select! {
            _ = tokio::time::sleep(delay) => {}
            _ = shutdown.changed() => break,
        }
    }

    scale_stop.store(true, Ordering::Relaxed);
    for task in tasks {
        task.abort();
    }
    tracing::info!("agent stopped");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::LocationHint;

    fn config() -> AgentConfig {
        AgentConfig::from_toml(
            r#"
relay_url = "ws://127.0.0.1:8787"
api_key = "sk live/+=&?"
location_id = "wh memphis"
location_hint = "wnam"
station_id = "pack-01"
agent_id = "agent-1"
discover_os_printers = false

[[printers]]
name = "Zebra Bench"
host = "10.0.0.5"
dpi = 300
station_id = "pack-02"

[[printers]]
id = "receipt"
name = "Receipt"
host = "10.0.0.6"
protocol = "escpos"
roles = ["receipt"]
"#,
        )
        .unwrap()
    }

    #[test]
    fn builds_the_agent_websocket_url_with_encoded_parameters() {
        let cfg = config();
        let url = build_agent_ws_url(&cfg).unwrap();
        assert_eq!(url.scheme(), "ws");
        assert_eq!(url.path(), "/v1/ws/agent");
        let pairs: Vec<(String, String)> = url.query_pairs().into_owned().collect();
        assert_eq!(
            pairs,
            vec![
                ("location_id".to_string(), "wh memphis".to_string()),
                ("station_id".to_string(), "pack-01".to_string()),
                ("agent_id".to_string(), "agent-1".to_string()),
                ("location_hint".to_string(), "wnam".to_string()),
                ("token".to_string(), "sk live/+=&?".to_string()),
            ]
        );
        // Reserved characters must not leak into the query structure.
        assert!(!url.as_str().contains("&?"));
        assert_eq!(url.query().unwrap().matches('&').count(), 4);
    }

    #[test]
    fn websocket_url_normalises_scheme_and_base_path() {
        let mut cfg = config();
        cfg.relay_url = "https://relay.example.com/".into();
        assert!(build_agent_ws_url(&cfg)
            .unwrap()
            .as_str()
            .starts_with("wss://relay.example.com/v1/ws/agent?location_id="));
        cfg.relay_url = "wss://edge.example.com/spoolgrid/?stale=1#frag".into();
        let url = build_agent_ws_url(&cfg).unwrap();
        assert_eq!(url.path(), "/spoolgrid/v1/ws/agent");
        assert!(!url.as_str().contains("stale"));
        assert_eq!(url.fragment(), None);
        cfg.location_hint = LocationHint::Apac;
        assert!(build_agent_ws_url(&cfg).unwrap().as_str().contains("location_hint=apac"));
        cfg.relay_url = "ftp://x".into();
        assert!(build_agent_ws_url(&cfg).is_err());
    }

    #[test]
    fn backoff_grows_exponentially_with_bounded_jitter() {
        let initial = Duration::from_secs(1);
        let max = Duration::from_secs(60);
        assert_eq!(backoff_delay(0, initial, max, 0.0), Duration::from_millis(500));
        assert_eq!(backoff_delay(0, initial, max, 1.0), Duration::from_secs(1));
        assert_eq!(backoff_delay(3, initial, max, 1.0), Duration::from_secs(8));
        assert_eq!(backoff_delay(3, initial, max, 0.0), Duration::from_secs(4));
        // Capped at max, and never overflows for absurd attempt counts.
        assert_eq!(backoff_delay(10, initial, max, 1.0), max);
        assert_eq!(backoff_delay(u32::MAX, initial, max, 1.0), max);
        assert_eq!(backoff_delay(u32::MAX, initial, max, 0.0), max / 2);
        for attempt in 0..12 {
            let d = backoff_delay(attempt, initial, max, fastrand::f64());
            assert!(d >= Duration::from_millis(500) && d <= max, "{attempt}: {d:?}");
        }
    }

    #[test]
    fn printer_specs_from_config_report_honest_capabilities() {
        let cfg = config();
        let zebra = PrinterSpec::from_config(&cfg.printers[0]);
        assert_eq!(zebra.printer_id, "zebra-bench");
        assert_eq!(zebra.station_id.as_deref(), Some("pack-02"));
        assert_eq!(zebra.capabilities.transport, PrinterTransport::Tcp9100);
        assert_eq!(zebra.capabilities.dpi, 300);
        assert!(zebra.capabilities.supports_device_verification);
        assert_eq!(
            zebra.backend,
            PrinterBackend::Tcp9100 { host: "10.0.0.5".into(), port: 9100 }
        );

        let receipt = PrinterSpec::from_config(&cfg.printers[1]);
        assert_eq!(receipt.capabilities.protocol, PrinterProtocol::Escpos);
        assert!(
            !receipt.capabilities.supports_device_verification,
            "ESC/POS sockets cannot be verified"
        );

        let cups = PrinterSpec::from_cups(&CupsPrinter {
            queue: "HP_LaserJet_M404".into(),
            device_uri: Some("ipp://hp.local/ipp/print".into()),
            enabled: true,
            state: "idle".into(),
        });
        assert_eq!(cups.printer_id, "cups-hp-laserjet-m404");
        assert_eq!(cups.capabilities.transport, PrinterTransport::CupsIpp);
        assert!(!cups.capabilities.supports_device_verification);
        assert_eq!(cups.roles, vec!["packing_slip"]);
        assert_eq!(
            cups.backend,
            PrinterBackend::Cups { queue: "HP_LaserJet_M404".into(), raw: false }
        );
    }

    #[tokio::test]
    async fn collect_printers_merges_discovery_without_overriding_config() {
        let mut cfg = config();
        let missing = CupsBackend {
            lpstat_program: "/nonexistent/spoolgrid-lpstat".into(),
            ..CupsBackend::default()
        };
        // Discovery disabled or unavailable: only configured printers.
        assert_eq!(collect_printers(&cfg, &missing).await.len(), 2);
        cfg.discover_os_printers = true;
        assert_eq!(collect_printers(&cfg, &missing).await.len(), 2);
    }

    fn ack(job_id: &str, status: JobAckStatus) -> JobAck {
        JobAck {
            job_id: job_id.into(),
            status,
            confirmation_tier: None,
            fault_reason: None,
            agent_ms: None,
            hardware_ms: None,
        }
    }

    #[test]
    fn ledger_prevents_duplicate_prints_but_allows_retries_after_faults() {
        let mut ledger = JobLedger::default();
        assert!(matches!(ledger.admit("job_1"), Admission::Accept));
        assert!(matches!(ledger.admit("job_1"), Admission::AlreadyInProgress));

        ledger.complete(&ack("job_1", JobAckStatus::HeldPrinterFault));
        // The relay re-dispatches held jobs once the printer recovers.
        assert!(matches!(ledger.admit("job_1"), Admission::Accept));
        ledger.complete(&ack("job_1", JobAckStatus::DeviceVerifiedPrinted));
        match ledger.admit("job_1") {
            Admission::AlreadyPrinted(stored) => {
                assert_eq!(stored.status, JobAckStatus::DeviceVerifiedPrinted)
            }
            _ => panic!("a printed job must never be accepted again"),
        }

        ledger.admit("job_2");
        ledger.complete(&ack("job_2", JobAckStatus::Failed));
        assert!(matches!(ledger.admit("job_2"), Admission::Accept));
        ledger.complete(&ack("job_2", JobAckStatus::SpooledToOs));
        assert!(matches!(ledger.admit("job_2"), Admission::AlreadyPrinted(_)));
    }

    #[test]
    fn ledger_is_bounded() {
        let mut ledger = JobLedger::default();
        for i in 0..(JOB_LEDGER_CAPACITY + 10) {
            let id = format!("job_{i}");
            ledger.admit(&id);
            ledger.complete(&ack(&id, JobAckStatus::SpooledToOs));
        }
        assert_eq!(ledger.entries.len(), JOB_LEDGER_CAPACITY);
        assert_eq!(ledger.order.len(), JOB_LEDGER_CAPACITY);
        // The oldest entries were evicted; recent ones are still protected.
        assert!(matches!(ledger.admit("job_0"), Admission::Accept));
        let recent = format!("job_{}", JOB_LEDGER_CAPACITY + 9);
        assert!(matches!(ledger.admit(&recent), Admission::AlreadyPrinted(_)));
    }
}
