//! End-to-end tests of the real agent loop against an in-process mock relay
//! (WebSocket + blob HTTP route on one port, like the Worker) and in-process
//! mock Zebra printers on real TCP sockets.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use spoolgrid_agent::blob::sha256_hex;
use spoolgrid_agent::config::{AgentConfig, MaintenanceWindow, PrinterConfig, ScaleConfig};
use spoolgrid_agent::protocol::{LocationHint, PrinterProtocol};
use spoolgrid_agent::relay_client::{
    run_agent, run_agent_with_printers, AgentError, AgentOptions, PrinterBackend, PrinterSpec,
};
use spoolgrid_agent::testing::{
    serve_http_request, wait_until, MockFault, MockHttpResponse, MockZebra,
};
use spoolgrid_agent::transports::cups::CupsBackend;
use spoolgrid_agent::transports::tcp9100::Tcp9100Transport;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

const ZPL: &str = "^XA^FO40,40^A0N,50,50^FDORDER 1001^FS^XZ";
const STEP: Duration = Duration::from_secs(5);

/// One accepted agent WebSocket, as seen by the relay.
struct RelayConn {
    ws: WebSocketStream<TcpStream>,
    uri: String,
    authorization: Option<String>,
    pings: usize,
    answer_pings: bool,
}

impl RelayConn {
    /// Next JSON message, answering `"ping"` with `"pong"` like
    /// `setWebSocketAutoResponse` does. Panics on close or timeout.
    async fn recv(&mut self) -> Value {
        loop {
            let frame = tokio::time::timeout(STEP, self.ws.next())
                .await
                .expect("timed out waiting for an agent message")
                .expect("agent closed the socket")
                .expect("websocket error");
            match frame {
                Message::Text(text) if text.as_str() == "ping" => {
                    self.pings += 1;
                    if self.answer_pings {
                        self.ws.send(Message::text("pong")).await.unwrap();
                    }
                }
                Message::Text(text) => return serde_json::from_str(text.as_str()).unwrap(),
                Message::Close(_) => panic!("agent closed the socket"),
                _ => {}
            }
        }
    }

    /// Reads until a message of `kind` arrives; returns it and what preceded it.
    async fn recv_kind(&mut self, kind: &str) -> (Value, Vec<Value>) {
        let mut skipped = Vec::new();
        loop {
            let message = self.recv().await;
            if message["type"] == kind {
                return (message, skipped);
            }
            skipped.push(message);
        }
    }

    async fn send(&mut self, message: Value) {
        self.ws
            .send(Message::text(message.to_string()))
            .await
            .unwrap();
    }

    async fn welcome(&mut self) {
        self.send(json!({
            "type": "relay.welcome",
            "location_id": "wh-memphis",
            "server_time_ms": spoolgrid_agent::now_ms(),
        }))
        .await;
    }

    /// Waits for the agent to close the socket (graceful shutdown).
    async fn expect_close(&mut self) {
        loop {
            match tokio::time::timeout(STEP, self.ws.next())
                .await
                .expect("timed out waiting for close")
            {
                None | Some(Err(_)) | Some(Ok(Message::Close(_))) => return,
                Some(Ok(_)) => {}
            }
        }
    }
}

/// Mock relay: WebSocket upgrades on `/v1/ws/agent` and plain HTTP blob
/// requests share one listener, exactly like the Worker origin.
struct MockRelay {
    addr: SocketAddr,
    connections: mpsc::UnboundedReceiver<RelayConn>,
    blobs: Arc<Mutex<HashMap<String, MockHttpResponse>>>,
    refuse: Arc<AtomicBool>,
    task: JoinHandle<()>,
}

