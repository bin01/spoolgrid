//! In-process hardware and network doubles used by the unit and integration
//! tests: a mock Zebra printer speaking raw TCP 9100 (`~HS`, `~JA`, `~PS`,
//! `~JC`) and a tiny HTTP/1.1 file server.
//!
//! They are real socket servers bound to `127.0.0.1:0`, so the code under
//! test exercises its genuine network paths.

use std::collections::{HashMap, VecDeque};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;

/// Fault flags a [`MockZebra`] can report through `~HS`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MockFault {
    PaperOut,
    CoverOpen,
    RibbonOut,
    Paused,
    HeadOverTemp,
}

#[derive(Debug)]
struct ZebraState {
    data: Vec<u8>,
    commands: Vec<String>,
    paper_out: bool,
    head_up: bool,
    ribbon_out: bool,
    paused: bool,
    head_over_temp: bool,
    labels_remaining: u64,
    /// `formats in receive buffer` values for successive `~HS` replies.
    formats_script: VecDeque<u64>,
    /// Value reported once the script is exhausted.
    stuck_formats: u64,
    answers_host_status: bool,
    fault_after_data: Option<MockFault>,
    connections: usize,
    active_connections: usize,
    max_concurrent_connections: usize,
}

impl ZebraState {
    fn apply_fault(&mut self, fault: MockFault, active: bool) {
        match fault {
            MockFault::PaperOut => self.paper_out = active,
            MockFault::CoverOpen => self.head_up = active,
            MockFault::RibbonOut => self.ribbon_out = active,
            MockFault::Paused => self.paused = active,
            MockFault::HeadOverTemp => self.head_over_temp = active,
        }
    }

    fn host_status_reply(&mut self) -> String {
        let formats = self.formats_script.pop_front().unwrap_or(self.stuck_formats);
        let b = |v: bool| u8::from(v);
        format!(
            "\x02030,{},{},1218,{:03},0,0,0,000,0,0,{}\x03\r\n\
             \x02000,0,{},{},1,2,4,0,{:08},1,000\x03\r\n\
             \x021234,0\x03\r\n",
            b(self.paper_out),
            b(self.paused),
            formats,
            b(self.head_over_temp),
            b(self.head_up),
            b(self.ribbon_out),
            self.labels_remaining,
        )
    }
}

/// A mock Zebra printer listening on an ephemeral localhost port.
pub struct MockZebra {
    addr: SocketAddr,
    state: Arc<Mutex<ZebraState>>,
    accept_task: JoinHandle<()>,
}

impl Drop for MockZebra {
    fn drop(&mut self) {
        self.accept_task.abort();
    }
}

