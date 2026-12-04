#![forbid(unsafe_code)]

mod activity;
mod mcp;
mod view;

#[cfg(test)]
mod view_tests;

use std::process::Child;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use rune::{App, AppSpec, TextEdit};

const WINDOW_W: f32 = 560.0;
const WINDOW_H: f32 = 980.0; // default: fit all cards + margins
const WINDOW_MIN_H: f32 = 560.0; // floor; content still scrolls below
pub const HISTORY: usize = 240;
const WINDOW_MS: u64 = 1_000; // rolling-average sensitivity window
const MAX_AGE_MS: u64 = 600_000 + 5_000; // keep up to 10m for the 10m interval
const TOOL_FULL: f32 = 10.0; // tool-calls/sec at full scale
const BYTE_FULL: f32 = 500_000.0; // bytes/sec at full scale
const IN_FLIGHT_W: f32 = 0.05; // small concurrency term (was 0.5 spike)

pub struct State {
    // credentials (required env vars, set in UI)
    pub api_key: TextEdit,
    pub site_id: TextEdit,
    pub source_name: TextEdit,
    pub source_password: TextEdit,
    pub api_url: TextEdit, // optional MINDBODY_API_URL
    // sandbox vs production
    pub mode: mcp::Mode,
    pub allow_prod: bool, // CLI: --allow-prod
    // MCP lifecycle
    pub running: bool,
    pub status: String,
    pub url: String,
    // theme driver: 0.0 idle/cool ..= 1.0 very busy/red-hot
    pub busy: f32,
    /// recent timestamped samples for the activity chart
    pub samples: std::collections::VecDeque<activity::Sample>,
    /// chart display interval; click on graph cycles 10s -> 1m -> 10m -> 10s
    pub interval: activity::Interval,
    /// force light/dark; None = follow system
    pub dark_override: Option<bool>,
    child: Option<Child>,
}

impl State {
    fn new(allow_prod: bool) -> Self {
        Self {
            api_key: prefill("MINDBODY_API_KEY"),
            site_id: prefill("MINDBODY_SITE_ID"),
            source_name: prefill("MINDBODY_SOURCE_NAME"),
            source_password: prefill("MINDBODY_SOURCE_PASSWORD"),
            api_url: prefill("MINDBODY_API_URL"),
            mode: mcp::Mode::Sandbox,
            allow_prod,
            running: false,
            status: "Stopped".to_string(),
            url: format!("http://127.0.0.1:{}/mcp", mcp::APP_PORT),
            busy: 0.0,
            samples: std::collections::VecDeque::with_capacity(HISTORY),
            interval: activity::Interval::S10,
            dark_override: None,
            child: None,
        }
    }

    pub fn toggle(&mut self) {
        if self.running {
            self.stop();
        } else {
            self.start();
        }
    }

    pub fn set_production(&mut self, production: bool) {
        // Production is gated behind the CLI switch; cannot enable without it.
        if production && !self.allow_prod {
            self.mode = mcp::Mode::Sandbox;
            self.status = "production disabled: relaunch with --allow-prod".to_string();
            return;
        }
        self.mode = if production {
            mcp::Mode::Production
        } else {
            mcp::Mode::Sandbox
        };
    }

    pub fn cycle_interval(&mut self) {
        self.interval = self.interval.cycle();
    }

    fn credentials(&self) -> mcp::Credentials {
        mcp::Credentials {
            api_key: self.api_key.text.clone(),
            site_id: self.site_id.text.clone(),
            source_name: self.source_name.text.clone(),
            source_password: self.source_password.text.clone(),
            api_url: self.api_url.text.clone(),
        }
    }

    fn start(&mut self) {
        match mcp::spawn_mindbody(
            mcp::CHILD_PORT,
            &mcp::mindbody_repo(),
            &self.credentials(),
            self.mode,
            self.allow_prod,
        ) {
            Ok(child) => {
                self.child = Some(child);
                self.running = true;
                self.status = format!("{:?} MCP exposed at {}", self.mode, self.url);
            }
            Err(e) => {
                self.status = format!("failed to start MCP: {e}");
            }
        }
    }

    fn stop(&mut self) {
        if let Some(mut child) = self.child.take() {
            mcp::kill(&mut child);
        }
        self.running = false;
        self.status = "Stopped".to_string();
    }
}

impl Drop for State {
    fn drop(&mut self) {
        self.stop();
    }
}

