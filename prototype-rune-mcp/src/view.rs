//! Visually striking view for the Mindbody MCP app.
//! Layered surfaces, CSS-style box shadows, gradients, rich typography, vector
//! icons, springs, a kit `LineChart`, and a styled scrollbar — on `rune-kit`
//! semantic tokens (`rune-theme-opencode`, OpenCode's dark/light design system).
//!
//! Under `rune dev`, edits to this file trigger a watch-and-restart (Windows).
//! Headless: `rune app --scene dark --snap out.png --tree tree.json`.

use rune::tok::{motion, type_};
use rune::{
    Cx, El, Icon, ScrollSpec, Shadow, Span, TextStyle, col, el, icon, oklch, rich, text, text_input,
};
use rune_kit::LineChart;
use rune_kit::{ScrollBar, ScrollBarStyle};
use rune_theme_opencode::icons;

use crate::{State, mcp};

/// Company branding: Glow Spa logo (sanitized `assets/glow.svg`, brand colors
/// #7e5732 / #8a6e4b preserved; NOT forced to one color). `Icon::svg`.
const GLOW_LOGO: Icon = Icon::svg("glow", include_str!("../assets/glow.svg"));
/// Glow brand accent (golden brown) from the logo.
const BRAND_HEX: &str = "#7e5732";
/// Glow lighter brown shade from the logo (`cls-2`), used for card titles.
const BRAND_LIGHT_HEX: &str = "#8a6e4b";

/// CSS-style box shadow helper (offset, blur, spread, inset, color).
fn shadow(x: f32, y: f32, blur: f32, spread: f32, color: rune::Color, inset: bool) -> Shadow {
    Shadow {
        x,
        y,
        blur,
        spread,
        color,
        inset,
    }
}

/// X-axis markers: relative time spanning the currently selected window.
fn bucket_labels(now: u64, interval_ms: u64, n: usize) -> Vec<String> {
    let n = n.max(1);
    let start = now.saturating_sub(interval_ms);
    let slot = (interval_ms / n as u64).max(1);
    (0..n)
        .map(|i| rel_time(start + i as u64 * slot + slot / 2, now))
        .collect()
}

/// `-Xs` relative to now; `0s` at the right edge (latest).
fn rel_time(t_ms: u64, now: u64) -> String {
    let rel = now.saturating_sub(t_ms);
    if rel == 0 {
        return "0s".to_string();
    }
    let s = (rel + 500) / 1000;
    if s >= 60 {
        format!("-{}m", s / 60)
    } else {
        format!("-{s}s")
    }
}

pub const CHART_SCROLL_KEY: &str = "mcp-activity-scroll";
const PX_PER_BUCKET: f32 = 16.0;
const CHART_SCROLL_W: f32 = 480.0; // bounded; scroll_x inside, auto-tail