impl MockZebra {
    pub async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock zebra");
        let addr = listener.local_addr().expect("mock zebra addr");
        let state = Arc::new(Mutex::new(ZebraState {
            data: Vec::new(),
            commands: Vec::new(),
            paper_out: false,
            head_up: false,
            ribbon_out: false,
            paused: false,
            head_over_temp: false,
            labels_remaining: 500,
            formats_script: VecDeque::new(),
            stuck_formats: 0,
            answers_host_status: true,
            fault_after_data: None,
            connections: 0,
            active_connections: 0,
            max_concurrent_connections: 0,
        }));
        let accept_state = state.clone();
        let accept_task = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let state = accept_state.clone();
                tokio::spawn(async move {
                    {
                        let mut s = state.lock().unwrap();
                        s.connections += 1;
                        s.active_connections += 1;
                        s.max_concurrent_connections =
                            s.max_concurrent_connections.max(s.active_connections);
                    }
                    serve_zebra_connection(stream, &state).await;
                    state.lock().unwrap().active_connections -= 1;
                });
            }
        });
        Self {
            addr,
            state,
            accept_task,
        }
    }

    pub fn host(&self) -> String {
        self.addr.ip().to_string()
    }

    pub fn port(&self) -> u16 {
        self.addr.port()
    }

    /// Label data received so far (immediate `~` commands excluded).
    pub fn received(&self) -> Vec<u8> {
        self.state.lock().unwrap().data.clone()
    }

    pub fn received_text(&self) -> String {
        String::from_utf8_lossy(&self.received()).into_owned()
    }

    /// Immediate commands received so far, in order (`~HS`, `~JA`, ...).
    pub fn commands(&self) -> Vec<String> {
        self.state.lock().unwrap().commands.clone()
    }

    pub fn connection_count(&self) -> usize {
        self.state.lock().unwrap().connections
    }

    pub fn max_concurrent_connections(&self) -> usize {
        self.state.lock().unwrap().max_concurrent_connections
    }

    pub fn set_fault(&self, fault: MockFault, active: bool) {
        self.state.lock().unwrap().apply_fault(fault, active);
    }

    /// Raises `fault` as soon as label data arrives (e.g. the roll runs out
    /// while printing).
    pub fn fault_after_data(&self, fault: MockFault) {
        self.state.lock().unwrap().fault_after_data = Some(fault);
    }

    pub fn set_labels_remaining(&self, labels: u64) {
        self.state.lock().unwrap().labels_remaining = labels;
    }

    /// Queues the `formats in receive buffer` values reported by the next
    /// `~HS` replies; afterwards the stuck value (default 0) is reported.
    pub fn script_formats_in_buffer(&self, values: &[u64]) {
        self.state.lock().unwrap().formats_script = values.iter().copied().collect();
    }

    pub fn set_stuck_formats(&self, formats: u64) {
        self.state.lock().unwrap().stuck_formats = formats;
    }

    /// When false the printer swallows `~HS` silently (a non-Zebra device).
    pub fn set_answers_host_status(&self, answers: bool) {
        self.state.lock().unwrap().answers_host_status = answers;
    }

    /// Waits (up to 5 s) until at least `len` data bytes have arrived.
    pub async fn wait_for_data(&self, len: usize) {
        wait_until(|| self.state.lock().unwrap().data.len() >= len, "label data").await;
    }

    /// Waits (up to 5 s) until `command` has been received.
    pub async fn wait_for_command(&self, command: &str) {
        wait_until(
            || self.state.lock().unwrap().commands.iter().any(|c| c == command),
            command,
        )
        .await;
    }
}

/// Polls `condition` every 5 ms for up to 5 s, panicking on timeout.
pub async fn wait_until(mut condition: impl FnMut() -> bool, what: &str) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while !condition() {
        if tokio::time::Instant::now() >= deadline {
            panic!("timed out waiting for {what}");
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

async fn serve_zebra_connection(mut stream: TcpStream, state: &Arc<Mutex<ZebraState>>) {
    let mut pending: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        let n = match stream.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        pending.extend_from_slice(&chunk[..n]);

        // Split the stream into label data and three-byte `~XX` commands.
        let mut replies: Vec<String> = Vec::new();
        {
            let mut s = state.lock().unwrap();
            loop {
                match pending.iter().position(|b| *b == b'~') {
                    None => {
                        if !pending.is_empty() {
                            s.data.extend_from_slice(&pending);
                            pending.clear();
                            if let Some(fault) = s.fault_after_data.take() {
                                s.apply_fault(fault, true);
                            }
                        }
                        break;
                    }
                    Some(pos) => {
                        if pos > 0 {
                            s.data.extend_from_slice(&pending[..pos]);
                            pending.drain(..pos);
                            if let Some(fault) = s.fault_after_data.take() {
                                s.apply_fault(fault, true);
                            }
                        }
                        if pending.len() < 3 {
                            break; // wait for the rest of the command
                        }
                        let command = String::from_utf8_lossy(&pending[..3]).into_owned();
                        pending.drain(..3);
                        match command.as_str() {
                            "~HS" => {
                                if s.answers_host_status {
                                    let reply = s.host_status_reply();
                                    replies.push(reply);
                                }
                            }
                            "~JA" => {
                                s.formats_script.clear();
                                s.stuck_formats = 0;
                            }
                            "~PS" => s.paused = false,
                            "~PP" => s.paused = true,
                            _ => {}
                        }
                        s.commands.push(command);
                    }
                }
            }
        }
        for reply in replies {
            if stream.write_all(reply.as_bytes()).await.is_err() {
                return;
            }
        }
    }
}

/// A canned HTTP response served by [`MockHttpServer`].
#[derive(Debug, Clone)]
pub struct MockHttpResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl MockHttpResponse {
    pub fn ok(body: impl Into<Vec<u8>>) -> Self {
        Self {
            status: 200,
            headers: vec![("Content-Type".into(), "application/octet-stream".into())],
            body: body.into(),
        }
    }

    pub fn status(status: u16, body: impl Into<Vec<u8>>) -> Self {
        Self {
            status,
            headers: Vec::new(),
            body: body.into(),
        }
    }

    pub fn with_header(mut self, name: &str, value: &str) -> Self {
        self.headers.push((name.to_string(), value.to_string()));
        self
    }
}

/// One request observed by [`MockHttpServer`].
#[derive(Debug, Clone)]
pub struct MockHttpRequest {
    /// Path and query exactly as sent, e.g. `/v1/blobs/b1?token=9.ab`.
    pub target: String,
    /// Lower-cased header names.
    pub headers: HashMap<String, String>,
}

/// Minimal HTTP/1.1 server mapping exact request targets to responses.
pub struct MockHttpServer {
    addr: SocketAddr,
    routes: Arc<Mutex<HashMap<String, MockHttpResponse>>>,
    requests: Arc<Mutex<Vec<MockHttpRequest>>>,
    accept_task: JoinHandle<()>,
}

impl Drop for MockHttpServer {
    fn drop(&mut self) {
        self.accept_task.abort();
    }
}

impl MockHttpServer {
    pub async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock http");
        let addr = listener.local_addr().expect("mock http addr");
        let routes: Arc<Mutex<HashMap<String, MockHttpResponse>>> = Arc::default();
        let requests: Arc<Mutex<Vec<MockHttpRequest>>> = Arc::default();
        let (task_routes, task_requests) = (routes.clone(), requests.clone());
        let accept_task = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let (routes, requests) = (task_routes.clone(), task_requests.clone());
                tokio::spawn(async move {
                    let _ = serve_http_connection(stream, routes, requests).await;
                });
            }
        });
        Self {
            addr,
            routes,
            requests,
            accept_task,
        }
    }

    /// `http://127.0.0.1:<port>`
    pub fn origin(&self) -> String {
        format!("http://{}", self.addr)
    }

    /// Registers a response for an exact request target (path + query).
    pub fn route(&self, target: &str, response: MockHttpResponse) {
        self.routes
            .lock()
            .unwrap()
            .insert(target.to_string(), response);
    }

    pub fn requests(&self) -> Vec<MockHttpRequest> {
        self.requests.lock().unwrap().clone()
    }
}