impl Drop for MockRelay {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn is_websocket_upgrade(stream: &TcpStream) -> bool {
    let mut buf = [0u8; 4096];
    for _ in 0..500 {
        let n = stream.peek(&mut buf).await.unwrap_or(0);
        let head = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
        if head.contains("\r\n\r\n") || n == buf.len() {
            return head.contains("upgrade: websocket");
        }
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    false
}

impl MockRelay {
    async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, connections) = mpsc::unbounded_channel();
        let blobs: Arc<Mutex<HashMap<String, MockHttpResponse>>> = Arc::default();
        let refuse = Arc::new(AtomicBool::new(false));
        let (task_blobs, task_refuse) = (blobs.clone(), refuse.clone());
        let task = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                if task_refuse.load(Ordering::SeqCst) {
                    drop(stream); // relay "down": connection reset
                    continue;
                }
                let (tx, blobs) = (tx.clone(), task_blobs.clone());
                tokio::spawn(async move {
                    if !is_websocket_upgrade(&stream).await {
                        let _ = serve_http_request(stream, |request| {
                            blobs
                                .lock()
                                .unwrap()
                                .get(&request.target)
                                .cloned()
                                .unwrap_or_else(|| MockHttpResponse::status(404, "not found"))
                        })
                        .await;
                        return;
                    }
                    let captured: Arc<Mutex<(String, Option<String>)>> = Arc::default();
                    let capture = captured.clone();
                    let callback = move |request: &Request, response: Response| {
                        let auth = request
                            .headers()
                            .get("authorization")
                            .and_then(|v| v.to_str().ok())
                            .map(str::to_string);
                        *capture.lock().unwrap() = (request.uri().to_string(), auth);
                        Ok::<Response, ErrorResponse>(response)
                    };
                    if let Ok(ws) = tokio_tungstenite::accept_hdr_async(stream, callback).await {
                        let (uri, authorization) = captured.lock().unwrap().clone();
                        let _ = tx.send(RelayConn {
                            ws,
                            uri,
                            authorization,
                            pings: 0,
                            answer_pings: true,
                        });
                    }
                });
            }
        });
        Self {
            addr,
            connections,
            blobs,
            refuse,
            task,
        }
    }

    fn ws_url(&self) -> String {
        format!("ws://{}", self.addr)
    }

    async fn next_connection(&mut self) -> RelayConn {
        tokio::time::timeout(STEP, self.connections.recv())
            .await
            .expect("timed out waiting for the agent to connect")
            .expect("mock relay stopped")
    }

    fn serve_blob(&self, target: &str, response: MockHttpResponse) {
        self.blobs
            .lock()
            .unwrap()
            .insert(target.to_string(), response);
    }

    fn set_refusing(&self, refusing: bool) {
        self.refuse.store(refusing, Ordering::SeqCst);
    }
}

fn zebra_printer(id: &str, zebra: &MockZebra) -> PrinterConfig {
    PrinterConfig {
        id: Some(id.to_string()),
        name: format!("Zebra {id}"),
        host: zebra.host(),
        port: zebra.port(),
        roles: vec!["shipping_label_4x6".into()],
        dpi: 203,
        model: "ZD421".into(),
        station_id: None,
        protocol: PrinterProtocol::Zpl,
        media_width_mm: 101.6,
    }
}

fn config(relay: &MockRelay, printers: Vec<PrinterConfig>) -> AgentConfig {
    AgentConfig {
        relay_url: relay.ws_url(),
        api_key: "sk_test_e2e".into(),
        location_id: "wh-memphis".into(),
        location_hint: LocationHint::Wnam,
        station_id: "pack-01".into(),
        agent_id: "agent-e2e".into(),
        discover_os_printers: false,
        maintenance_window: MaintenanceWindow::default(),
        scales: ScaleConfig::default(),
        printers,
    }
}