pub fn view(s: &State, cx: &mut Cx<State>) -> El {
    // ── dark / light ─────────────────────────────────────────────────────────
    let dark = s.dark_override.unwrap_or_else(|| cx.system_dark());
    let kit = rune_theme_opencode::kit(dark);
    let t = rune::tok::theme(dark);

    // ── Heat theme: base colour by how hard the MCP is working ───────────────
    // Cool idle -> red hot very busy (OKLCH; animated in Oklab by Rune).
    let busy = s.busy.clamp(0.0, 1.0);
    let idle = oklch(if dark { 0.17 } else { 0.97 }, 0.03, 255.0);
    let heat = oklch(0.60, 0.26, 28.0);
    let base = idle.mix(heat, busy * 0.85); // page tint, never fully red

    let accent = match s.mode {
        mcp::Mode::Sandbox => oklch(0.70, 0.15, 152.0), // green sandbox
        mcp::Mode::Production => oklch(0.64, 0.23, 25.0), // red production
    };
    let hot = oklch(0.68, 0.25, 35.0);

    // layered surfaces
    let surface = oklch(if dark { 0.23 } else { 1.0 }, 0.01, 265.0);
    let surface_hi = oklch(if dark { 0.28 } else { 0.99 }, 0.01, 265.0);
    let ink = oklch(if dark { 0.96 } else { 0.18 }, 0.01, 265.0);
    let ink_dim = oklch(if dark { 0.70 } else { 0.45 }, 0.01, 265.0);
    let outline = oklch(1.0, 0.0, 0.0).alpha(if dark { 0.08 } else { 0.12 });
    let shadow_color = oklch(0.0, 0.0, 0.0).alpha(if dark { 0.55 } else { 0.18 });
    // Glow brand accent (golden brown), kept distinct from sandbox/production accent.
    let brand = rune::color::hex(BRAND_HEX).unwrap_or(accent);
    let brand_light = rune::color::hex(BRAND_LIGHT_HEX).unwrap_or(brand);
    // Card-title shade: lighter brown on dark, darker brown on light.
    let title_shade = if dark { brand_light } else { brand };

    // ── Header ───────────────────────────────────────────────────────────────
    let title = rich(
        "Mindbody MCP",
        vec![Span::new(10, 13).color(brand).bold()], // "MCP" accented in Glow brand
    )
    .font(type_::TITLE)
    .color(ink)
    .text_shadow(0.0, 1.0, 2.0, shadow_color);

    let header = el()
        .w_full()
        .radius(16.0)
        .continuous_corners()
        .fill(surface_hi)
        .gradient(surface_hi, surface)
        .border(1.0, outline)
        .box_shadow(shadow(0.0, 8.0, 24.0, 0.0, shadow_color, false))
        .box_shadow(shadow(0.0, 1.0, 0.0, 0.0, outline, true)) // inset hairline
        .padding(20.0)
        .child(
            col()
                .gap(12.0)
                .child(
                    // company branding: Glow Spa logo + app title
                    el().gap(12.0)
                        .child(icon(&GLOW_LOGO, 34.0)) // brand colors preserved, not one-color
                        .child(icon(&icons::SERVER, 18.0).icon_one_color())
                        .child(title),
                )
                .child(status_line(s, ink_dim, accent))
                .child(heat_meter(busy, hot, t.control_track)),
        );

    // ── Credentials card ─────────────────────────────────────────────────────
    let style = TextStyle::new(14.0, 400.0);
    let field = |label: &'static str,
                 value: &rune::TextEdit,
                 pick: fn(&mut State) -> &mut rune::TextEdit,
                 secure: bool,
                 icon_ref: &'static rune::Icon| {
        let mut input = text_input(value, style).on_edit(pick).label(label);
        if secure {
            input = input.secure();
        }
        col()
            .gap(9.0)
            .child(
                el().child(icon(icon_ref, 14.0).icon_one_color())
                    .child(text(label).font(type_::LABEL).color(ink_dim)),
            )
            .child(
                input
                    .w_full()
                    .radius(10.0)
                    .border(1.0, outline)
                    .fill(surface)
                    .padding(11.0),
            )
    };

    let api_key = field(
        "MINDBODY_API_KEY",
        &s.api_key,
        |s| &mut s.api_key,
        true,
        &icons::LOCK,
    );
    let source_name = field(
        "MINDBODY_SOURCE_NAME",
        &s.source_name,
        |s| &mut s.source_name,
        false,
        &icons::KEYBOARD,
    );
    let source_password = field(
        "MINDBODY_SOURCE_PASSWORD",
        &s.source_password,
        |s| &mut s.source_password,
        true,
        &icons::LOCK,
    );
    let api_url = field(
        "MINDBODY_API_URL (optional)",
        &s.api_url,
        |s| &mut s.api_url,
        false,
        &icons::SERVER,
    );

    let site_field = if s.mode == mcp::Mode::Production {
        field(
            "MINDBODY_SITE_ID",
            &s.site_id,
            |s| &mut s.site_id,
            false,
            &icons::SHIELD,
        )
    } else {
        col()
            .gap(9.0)
            .child(
                el().child(icon(&icons::SHIELD, 14.0).icon_one_color())
                    .child(text("MINDBODY_SITE_ID").font(type_::LABEL).color(ink_dim)),
            )
            .child(text(format!("{} (sandbox, pinned)", mcp::SANDBOX_SITE_ID)).color(ink))
    };

    let credentials = card(
        col()
            .gap(16.0)
            .child(section_title("Credentials", ink, title_shade))
            .child(api_key)
            .child(source_name)
            .child(source_password)
            .child(site_field)
            .child(api_url),
        surface,
        outline,
        shadow_color,
    );

    // ── Activity chart card (rune-kit LineChart) ─────────────────────────────
    // Scrolling sideways; click cycles display interval 10s -> 1m -> 10m -> 10s.
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let samples: Vec<crate::activity::Sample> = s.samples.iter().copied().collect();
    let history =
        crate::activity::bucket_series(&samples, now, s.interval.ms(), crate::activity::BUCKETS);
    // time-based x-axis markers spanning the currently selected window
    let labels = bucket_labels(now, s.interval.ms(), history.len());
    // bounded width, not infinite; content scrolls horizontally; newest tail at right margin
    let chart_w = PX_PER_BUCKET * crate::activity::BUCKETS as f32;
    let chart = LineChart::new("mcp-activity")
        .label(format!("MCP activity ({})", s.interval.label()))
        .labels(labels)
        .series_colored("busy", history, accent.mix(hot, busy))
        .range(0.0, 1.0)
        .height(120.0)
        .build(kit)
        .w(chart_w)
        .on_press(|s: &mut State| s.cycle_interval()); // click cycles interval
    // horizontal scrolling chart; app itself scrolls vertically
    let chart_scroll = el()
        .w_full()
        .max_w(CHART_SCROLL_W)
        .scroll_x()
        .key(CHART_SCROLL_KEY)
        .child(chart);
    let activity = card(
        col()
            .gap(14.0)
            .child(section_title("MCP activity", ink, title_shade))
            .child(
                text(format!(
                    "interval {} (click graph to cycle 10s / 1m / 10m)",
                    s.interval.label()
                ))
                .font(type_::LABEL)
                .color(ink_dim),
            )
            .child(chart_scroll),
        surface,
        outline,
        shadow_color,
    );

    // ── Controls ─────────────────────────────────────────────────────────────
    let prod_allowed = s.allow_prod;
    let is_prod = s.mode == mcp::Mode::Production;
    let prod_switch = kit_switch(
        "prod-switch",
        "prod-knob",
        is_prod,
        prod_allowed,
        accent,
        t.control_off,
        t.knob,
        move |s: &mut State| {
            if prod_allowed {
                s.set_production(!is_prod);
            }
        },
    );
    let mode_label = if prod_allowed {
        format!("{:?}", s.mode)
    } else {
        "Sandbox (production needs --allow-prod)".to_string()
    };
    let mode_card = card(
        col()
            .gap(14.0)
            .child(section_title("Mode", ink, title_shade))
            .child(
                el().child(prod_switch)
                    .child(text(mode_label).color(ink_dim)),
            )
            .child(
                text(if is_prod {
                    "Production — live Mindbody site"
                } else {
                    "Sandbox — MINDBODY_SITE_ID -99"
                })
                .font(type_::LABEL)
                .color(ink_dim),
            ),
        surface,
        outline,
        shadow_color,
    );

    let running = s.running;
    let start_switch = kit_switch(
        "switch",
        "knob",
        running,
        true,
        accent,
        t.control_off,
        t.knob,
        |s: &mut State| s.toggle(),
    );
    let controls = card(
        col()
            .gap(14.0)
            .child(section_title("MCP server", ink, title_shade))
            .child(
                el().child(start_switch)
                    .child(text(if running { "Stop MCP" } else { "Start MCP" }).color(ink)),
            )
            .child(
                el().child(
                    icon(
                        if running {
                            &icons::CIRCLE_CHECK
                        } else {
                            &icons::STOP
                        },
                        14.0,
                    )
                    .icon_one_color(),
                )
                .child(text(&s.url).font(type_::LABEL).color(ink_dim)),
            ),
        surface,
        outline,
        shadow_color,
    );

    // ── Scrollable content + styled scrollbar ────────────────────────────────
    let content = col()
        .w_full()
        .gap(20.0)
        .padding(24.0)
        .child(header)
        .child(credentials)
        .child(activity)
        .child(mode_card)
        .child(controls);

    // Must be a `col()`: in an `el()` (a flex row) the content column is a row item, stretched
    // to the viewport's height on the cross axis, so nothing overflows and it never scrolls (#138).
    let viewport = col()
        .w_full()
        .grow(1.0) // share of bounded root; replaces h_full
        .min_h(0.0) // allow shrinking so it can overflow + scroll
        .scroll(ScrollSpec::default())
        .child(content);
    let scrolled = viewport.scroll_bar_styled(ScrollBarStyle::from_kit(kit).hover_target());

    // root: bounded height; vertical gradient + heat tint; min_h(0) so child scroll viewport can shrink+scroll
    col()
        .w_full()
        .h_full()
        .min_h(0.0)
        .fill(base)
        .gradient(idle.mix(base, 0.5), base)
        .child(scrolled)
}

