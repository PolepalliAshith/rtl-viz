# RTL Visualizer (Web)

100% client-side, interactive, zoomable Verilog / SystemVerilog schematic viewer running entirely in your browser via WebAssembly Yosys (`@yowasp/yosys`) and ELK layout.

- **No backend required** — your RTL never leaves your browser.
- **Zero install** — open in any modern browser.
- **Three zoom levels** — **Block** (hierarchy + logic clouds) → **RTL** (word-level operators) → **Gate** (generic gates).

## Live Demo

https://polepalliashith.github.io/rtl-viz/

## Features

- Built-in example designs (**16-bit Ripple Adder**, **16:1 Multiplexer**, **Full Adder**)
- Load directly from a **public GitHub repo, folder, file URL, or raw `.v`/`.sv` URL** (**From URL** button, or via `?url=<encoded-url>`)
- Upload multiple `.v` / `.sv` / `.vh` / `.svh` files
- Paste Verilog / SystemVerilog directly in the browser
- Scroll-zoom or double-click blocks to dive deeper, click any node to inspect connections and source lines
