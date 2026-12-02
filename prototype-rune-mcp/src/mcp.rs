//! MCP supervision: spawn MindbodyMCP as a child, re-expose it on a loopback port.
//!
//! Architecture (prototype): the child speaks MCP "Streamable HTTP" at
//! `http://127.0.0.1:CHILD_PORT/mcp`. This app runs a dumb bidirectional TCP
//! proxy at `http://127.0.0.1:APP_PORT/mcp`, so clients talk to the app, not
//! the child. No MCP protocol code is needed on the app side because nothing
//! is rewritten on the wire. The proxy sniffs forwarded `tools/call` requests
//! only to *measure* how hard the MCP is working (theme); bytes pass through
//! unchanged.
//!
//! Credentials come from the UI; nothing is invented. In production nothing
//! falls back to dummy values, and `MINDBODY_SITE_ID` must not be the sandbox.

use std::io::{self, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::thread;
use std::time::Duration;

pub const CHILD_PORT: u16 = 7317;
pub const APP_PORT: u16 = 7318;
pub const SANDBOX_SITE_ID: &str = "-99";
/// Mindbody tools/call marker sniffed in forwarded request bytes (not rewritten).
const TOOLS_CALL: &[u8] = b"tools/call";

#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub enum Mode {
    #[default]
    Sandbox,
    Production,
}

/// The four required Mindbody env vars (+ optional API base URL), set by the UI.
#[derive(Clone, Debug, Default)]
pub struct Credentials {
    pub api_key: String,
    pub site_id: String,
    pub source_name: String,
    pub source_password: String,
    pub api_url: String,
}

impl Credentials {
    /// Dummy sandbox credentials for tests/offline `tools/list` only. Never
    /// production; `tools/call` would still hit the real Mindbody and fail.
    #[cfg(test)]
    pub fn dummy_sandbox() -> Self {
        Self {
            api_key: "prototype".into(),
            site_id: SANDBOX_SITE_ID.into(),
            source_name: "prototype".into(),
            source_password: "prototype".into(),
            api_url: String::new(),
        }
    }
}

/// How hard the MCP is working, fed by the proxy; drives the theme.
#[derive(Default)]
pub struct Activity {
    pub in_flight: AtomicUsize,
    pub tool_calls: AtomicU64,
    pub bytes: AtomicU64,
}

/// Spawn `bun src/index.ts --transport http --host 127.0.0.1 --port N` in the
/// MindbodyMCP repo with credentials from the UI. No dummy injection.
pub fn spawn_mindbody(
    child_port: u16,
    repo: &str,
    creds: &Credentials,
    mode: Mode,
    allow_prod: bool,
) -> io::Result<Child> {
    let site = match mode {
        Mode::Sandbox => SANDBOX_SITE_ID, // pinned, like `dev:sandbox`
        Mode::Production => creds.site_id.trim(),
    };

    // Production is gated behind an explicit CLI switch AND real credentials.
    if mode == Mode::Production && !allow_prod {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "production requires launching with --allow-prod",
        ));
    }
    if mode == Mode::Production && (site.is_empty() || site == SANDBOX_SITE_ID) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "production MINDBODY_SITE_ID must be set and must not be the sandbox -99",
        ));
    }
    // Fail before spawning; the child would refuse too, but say why here.
    for (name, value) in [
        ("MINDBODY_API_KEY", &creds.api_key),
        ("MINDBODY_SOURCE_NAME", &creds.source_name),
        ("MINDBODY_SOURCE_PASSWORD", &creds.source_password),
    ] {
        if value.trim().is_empty() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("{name} is required"),
            ));
        }
    }

    let mut cmd = Command::new("bun");
    cmd.arg("src/index.ts")
        .arg("--transport")
        .arg("http")
        .arg("--host")
        .arg("127.0.0.1")
        .arg("--port")
        .arg(child_port.to_string())
        .current_dir(repo)
        .stdin(Stdio::null())
        // Let the MindbodyMCP child's logging reach the outside instead of
        // being swallowed: `[mcp] …`, `[mcp] request failed:`, Mindbody auth
        // errors, dotenv notices. In HTTP mode the child speaks MCP over the
        // socket, not stdout, so inheriting stdout/stderr is safe.
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .env("MINDBODY_API_KEY", &creds.api_key)
        .env("MINDBODY_SITE_ID", site)
        .env("MINDBODY_SOURCE_NAME", &creds.source_name)
        .env("MINDBODY_SOURCE_PASSWORD", &creds.source_password)
        // MCP_ALLOW_UNAUTHENTICATED is dev-only; safe here because we bind loopback.
        .env("MCP_ALLOW_UNAUTHENTICATED", "true");
    if !creds.api_url.trim().is_empty() {
        cmd.env("MINDBODY_API_URL", creds.api_url.trim());
    }
    cmd.spawn()
}