fn card(child: El, surface: rune::Color, outline: rune::Color, shadow_color: rune::Color) -> El {
    el().w_full()
        .radius(14.0)
        .continuous_corners()
        .fill(surface)
        .border(1.0, outline)
        .box_shadow(shadow(0.0, 6.0, 18.0, 0.0, shadow_color, false))
        .box_shadow(shadow(0.0, 1.0, 0.0, 0.0, outline, true))
        .hover_border(outline.alpha(0.28))
        .hover(outline.alpha(0.04))
        .motion(motion::SNAPPY)
        .padding(18.0)
        .child(child)
}

fn section_title(label: &str, _ink: rune::Color, brand_light: rune::Color) -> El {
    text(label).font(type_::SECTION).color(brand_light)
}

fn status_line(s: &State, ink_dim: rune::Color, accent: rune::Color) -> El {
    let dot = el()
        .size(8.0, 8.0)
        .radius(4.0)
        .fill(if s.running { accent } else { ink_dim });
    let mode = match s.mode {
        mcp::Mode::Sandbox => "SANDBOX",
        mcp::Mode::Production => "PRODUCTION",
    };
    el().gap(12.0).child(dot).child(
        text(if s.running {
            format!("{mode} · running · {}", s.url)
        } else {
            format!("{mode} · stopped")
        })
        .font(type_::LABEL)
        .color(ink_dim),
    )
}