fn options() -> AgentOptions {
    AgentOptions {
        tcp: Tcp9100Transport {
            connect_timeout: Duration::from_secs(2),
            io_timeout: Duration::from_secs(2),
            status_timeout: Duration::from_millis(500),
            verify_timeout: Duration::from_secs(3),
            verify_poll_interval: Duration::from_millis(20),
            cancel_on_fault: true,
        },
        cups: CupsBackend {
            lpstat_program: "/nonexistent/spoolgrid-lpstat".into(),
            lp_program: "/nonexistent/spoolgrid-lp".into(),
            command_timeout: Duration::from_secs(5),
        },
        ping_interval: Duration::from_secs(25),
        idle_timeout: Duration::from_secs(70),
        connect_timeout: Duration::from_secs(5),
        backoff_initial: Duration::from_millis(20),
        backoff_max: Duration::from_millis(80),
        telemetry_interval: Duration::from_secs(600),
        shutdown_grace: Duration::from_secs(3),
    }
}

struct RunningAgent {
    shutdown: watch::Sender<bool>,
    task: JoinHandle<Result<(), AgentError>>,
}

impl RunningAgent {
    fn spawn(config: AgentConfig, options: AgentOptions) -> Self {
        let (shutdown, rx) = watch::channel(false);
        let task = tokio::spawn(run_agent(config, options, rx));
        Self { shutdown, task }
    }

    async fn stop(self) {
        self.shutdown.send(true).unwrap();
        tokio::time::timeout(STEP, self.task)
            .await
            .expect("agent did not stop within the grace period")
            .expect("agent task panicked")
            .expect("agent returned an error");
    }
}

fn dispatch(job_id: &str, printer_id: &str, zpl: &str) -> Value {
    json!({
        "type": "job.dispatch",
        "job_id": job_id,
        "printer_id": printer_id,
        "copies": 1,
        "format": "zpl",
        "payload_inline": zpl,
        "dispatched_at_ms": spoolgrid_agent::now_ms(),
    })
}

#[tokio::test]
async fn hello_dispatch_tcp_print_host_status_check_and_verified_ack() {
    let mut relay = MockRelay::start().await;
    let zebra = MockZebra::start().await;
    zebra.set_labels_remaining(250);
    let mut printer = zebra_printer("zd421-bench-1", &zebra);
    printer.station_id = Some("pack-02".into());
    let agent = RunningAgent::spawn(config(&relay, vec![printer]), options());

    // --- WebSocket upgrade: path, query parameters and bearer auth -------
    let mut conn = relay.next_connection().await;
    let uri: url::Url = format!("ws://relay{}", conn.uri).parse().unwrap();
    assert_eq!(uri.path(), "/v1/ws/agent");
    let query: HashMap<String, String> = uri.query_pairs().into_owned().collect();
    assert_eq!(query["location_id"], "wh-memphis");
    assert_eq!(query["station_id"], "pack-01");
    assert_eq!(query["agent_id"], "agent-e2e");
    assert_eq!(query["location_hint"], "wnam");
    assert_eq!(query["token"], "sk_test_e2e");
    assert_eq!(conn.authorization.as_deref(), Some("Bearer sk_test_e2e"));

    // --- agent.hello with live ~HS telemetry ------------------------------
    let hello = conn.recv().await;
    assert_eq!(hello["type"], "agent.hello");
    assert_eq!(hello["agent_id"], "agent-e2e");
    assert_eq!(hello["station_id"], "pack-01");
    assert_eq!(hello["agent_version"], env!("CARGO_PKG_VERSION"));
    assert_eq!(hello["os"], std::env::consts::OS);
    let printers = hello["printers"].as_array().unwrap();
    assert_eq!(printers.len(), 1);
    let p = &printers[0];
    assert_eq!(p["printer_id"], "zd421-bench-1");
    assert_eq!(p["station_id"], "pack-02", "per-printer station override");
    assert_eq!(p["roles"], json!(["shipping_label_4x6"]));
    assert_eq!(
        p["capabilities"],
        json!({
            "protocol": "zpl",
            "transport": "tcp_9100",
            "dpi": 203,
            "media_width_mm": 101.6,
            "supports_device_verification": true
        })
    );
    assert_eq!(p["telemetry"]["status"], "online");
    assert_eq!(p["telemetry"]["labels_remaining"], 250);
    assert!(p["telemetry"]["raw_hs"].as_str().unwrap().contains("1218"));

    conn.welcome().await;

    // --- job.dispatch → TCP 9100 → ~HS → job.ack --------------------------
    // The label sits in the printer's buffer for two polls before draining.
    zebra.script_formats_in_buffer(&[0, 1, 1, 0]);
    conn.send(dispatch("job_1001", "zd421-bench-1", ZPL)).await;
    let (ack, _) = conn.recv_kind("job.ack").await;
    assert_eq!(ack["job_id"], "job_1001");
    assert_eq!(ack["status"], "device_verified_printed");
    assert_eq!(ack["confirmation_tier"], "device_verified");
    assert!(ack.get("fault_reason").is_none());
    assert!(ack["agent_ms"].is_u64());
    // Three 20 ms verification polls happened before the buffer drained.
    assert!(ack["hardware_ms"].as_u64().unwrap() >= 40, "{ack}");

    assert_eq!(zebra.received_text(), ZPL, "exact ZPL bytes reached port 9100");
    // hello sample + pre-flight + three verification polls.
    assert_eq!(zebra.commands(), vec!["~HS"; 5]);

    // --- graceful shutdown -------------------------------------------------
    let stopping = tokio::spawn(agent.stop());
    conn.expect_close().await;
    stopping.await.unwrap();
}