/// Reads one HTTP/1.1 request from `stream`, answers it with the response
/// chosen by `respond` and closes the connection. Returns the request.
pub async fn serve_http_request(
    mut stream: TcpStream,
    respond: impl FnOnce(&MockHttpRequest) -> MockHttpResponse,
) -> std::io::Result<Option<MockHttpRequest>> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 2048];
    while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
        let n = stream.read(&mut chunk).await?;
        if n == 0 {
            return Ok(None);
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    let head = String::from_utf8_lossy(&buf).into_owned();
    let mut lines = head.split("\r\n");
    let target = lines
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .unwrap_or("/")
        .to_string();
    let headers = lines
        .take_while(|line| !line.is_empty())
        .filter_map(|line| line.split_once(':'))
        .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string()))
        .collect();
    let request = MockHttpRequest { target, headers };

    let response = respond(&request);
    let mut out = format!(
        "HTTP/1.1 {} {}\r\nContent-Length: {}\r\nConnection: close\r\n",
        response.status,
        if response.status == 200 { "OK" } else { "Error" },
        response.body.len()
    );
    for (name, value) in &response.headers {
        out.push_str(&format!("{name}: {value}\r\n"));
    }
    out.push_str("\r\n");
    stream.write_all(out.as_bytes()).await?;
    stream.write_all(&response.body).await?;
    stream.shutdown().await?;
    Ok(Some(request))
}

async fn serve_http_connection(
    stream: TcpStream,
    routes: Arc<Mutex<HashMap<String, MockHttpResponse>>>,
    requests: Arc<Mutex<Vec<MockHttpRequest>>>,
) -> std::io::Result<()> {
    let served = serve_http_request(stream, |request| {
        routes
            .lock()
            .unwrap()
            .get(&request.target)
            .cloned()
            .unwrap_or_else(|| MockHttpResponse::status(404, "not found"))
    })
    .await?;
    if let Some(request) = served {
        requests.lock().unwrap().push(request);
    }
    Ok(())
}