pub fn kill(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

/// Start the app-lifetime loopback proxy `listen` -> `target`. Returns the
/// thread handle; set `shutdown` to stop accepting.
pub fn start_proxy(
    listen: u16,
    target: u16,
    shutdown: Arc<AtomicBool>,
    activity: Arc<Activity>,
) -> io::Result<thread::JoinHandle<()>> {
    let listener = TcpListener::bind(("127.0.0.1", listen))?;
    listener.set_nonblocking(true)?;
    Ok(thread::spawn(move || {
        while !shutdown.load(Ordering::Relaxed) {
            match listener.accept() {
                Ok((inbound, _)) => {
                    let activity = activity.clone();
                    thread::spawn(move || {
                        let _ = pipe(inbound, target, activity);
                    });
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(10));
                }
                Err(_) => break,
            }
        }
    }))
}

fn pipe(inbound: TcpStream, target: u16, activity: Arc<Activity>) -> io::Result<()> {
    let outbound = TcpStream::connect(("127.0.0.1", target))?;

    // Accepted sockets must be BLOCKING regardless of `listener.set_nonblocking`
    // (which only affects `accept`, but be explicit); no read/write timeouts.
    let _ = inbound.set_nonblocking(false);
    let _ = outbound.set_nonblocking(false);
    let _ = inbound.set_read_timeout(None);
    let _ = inbound.set_write_timeout(None);
    let _ = outbound.set_read_timeout(None);
    let _ = outbound.set_write_timeout(None);

    let mut inbound_read = inbound.try_clone()?;
    let mut inbound_write = inbound;
    let mut outbound_read = outbound.try_clone()?;
    let mut outbound_write = outbound;

    activity.in_flight.fetch_add(1, Ordering::Relaxed);

    // client -> server (scans forwarded tools/call); when the client is done
    // sending, shut down the outbound write side.
    let client_to_server = {
        let activity = activity.clone();
        thread::spawn(move || {
            let _ = copy_scan(&mut inbound_read, &mut outbound_write, &activity);
            let _ = outbound_write.shutdown(Shutdown::Write);
        })
    };

    // server -> client; DRAIN FULLY before closing; capture errors, do not swallow.
    let copy_result = io::copy(&mut outbound_read, &mut inbound_write);

    // We have drained server->client. Close our write side, then unblock a
    // client_to_server thread parked reading a client that will not half-close.
    let _ = inbound_write.shutdown(Shutdown::Write);
    let _ = inbound_write.shutdown(Shutdown::Read);
    let _ = client_to_server.join();

    activity.in_flight.fetch_sub(1, Ordering::Relaxed);
    copy_result.map(|_| ())
}

/// Byte-pipe that also counts forwarded `tools/call` occurrences + byte volume.
fn copy_scan(mut reader: impl Read, mut writer: impl Write, activity: &Activity) -> io::Result<()> {
    let mut buf = [0u8; 8192];
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        activity.bytes.fetch_add(n as u64, Ordering::Relaxed);
        let hits = count_subslice(&buf[..n], TOOLS_CALL);
        if hits > 0 {
            activity
                .tool_calls
                .fetch_add(hits as u64, Ordering::Relaxed);
        }
        writer.write_all(&buf[..n])?;
    }
    Ok(())
}

fn count_subslice(haystack: &[u8], needle: &[u8]) -> usize {
    if needle.is_empty() || haystack.len() < needle.len() {
        return 0;
    }
    haystack
        .windows(needle.len())
        .filter(|w| *w == needle)
        .count()
}

