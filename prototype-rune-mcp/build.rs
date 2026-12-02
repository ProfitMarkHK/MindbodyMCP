//! Windows: embed the executable icon resource + product metadata so
//! `prototype-rune-mcp.exe` shows the Glow icon in Explorer/taskbar, not the
//! default Rust/Cargo icon. `winresource` is a Windows-only build-dep.
//!
//! Explorer caches icons; `ie4uinit -show` / restart Explorer, or touch the
//! exe, if it doesn't refresh. Runtime window/taskbar icons are also set via
//! `rune::set_app_icon` + `rune::set_app_icon_resource` in `main`.
fn main() {
    #[cfg(windows)]
    {
        let mut res = winresource::WindowsResource::new();
        res.set_icon("assets/glow.ico"); // resource id 1 (default)
        res.set("ProductName", "Glow Mindbody MCP");
        res.set("FileDescription", "Glow Mindbody MCP");
        res.set("CompanyName", "Glow");
        if let Err(e) = res.compile() {
            // don't fail non-Windows CI; warn
            println!("cargo:warning=winresource compile failed: {e}");
        }
    }
    println!("cargo:rerun-if-changed=assets/glow.ico");
    println!("cargo:rerun-if-changed=build.rs");
}