#[tokio::test]
async fn cover_open_is_held_then_printed_after_the_fault_clears() {
    let mut relay = MockRelay::start().await;
    let zebra = MockZebra::start().await;
    zebra.set_fault(MockFault::CoverOpen, true);
    let mut opts = options();
    opts.telemetry_interval = Duration::from_millis(60);
    let agent = RunningAgent::spawn(config(&relay, vec![zebra_printer("z1", &zebra)]), opts);

    let mut conn = relay.next_connection().await;
    let hello = conn.recv().await;
    assert_eq!(hello["printers"][0]["telemetry"]["status"], "cover_open");
    assert_eq!(hello["printers"][0]["telemetry"]["cover_open"], true);
    conn.welcome().await;

    conn.send(dispatch("job_held", "z1", ZPL)).await;
    let (ack, before) = conn.recv_kind("job.ack").await;
    assert_eq!(ack["status"], "held_printer_fault");
    assert_eq!(ack["fault_reason"], "cover_open");
    assert!(ack.get("confirmation_tier").is_none());
    // The fault is also published as telemetry so the relay's view agrees.
    assert!(
        before
            .iter()
            .any(|m| m["type"] == "printer.telemetry" && m["telemetry"]["status"] == "cover_open"),
        "{before:?}"
    );
    assert_eq!(zebra.received_text(), "", "nothing may be buffered in a faulted printer");

    // The operator closes the cover; the poller reports the recovery, which
    // is what makes the relay re-dispatch the held job.
    zebra.set_fault(MockFault::CoverOpen, false);
    let (telemetry, _) = conn.recv_kind("printer.telemetry").await;
    assert_eq!(telemetry["printer_id"], "z1");
    assert_eq!(telemetry["telemetry"]["status"], "online");

    conn.send(dispatch("job_held", "z1", ZPL)).await;
    let (ack, _) = conn.recv_kind("job.ack").await;
    assert_eq!(ack["job_id"], "job_held");
    assert_eq!(ack["status"], "device_verified_printed");
    assert_eq!(zebra.received_text(), ZPL, "printed exactly once");
    agent.stop().await;
}

