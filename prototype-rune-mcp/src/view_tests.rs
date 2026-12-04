//! Runtime regression test for credential layout (issue #142): labels, field
//! text and the read-only site value sit on one text column.
//!
//! Measured through `Runtime::elements()` on the real `view::view`, at the app's
//! 560x980 window size, in both themes and both sandbox/production modes.

use rune::runtime::ElementInfo;
use rune::{Env, Runtime};

/// The app's default window (see `WINDOW_W`/`WINDOW_H` in `main.rs`).
const WINDOW: (f32, f32) = (560.0, 980.0);
/// Label text and field text may differ by at most this many points.
const TOLERANCE: f32 = 1.0;
/// Minimum clear space between a label icon and its label text.
const MIN_ICON_GAP: f32 = 6.0;

/// The five credential rows, in order; same labels in sandbox and production.
const CREDENTIAL_LABELS: [&str; 5] = [
    "MINDBODY_API_KEY",
    "MINDBODY_SOURCE_NAME",
    "MINDBODY_SOURCE_PASSWORD",
    "MINDBODY_SITE_ID",
    "MINDBODY_API_URL (optional)",
];

/// The read-only pinned value shown for `MINDBODY_SITE_ID` in sandbox mode.
fn sandbox_site_text() -> String {
    format!("{} (sandbox, pinned)", crate::mcp::SANDBOX_SITE_ID)
}

/// Render `view::view` headlessly for `mode`/`dark` and return the element tree.
fn render(mode: crate::mcp::Mode, dark: bool) -> Vec<ElementInfo> {
    let mut state = crate::State::new(false);
    state.mode = mode;
    state.allow_prod = true;
    state.dark_override = Some(dark);
    state.api_key = rune::TextEdit::new("k");
    state.site_id = rune::TextEdit::new("12345");
    state.source_name = rune::TextEdit::new("src");
    state.source_password = rune::TextEdit::new("pw");
    state.api_url = rune::TextEdit::default();

    let mut rt = Runtime::new(state, crate::view::view, WINDOW, Env::new(dark, 1.0));
    rt.frame(0.0);
    rt.settle_all();
    rt.frame(0.0);
    rt.elements()
}

/// First element matching `pred`.
fn find(els: &[ElementInfo], pred: impl Fn(&ElementInfo) -> bool) -> &ElementInfo {
    els.iter()
        .find(|e| pred(e))
        .unwrap_or_else(|| panic!("element not found"))
}

/// Label text element for `label` (role `"text"`, `text == label`).
fn label_text<'a>(els: &'a [ElementInfo], label: &str) -> &'a ElementInfo {
    find(els, |e| {
        e.role == "text" && e.text.as_deref() == Some(label)
    })
}

/// Textbox for `label`.
fn textbox<'a>(els: &'a [ElementInfo], label: &str) -> &'a ElementInfo {
    find(els, |e| {
        e.role == "textbox" && e.label.as_deref() == Some(label)
    })
}

/// Left edge where a textbox's own text starts (`rect[0]` + `inset[0]`).
fn field_text_left(e: &ElementInfo) -> f32 {
    e.rect[0] + e.inset[0]
}

/// `Some(icon)` for the icon sharing the label's row.
fn label_icon<'a>(els: &'a [ElementInfo], label: &ElementInfo) -> Option<&'a ElementInfo> {
    let parent = label.parent?;
    els.iter()
        .find(|e| e.role == "icon" && e.parent == Some(parent))
}

/// Labels, field text and (in sandbox) the pinned site value share one column,
/// and label icons sit in the gutter with `MIN_ICON_GAP` clear of the text.
fn assert_credentials_share_one_text_column(
    els: &[ElementInfo],
    mode: crate::mcp::Mode,
    dark: bool,
) {
    let production = mode == crate::mcp::Mode::Production;
    let mut label_left: Option<f32> = None;

    for label in CREDENTIAL_LABELS {
        let label_el = label_text(els, label);
        let left = label_el.rect[0];
        if let Some(first) = label_left {
            assert!(
                (left - first).abs() <= TOLERANCE,
                "label '{label}' left {left} != first label left {first} (mode={mode:?} dark={dark})"
            );
        }
        label_left = Some(left);

        // Every credential row carries a textbox in production; in sandbox the
        // MINDBODY_SITE_ID row is read-only text instead.
        let is_read_only_site_row = label == "MINDBODY_SITE_ID" && !production;
        if is_read_only_site_row {
            let value = find(els, |e| {
                e.role == "text" && e.text.as_deref() == Some(&sandbox_site_text())
            });
            let value_left = value.rect[0] + value.inset[0];
            assert!(
                (value_left - left).abs() <= TOLERANCE,
                "sandbox site value left {value_left} != label left {left} (dark={dark})"
            );
        } else {
            let field_left = field_text_left(textbox(els, label));
            assert!(
                (field_left - left).abs() <= TOLERANCE,
                "label '{label}' left {left} != textbox text left {field_left} (mode={mode:?} dark={dark})"
            );
        }

        // Icon hangs in the gutter, `MIN_ICON_GAP` clear of the label text.
        let icon =
            label_icon(els, label_el).unwrap_or_else(|| panic!("label '{label}' has no icon"));
        let gap = left - (icon.rect[0] + icon.rect[2]);
        assert!(
            gap >= MIN_ICON_GAP,
            "icon-to-label gap {gap} < {MIN_ICON_GAP} for '{label}' (mode={mode:?} dark={dark})"
        );
    }
}

#[test]
fn credentials_labels_field_text_and_site_value_share_one_column() {
    for mode in [crate::mcp::Mode::Sandbox, crate::mcp::Mode::Production] {
        for dark in [false, true] {
            let els = render(mode, dark);
            assert_credentials_share_one_text_column(&els, mode, dark);
        }
    }
}