fn heat_meter(busy: f32, hot: rune::Color, track: rune::Color) -> El {
    let fill = oklch(0.62, 0.10, 255.0).mix(hot, busy);
    el().w_full()
        .h(8.0)
        .radius(4.0)
        .fill(track)
        .child(
            el().w(busy * 100.0)
                .h(8.0)
                .radius(4.0)
                .fill(fill)
                .motion(motion::SNAPPY),
        )
        // flames at very busy
        .child(if busy >= 0.85 {
            text(" 🔥🔥🔥").font(type_::LABEL)
        } else if busy >= 0.5 {
            text(" 🔥").font(type_::LABEL)
        } else {
            text("")
        })
}

#[allow(clippy::too_many_arguments)]
fn kit_switch(
    key: &'static str,
    knob_key: &'static str,
    on: bool,
    enabled: bool,
    accent: rune::Color,
    control_off: rune::Color,
    knob: rune::Color,
    on_press: impl Fn(&mut State) + 'static,
) -> El {
    let knob = el()
        .key(knob_key)
        .size(18.0, 18.0)
        .radius(9.0)
        .fill(knob)
        .absolute(if on { 18.0 } else { 2.0 }, 2.0)
        .motion(motion::SNAPPY);
    el().key(key)
        .role("switch")
        .label(if on { "On" } else { "Off" })
        .checked(on)
        .focusable(enabled)
        .size(38.0, 22.0)
        .radius(11.0)
        .fill(if on { accent } else { control_off })
        .motion(motion::SNAPPY)
        .box_shadow(shadow(
            0.0,
            1.0,
            3.0,
            0.0,
            oklch(0.0, 0.0, 0.0).alpha(0.3),
            true,
        ))
        .hover(oklch(1.0, 0.0, 0.0).alpha(0.08)) // smooth hover overlay + spring
        .on_press(on_press)
        .child(knob)
}