#[tokio::test]
async fn blob_payloads_are_fetched_from_the_relay_and_sha256_verified() {
    let mut relay = MockRelay::start().await;
    let zebra = MockZebra::start().await;
    let agent = RunningAgent::spawn(config(&relay, vec![zebra_printer("z1", &zebra)]), options());
    let mut conn = relay.next_connection().await;
    conn.recv().await;

    // A payload over the 256 KiB inline limit travels as a signed blob path.
    let big_zpl = format!("^XA^FX{}^FS^FO10,10^A0N,30,30^FDBIG^FS^XZ", "x".repeat(300 * 1024));
    let digest = sha256_hex(big_zpl.as_bytes());
    let good = "/v1/blobs/blob_good?token=1893456000000.aa";
    relay.serve_blob(
        good,
        MockHttpResponse::ok(big_zpl.clone()).with_header("X-Content-SHA256", &digest),
    );
    conn.send(json!({
        "type": "job.dispatch", "job_id": "job_blob", "printer_id": "z1", "copies": 1,
        "format": "zpl", "blob_path": good, "blob_sha256": digest, "dispatched_at_ms": 1,
    }))
    .await;
    let (ack, _) = conn.recv_kind("job.ack").await;
    assert_eq!(ack["status"], "device_verified_printed", "{ack}");
    assert_eq!(zebra.received().len(), big_zpl.len());
    assert_eq!(sha256_hex(&zebra.received()), digest);

    // Tampered in storage or transit: one byte differs from the dispatched digest.
    let mut tampered = big_zpl.clone().into_bytes();
    tampered[1000] = b'y';
    let bad = "/v1/blobs/blob_tampered?token=1893456000000.bb";
    relay.serve_blob(bad, MockHttpResponse::ok(tampered));
    conn.send(json!({
        "type": "job.dispatch", "job_id": "job_tampered", "printer_id": "z1", "copies": 1,
        "format": "zpl", "blob_path": bad, "blob_sha256": digest, "dispatched_at_ms": 2,
    }))
    .await;
    let (ack, _) = conn.recv_kind("job.ack").await;
    assert_eq!(ack["status"], "failed");
    assert!(
        ack["fault_reason"].as_str().unwrap().starts_with("blob_checksum_mismatch"),
        "{ack}"
    );
    assert!(ack.get("hardware_ms").is_none(), "the printer was never contacted");
    assert_eq!(zebra.received().len(), big_zpl.len(), "tampered bytes never reach the printer");

    // Direct R2 URLs are refused without any network request.
    conn.send(json!({
        "type": "job.dispatch", "job_id": "job_r2", "printer_id": "z1", "copies": 1,
        "format": "zpl", "blob_path": "https://acct.r2.cloudflarestorage.com/bucket/blob_x",
        "blob_sha256": digest, "dispatched_at_ms": 3,
    }))
    .await;
    let (ack, _) = conn.recv_kind("job.ack").await;
    assert_eq!(ack["status"], "failed");
    assert!(ack["fault_reason"].as_str().unwrap().starts_with("blob_host_forbidden"));
    agent.stop().await;
}