/// Where the MindbodyMCP repo is. Prototype app lives inside it; override with
/// MINDBODY_REPO.
pub fn mindbody_repo() -> String {
    std::env::var("MINDBODY_REPO")
        .unwrap_or_else(|_| concat!(env!("CARGO_MANIFEST_DIR"), "/..").to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Proxy forwards bytes both ways against a plain echo server, no MCP needed.
    #[test]
    fn proxy_pipes_bytes_bidirectionally() {
        let echo = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let echo_port = echo.local_addr().unwrap().port();
        thread::spawn(move || {
            for conn in echo.incoming() {
                let mut conn = conn.unwrap();
                thread::spawn(move || {
                    let mut buf = [0u8; 4096];
                    loop {
                        match std::io::Read::read(&mut conn, &mut buf) {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                if conn.write_all(&buf[..n]).is_err() {
                                    break;
                                }
                            }
                        }
                    }
                });
            }
        });

        let listen_port = {
            let probe = TcpListener::bind(("127.0.0.1", 0)).unwrap();
            probe.local_addr().unwrap().port()
        };
        let shutdown = Arc::new(AtomicBool::new(false));
        let activity = Arc::new(Activity::default());
        let proxy =
            start_proxy(listen_port, echo_port, shutdown.clone(), activity.clone()).unwrap();

        let mut client = TcpStream::connect(("127.0.0.1", listen_port)).unwrap();
        client.write_all(b"ping").unwrap();
        client.shutdown(Shutdown::Write).unwrap();
        let mut got = String::new();
        std::io::Read::read_to_string(&mut client, &mut got).unwrap();
        assert_eq!(got, "ping");

        shutdown.store(true, Ordering::Relaxed);
        let _ = TcpStream::connect(("127.0.0.1", listen_port));
        let _ = proxy.join();
    }

    /// Large responses (e.g. getSales, tens of KB) forward completely; nothing truncated.
    #[test]
    fn proxy_forwards_large_responses() {
        const BIG: usize = 100_000;
        let server = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let server_port = server.local_addr().unwrap().port();
        thread::spawn(move || {
            let (mut conn, _) = server.accept().unwrap();
            // drain request bytes non-fatally, then send a big payload + close
            let mut buf = [0u8; 4096];
            let _ = std::io::Read::read(&mut conn, &mut buf);
            let payload = vec![b'x'; BIG];
            let _ = conn.write_all(&payload);
            let _ = conn.shutdown(Shutdown::Write);
        });

        let listen_port = {
            let probe = TcpListener::bind(("127.0.0.1", 0)).unwrap();
            probe.local_addr().unwrap().port()
        };
        let shutdown = Arc::new(AtomicBool::new(false));
        let activity = Arc::new(Activity::default());
        let proxy = start_proxy(listen_port, server_port, shutdown.clone(), activity).unwrap();

        let mut client = TcpStream::connect(("127.0.0.1", listen_port)).unwrap();
        client
            .write_all(b"POST /mcp HTTP/1.1\r\nContent-Length: 0\r\n\r\n")
            .unwrap();
        // NOTE: client does NOT half-close; a real MCP client keeps the socket open.
        let mut got = Vec::new();
        client
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut buf = [0u8; 8192];
        loop {
            match std::io::Read::read(&mut client, &mut buf) {
                Ok(0) => break,
                Ok(n) => got.extend_from_slice(&buf[..n]),
                Err(_) => break,
            }
        }
        assert_eq!(got.len(), BIG, "large response forwarded completely");

        shutdown.store(true, Ordering::Relaxed);
        let _ = TcpStream::connect(("127.0.0.1", listen_port));
        let _ = proxy.join();
    }

    /// Production guards: CLI gate, non-sandbox site, required credentials.
    #[test]
    fn production_is_gated() {
        let mut creds = Credentials::dummy_sandbox();
        creds.site_id = "12345".into();

        // no CLI switch -> refused
        let err = spawn_mindbody(1, ".", &creds, Mode::Production, false).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);

        // sandbox site in production -> refused
        let mut sandbox_site = creds.clone();
        sandbox_site.site_id = SANDBOX_SITE_ID.into();
        let err = spawn_mindbody(1, ".", &sandbox_site, Mode::Production, true).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidInput);

        // empty credential -> refused before spawning
        let mut empty = creds.clone();
        empty.api_key.clear();
        let err = spawn_mindbody(1, ".", &empty, Mode::Production, true).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidInput);
    }

    /// End-to-end: spawn the real MindbodyMCP child, forward through the app
    /// proxy, and speak MCP `initialize` + `tools/list`. No Mindbody
    /// credentials are needed for `tools/list`. Skips if `bun` is unavailable.
    #[test]
    fn app_exposes_mindbody_mcp_end_to_end() {
        const CHILD: u16 = 17417;
        const APP: u16 = 17418;

        let mut child = match spawn_mindbody(
            CHILD,
            &mindbody_repo(),
            &Credentials::dummy_sandbox(),
            Mode::Sandbox,
            false,
        ) {
            Ok(c) => c,
            Err(e) => {
                eprintln!("skipping e2e test, could not spawn bun child: {e}");
                return;
            }
        };
        let shutdown = Arc::new(AtomicBool::new(false));
        let activity = Arc::new(Activity::default());
        let proxy = start_proxy(APP, CHILD, shutdown.clone(), activity.clone()).unwrap();

        let result = std::panic::catch_unwind(|| {
            // wait for child /health through the proxy
            let mut healthy = false;
            for _ in 0..100 {
                if http(APP, "GET /health HTTP/1.1", "")
                    .map(|r| r.contains("200"))
                    .unwrap_or(false)
                {
                    healthy = true;
                    break;
                }
                std::thread::sleep(Duration::from_millis(200));
            }
            assert!(healthy, "child /health reachable through app proxy");

            let init = http(
                APP,
                "POST /mcp HTTP/1.1",
                r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"prototype-test","version":"0.0.1"}}}"#,
            )
            .unwrap();
            assert!(
                init.contains("mindbody-mcp"),
                "initialize through proxy: {init}"
            );

            let tools = http(
                APP,
                "POST /mcp HTTP/1.1",
                r#"{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}"#,
            )
            .unwrap();
            assert!(
                tools.contains("\"getClasses\""),
                "tools/list through proxy returns Mindbody tools"
            );
        });

        kill(&mut child);
        shutdown.store(true, Ordering::Relaxed);
        let _ = TcpStream::connect(("127.0.0.1", APP));
        let _ = proxy.join();
        result.unwrap();
    }

    fn http(port: u16, request_line: &str, body: &str) -> io::Result<String> {
        let mut stream = TcpStream::connect(("127.0.0.1", port))?;
        stream.set_read_timeout(Some(Duration::from_secs(5)))?;
        let request = format!(
            "{request_line}\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        stream.write_all(request.as_bytes())?;
        let mut response = String::new();
        let _ = std::io::Read::read_to_string(&mut stream, &mut response);
        Ok(response)
    }
}