#[cfg(test)]
mod tests {
    use super::view;
    use crate::State;
    use rune::{Env, Runtime, ScrollBars};

    const W: f32 = 560.0;

    fn app(h: f32) -> Runtime<State> {
        let mut rt = Runtime::new(State::new(false), view, (W, h), Env::new(true, 1.0));
        rt.set_system_scroll_bars(ScrollBars::Always);
        rt.frame(0.0);
        rt.frame(1.0 / 60.0);
        rt
    }

    fn rect(rt: &Runtime<State>, key: &str) -> [f32; 4] {
        rt.elements()
            .into_iter()
            .find(|e| e.key.as_deref() == Some(key))
            .unwrap_or_else(|| panic!("no element keyed {key}"))
            .rect
    }

    /// #138: content taller than the window gets a sized scroll bar, and the wheel and a thumb
    /// drag both reach the last card.
    #[test]
    fn overflowing_window_scrolls_and_sizes_its_scroll_bar() {
        let mut rt = app(400.0);
        let bar = rect(&rt, "scroll-bar");
        let thumb = rect(&rt, "thumb");
        let last = rect(&rt, "switch");
        assert!(
            last[1] > 400.0,
            "the last card starts below the window: {last:?}"
        );
        assert!(bar[3] > 300.0, "the bar spans the viewport: {bar:?}");
        assert!(
            thumb[3] > 0.0 && thumb[3] < bar[3],
            "the thumb shows the visible share: {thumb:?} in {bar:?}"
        );

        rt.wheel(W / 2.0, 200.0, -200.0);
        rt.frame(2.0 / 60.0);
        assert_eq!(rect(&rt, "switch")[1], last[1] - 200.0, "the wheel scrolls");

        let x = thumb[0] + thumb[2] / 2.0;
        let y = rect(&rt, "thumb")[1] + 4.0;
        rt.pointer_move(x, y);
        rt.pointer_down(x, y);
        rt.frame(3.0 / 60.0);
        rt.pointer_move(x, 399.0);
        rt.frame(4.0 / 60.0);
        rt.pointer_up(x, 399.0);
        rt.frame(5.0 / 60.0);
        let end = rect(&rt, "switch");
        assert!(
            end[1] + end[3] <= 400.0,
            "dragging the thumb to the end brings the last card into view: {end:?}"
        );
    }

    /// Content that fits: no thumb, and the wheel moves nothing.
    #[test]
    fn fitting_window_has_no_thumb_and_does_not_scroll() {
        let mut rt = app(1400.0);
        assert_eq!(
            rect(&rt, "thumb")[3],
            0.0,
            "no thumb when nothing overflows"
        );
        let last = rect(&rt, "switch");
        rt.wheel(W / 2.0, 200.0, -200.0);
        rt.frame(2.0 / 60.0);
        assert_eq!(rect(&rt, "switch"), last, "nothing to scroll");
    }
}