fn prefill(var: &str) -> TextEdit {
    // Prefill from the environment; never print the value.
    let mut field = TextEdit::default();
    if let Ok(value) = std::env::var(var) {
        field.replace_text(value);
    }
    field
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Headless-verification scenes: `rune app --scene <name> --snap ... --tree ...`.
type SceneFn = fn(&mut State);
static SCENES: &[(&str, SceneFn)] = &[
    ("default", |_| {}),
    ("light", |s| s.dark_override = Some(false)),
    ("dark", |s| s.dark_override = Some(true)),
    ("active", |s| {
        s.running = true;
        s.status = "Sandbox MCP exposed at http://127.0.0.1:7318/mcp".to_string();
    }),
    ("busy", |s| {
        s.running = true;
        s.busy = 1.0;
        let now = now_ms();
        s.samples = (0..HISTORY)
            .map(|i| activity::Sample {
                t_ms: now.saturating_sub((HISTORY - i) as u64 * 100),
                value: (i as f32 / HISTORY as f32).clamp(0.0, 1.0),
            })
            .collect();
    }),
    ("production", |s| {
        s.allow_prod = true;
        s.mode = mcp::Mode::Production;
        s.running = true;
    }),
];

fn main() {
    // Production gate: explicit CLI switch. Consume it; forward the rest to Rune
    // (so Rune's own headless tooling `--snap`/`--tree` still works).
    let allow_prod = std::env::args().any(|a| a == "--allow-prod");
    let rune_args: Vec<String> = std::env::args()
        .skip(1)
        .filter(|a| a != "--allow-prod")
        .collect();
    let sandbox_only_msg = if allow_prod {
        "production enabled (CLI --allow-prod)"
    } else {
        "sandbox only; relaunch with --allow-prod for production"
    };
    eprintln!("mindbody-mcp-rune: {sandbox_only_msg}");

    // Company branding: app icon (runtime window + taskbar) + executable resource.
    // `set_app_icon` image bytes; `set_app_icon_resource(1)` -> embedded glow.ico (winresource, see build.rs).
    let _ = rune::set_app_icon(include_bytes!("../assets/glow-256.png").to_vec());
    #[cfg(target_os = "windows")]
    rune::set_app_icon_resource(1);

    // App-lifetime loopback proxy: APP_PORT -> CHILD_PORT. Idle until a child
    // is spawned; connections are refused while no child is running.
    let activity = Arc::new(mcp::Activity::default());
    let proxy_shutdown = Arc::new(AtomicBool::new(false));
    let _proxy = mcp::start_proxy(
        mcp::APP_PORT,
        mcp::CHILD_PORT,
        proxy_shutdown.clone(),
        activity.clone(),
    );

    let spec = AppSpec::<State>::new(
        "Mindbody MCP",
        (WINDOW_W, WINDOW_H),
        || State::new(false),
        view::view,
    );
    let spec = AppSpec {
        scenes: SCENES,
        ..spec
    };
    // default window accommodates card min-Y + margins; min_size floor + scrollable fallback

    let app = App::new(spec)
        // default window accommodates card min-Y + margins; min_size floor + scrollable fallback
        .window_options(rune::WindowOptions {
            min_size: Some((WINDOW_W, WINDOW_MIN_H)),
            ..Default::default()
        })
        .init(move || State::new(allow_prod)) // App::init can capture; AppSpec::init can't
        .args(rune_args); // consume --allow-prod ourselves; forward Rune's tooling args

    let handle = app.handle();
    spawn_activity_ticker(handle, activity);

    app.run();
}

/// Map proxy `Activity` to `State::busy` (0..=1) at ~10 Hz; re-render on change.
fn spawn_activity_ticker(handle: rune::AppHandle<State>, activity: Arc<mcp::Activity>) {
    // In headless (--snap/--tree) runs, scenes drive state; don't let live
    // updates overwrite the scene. (`rune::is_headless`.)
    if rune::is_headless() {
        return;
    }
    std::thread::spawn(move || {
        let mut last_tools = 0u64;
        let mut last_bytes = 0u64;
        let mut last = Instant::now();
        loop {
            std::thread::sleep(Duration::from_millis(100));

            let in_flight = activity.in_flight.load(Ordering::Relaxed) as f32;
            let tools = activity.tool_calls.load(Ordering::Relaxed);
            let bytes = activity.bytes.load(Ordering::Relaxed);

            let dt = last.elapsed().as_secs_f32().max(0.001);
            let tool_rate = (tools.saturating_sub(last_tools)) as f32 / dt;
            let byte_rate = (bytes.saturating_sub(last_bytes)) as f32 / dt;
            last_tools = tools;
            last_bytes = bytes;
            last = Instant::now();

            // Raw activity per tick, NOT clamped to full scale: a single query
            // is one sample, not instantly red. "How hard the MCP is working":
            // request rate + throughput + a small concurrency term.
            let raw = (tool_rate / TOOL_FULL + byte_rate / BYTE_FULL + in_flight * IN_FLIGHT_W)
                .clamp(0.0, 1.0);
            let now = now_ms();

            handle.update_if(move |s, tx| {
                // record raw sample
                if s.samples.len() >= HISTORY {
                    s.samples.pop_front();
                }
                s.samples.push_back(activity::Sample {
                    t_ms: now,
                    value: raw,
                });
                // prune by age
                while s
                    .samples
                    .front()
                    .is_some_and(|x| now.saturating_sub(x.t_ms) > MAX_AGE_MS)
                {
                    s.samples.pop_front();
                }
                // SENSITIVITY: rolling average over WINDOW_MS + smoothstep curve
                // => ramps up to full red on a curve, no instant flash.
                let snapshot: Vec<activity::Sample> = s.samples.iter().copied().collect();
                let smoothed = activity::rolling_average(&snapshot, now, WINDOW_MS);
                s.busy = activity::smooth_curve(smoothed);
                // auto-scroll left so latest data sits at the right margin once content overflows
                // glide to end on Rune clock, no per-frame commits (was scroll_to_x instant + commit)
                tx.scroll_to_with(
                    crate::view::CHART_SCROLL_KEY,
                    f32::MAX,
                    0.0,
                    rune::tok::motion::GLIDE,
                );
                true // re-render scrolling chart + busy
            });
        }
    });
}