#[tokio::test]
async fn rpc_invoke_runs_safe_zebra_commands() {
    let mut relay = MockRelay::start().await;
    let zebra = MockZebra::start().await;
    let agent = RunningAgent::spawn(config(&relay, vec![zebra_printer("z1", &zebra)]), options());
    let mut conn = relay.next_connection().await;
    conn.recv().await;

    for (rpc_id, action, command) in [
        ("rpc_1", "calibrate_zpl_media", "~JC"),
        ("rpc_2", "resume_printer", "~PS"),
        ("rpc_3", "cancel_job", "~JA"),
    ] {
        conn.send(json!({"type": "rpc.invoke", "rpc_id": rpc_id, "printer_id": "z1", "action": action}))
            .await;
        let (result, _) = conn.recv_kind("rpc.result").await;
        assert_eq!(result["rpc_id"], rpc_id);
        assert_eq!(result["ok"], true, "{result}");
        assert_eq!(result["details"]["command"], command);
        assert_eq!(result["details"]["status"], "online");
        assert!(zebra.commands().iter().any(|c| c == command));
    }

    zebra.set_fault(MockFault::PaperOut, true);
    conn.send(json!({"type": "rpc.invoke", "rpc_id": "rpc_4", "printer_id": "z1", "action": "refresh_telemetry"}))
        .await;
    let (result, before) = conn.recv_kind("rpc.result").await;
    assert_eq!(result["details"]["status"], "paper_out");
    assert!(before
        .iter()
        .any(|m| m["type"] == "printer.telemetry" && m["telemetry"]["paper_out"] == true));

    conn.send(json!({"type": "rpc.invoke", "rpc_id": "rpc_5", "printer_id": "ghost", "action": "cancel_job"}))
        .await;
    let (result, _) = conn.recv_kind("rpc.result").await;
    assert_eq!(result["ok"], false);
    assert!(result["message"].as_str().unwrap().contains("ghost"));

    conn.send(dispatch("job_ghost", "ghost", ZPL)).await;
    let (ack, _) = conn.recv_kind("job.ack").await;
    assert_eq!(ack["status"], "failed");
    assert_eq!(ack["fault_reason"], "unknown_printer");

    assert_eq!(zebra.received_text(), "", "RPCs never print");
    agent.stop().await;
}

#[tokio::test]
async fn acks_produced_while_disconnected_are_flushed_after_reconnect() {
    let mut relay = MockRelay::start().await;
    let zebra = MockZebra::start().await;
    let agent = RunningAgent::spawn(config(&relay, vec![zebra_printer("z1", &zebra)]), options());

    let mut first = relay.next_connection().await;
    first.recv().await;
    // The print takes several polls; the relay connection dies meanwhile.
    zebra.script_formats_in_buffer(&[0, 1, 1, 1, 1, 0]);
    first.send(dispatch("job_offline", "z1", ZPL)).await;
    zebra.wait_for_data(ZPL.len()).await;
    relay.set_refusing(true);
    drop(first);

    // The job completes against the printer with no relay connection.
    wait_until(|| zebra.commands().len() >= 7, "verification polls").await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    relay.set_refusing(false);

    // Jittered backoff reconnect, hello first, then the buffered ack.
    let mut second = relay.next_connection().await;
    let hello = second.recv().await;
    assert_eq!(hello["type"], "agent.hello");
    let ack = second.recv().await;
    assert_eq!(ack["type"], "job.ack");
    assert_eq!(ack["job_id"], "job_offline");
    assert_eq!(ack["status"], "device_verified_printed");

    // The relay's watchdog may re-dispatch the job it never saw acked: the
    // label must not print twice, and the stored ack is repeated.
    second.send(dispatch("job_offline", "z1", ZPL)).await;
    let (again, _) = second.recv_kind("job.ack").await;
    assert_eq!(again, ack);
    assert_eq!(zebra.received_text(), ZPL, "printed exactly once");
    agent.stop().await;
}

#[tokio::test]
async fn jobs_are_serialised_per_printer_and_concurrent_across_printers() {
    let mut relay = MockRelay::start().await;
    let slow = MockZebra::start().await;
    let fast = MockZebra::start().await;
    let agent = RunningAgent::spawn(
        config(
            &relay,
            vec![zebra_printer("slow", &slow), zebra_printer("fast", &fast)],
        ),
        options(),
    );
    let mut conn = relay.next_connection().await;
    conn.recv().await;

    // Each job on the slow printer needs four verification polls.
    slow.script_formats_in_buffer(&[0, 1, 1, 1, 0, 0, 1, 1, 1, 0]);
    let label = |n: u32| format!("^XA^FO10,10^A0N,40,40^FDLABEL {n} {}^FS^XZ", "#".repeat(2000));
    conn.send(dispatch("job_a", "slow", &label(1))).await;
    conn.send(dispatch("job_b", "slow", &label(2))).await;
    conn.send(dispatch("job_c", "fast", &label(3))).await;

    let mut order = Vec::new();
    for _ in 0..3 {
        let (ack, _) = conn.recv_kind("job.ack").await;
        assert_eq!(ack["status"], "device_verified_printed", "{ack}");
        order.push(ack["job_id"].as_str().unwrap().to_string());
    }
    let position = |id: &str| order.iter().position(|j| j == id).unwrap();
    assert!(position("job_a") < position("job_b"), "FIFO per printer: {order:?}");
    assert!(
        position("job_c") < position("job_b"),
        "the fast printer must not wait behind the slow printer's queue: {order:?}"
    );

    // The two labels arrived whole and in order — never interleaved.
    assert_eq!(slow.received_text(), format!("{}{}", label(1), label(2)));
    assert_eq!(slow.max_concurrent_connections(), 1);
    assert_eq!(fast.received_text(), label(3));
    agent.stop().await;
}

