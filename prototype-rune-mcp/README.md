# prototype-rune-mcp

A Rune desktop application.

## Develop

```sh
rune dev
```

Edit `src/view.rs` to see live updates. Struct/state or signature changes automatically trigger a rebuild and relaunch.

## Verify

```sh
rune check
cargo test
cargo run -- --snap preview.png --scene on
```

## Rune pin

Pinned to Rune `dev` revision `d90c69baa990`. Update `rune` and every `[patch.crates-io]` entry together, then run `rune check --pins-only`.