#[tokio::test]
async fn sends_ping_keepalives_and_reconnects_when_the_relay_goes_silent() {
    let mut relay = MockRelay::start().await;
    let zebra = MockZebra::start().await;
    let mut opts = options();
    opts.ping_interval = Duration::from_millis(30);
    opts.idle_timeout = Duration::from_millis(200);
    let agent = RunningAgent::spawn(config(&relay, vec![zebra_printer("z1", &zebra)]), opts);

    let mut conn = relay.next_connection().await;
    conn.recv().await;
    // Count literal "ping" text frames, answering like the DO auto-response.
    let mut pings = 0;
    while pings < 3 {
        match tokio::time::timeout(STEP, conn.ws.next()).await.unwrap() {
            Some(Ok(Message::Text(text))) if text.as_str() == "ping" => {
                pings += 1;
                conn.ws.send(Message::text("pong")).await.unwrap();
            }
            Some(Ok(_)) => {}
            other => panic!("unexpected end of stream: {other:?}"),
        }
    }

    // Now stop answering: a half-open connection must be detected and replaced.
    let silent = conn;
    let mut replacement = relay.next_connection().await;
    assert_eq!(replacement.recv().await["type"], "agent.hello");
    drop(silent);
    agent.stop().await;
}

#[tokio::test]
async fn shutdown_waits_for_the_in_flight_job_and_delivers_its_ack() {
    let mut relay = MockRelay::start().await;
    let zebra = MockZebra::start().await;
    let agent = RunningAgent::spawn(config(&relay, vec![zebra_printer("z1", &zebra)]), options());
    let mut conn = relay.next_connection().await;
    conn.recv().await;

    zebra.script_formats_in_buffer(&[0, 1, 1, 1, 1, 1, 0]);
    conn.send(dispatch("job_last", "z1", ZPL)).await;
    zebra.wait_for_data(ZPL.len()).await;
    let stopping = tokio::spawn(agent.stop()); // SIGTERM arrives mid-print

    let (ack, _) = conn.recv_kind("job.ack").await;
    assert_eq!(ack["job_id"], "job_last");
    assert_eq!(ack["status"], "device_verified_printed");
    conn.expect_close().await;
    stopping.await.unwrap();
}

#[tokio::test]
async fn unsupported_conversions_fail_loudly_instead_of_printing_garbage() {
    let mut relay = MockRelay::start().await;
    let zebra = MockZebra::start().await;
    let agent = RunningAgent::spawn(config(&relay, vec![zebra_printer("z1", &zebra)]), options());
    let mut conn = relay.next_connection().await;
    conn.recv().await;

    let pdf = base64::engine::general_purpose::STANDARD.encode(b"%PDF-1.7 fake");
    for (job_id, message) in [
        ("job_pdf", json!({"format": "pdf", "payload_inline": pdf})),
        ("job_raster", json!({"format": "raster_instructions", "payload_inline": ZPL})),
        ("job_empty", json!({"format": "zpl"})),
        ("job_b64", json!({"format": "escpos", "payload_inline": "!!not base64!!"})),
    ] {
        let mut dispatch = json!({
            "type": "job.dispatch", "job_id": job_id, "printer_id": "z1",
            "copies": 1, "dispatched_at_ms": 1,
        });
        dispatch
            .as_object_mut()
            .unwrap()
            .extend(message.as_object().unwrap().clone());
        conn.send(dispatch).await;
        let (ack, _) = conn.recv_kind("job.ack").await;
        assert_eq!(ack["job_id"], job_id);
        assert_eq!(ack["status"], "failed", "{ack}");
        assert!(ack["fault_reason"].as_str().is_some_and(|r| !r.is_empty()));
    }
    // Garbage on the wire is ignored without dropping the connection.
    conn.ws.send(Message::text("{not json")).await.unwrap();
    conn.send(json!({"type": "future.message", "x": 1})).await;
    conn.send(dispatch("job_ok", "z1", ZPL)).await;
    let (ack, _) = conn.recv_kind("job.ack").await;
    assert_eq!(ack["status"], "device_verified_printed");
    assert_eq!(zebra.received_text(), ZPL, "only the valid ZPL job reached the printer");
    agent.stop().await;
}

#[cfg(unix)]
#[tokio::test]
async fn cups_queues_are_acknowledged_as_spooled_to_os_never_device_verified() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    let lp = dir.path().join("lp");
    std::fs::write(
        &lp,
        "#!/bin/sh\nd=\"$(dirname \"$0\")\"\necho \"$@\" > \"$d/lp.args\"\ncat > \"$d/lp.stdin\"\necho 'request id is Laser-12 (1 file(s))'\n",
    )
    .unwrap();
    std::fs::set_permissions(&lp, std::fs::Permissions::from_mode(0o755)).unwrap();

    let mut relay = MockRelay::start().await;
    let mut opts = options();
    opts.cups.lp_program = lp;
    let laser = PrinterSpec::from_cups(&spoolgrid_agent::transports::cups::CupsPrinter {
        queue: "Laser".into(),
        device_uri: Some("ipp://laser.local/ipp/print".into()),
        enabled: true,
        state: "idle".into(),
    });
    assert_eq!(
        laser.backend,
        PrinterBackend::Cups { queue: "Laser".into(), raw: false }
    );
    let (shutdown, rx) = watch::channel(false);
    let task = tokio::spawn(run_agent_with_printers(
        config(&relay, vec![]),
        opts,
        vec![laser],
        rx,
    ));

    let mut conn = relay.next_connection().await;
    let hello = conn.recv().await;
    let printer = &hello["printers"][0];
    assert_eq!(printer["printer_id"], "cups-laser");
    assert_eq!(printer["capabilities"]["transport"], "cups_ipp");
    assert_eq!(printer["capabilities"]["supports_device_verification"], false);
    assert!(printer.get("station_id").is_none());

    let pdf_bytes = b"%PDF-1.7\n1 0 obj<<>>endobj\n%%EOF".to_vec();
    conn.send(json!({
        "type": "job.dispatch", "job_id": "job_slip", "printer_id": "cups-laser", "copies": 2,
        "format": "pdf",
        "payload_inline": base64::engine::general_purpose::STANDARD.encode(&pdf_bytes),
        "dispatched_at_ms": 1,
    }))
    .await;
    let (ack, _) = conn.recv_kind("job.ack").await;
    assert_eq!(ack["status"], "spooled_to_os", "{ack}");
    assert_eq!(ack["confirmation_tier"], "spooled_to_os");
    assert_eq!(
        std::fs::read_to_string(dir.path().join("lp.args")).unwrap().trim(),
        "-d Laser -n 2 -t job_slip"
    );
    assert_eq!(std::fs::read(dir.path().join("lp.stdin")).unwrap(), pdf_bytes);

    shutdown.send(true).unwrap();
    tokio::time::timeout(STEP, task).await.unwrap().unwrap().unwrap();
}
