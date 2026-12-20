# Render benchmarks

Measure what the main view costs, and prove a change draws the same picture. Each starts its own
headless Chrome with a throwaway profile, against a local build.

Build and serve the demo bundle first:

```sh
pnpm --dir web exec vite build --config vite.config.dev.ts --outDir /tmp/af-new
pnpm --dir web exec vite preview --config vite.config.dev.ts --outDir /tmp/af-new --port 4173
```

- `render-bench.mjs`: per scenario, the CPU of that Chrome's page renderer and GPU process (other
  apps aren't counted), its GPU time (macOS's per-process accounting, from the I/O registry), frame
  draw times (`?bench`), memory. `--profile` adds the hottest functions; `--keys` the atlas's
  churn. `floor` is the least any canvas redrawn 60 times a second costs.
- `compare.mjs --a <url> --b <url>`: two builds alternating over several rounds, medians, so a busy
  machine weighs on both alike.
- `pixel-diff.mjs --a <url> --b <url>`: both builds play the same frames (Math.random seeded, the
  clock and frames stepped by the script) and their screenshots are compared pixel by pixel.

`?bench=verts` makes the painter count where its vertices come from (`__afVerts()`); counting has a
cost of its own, so it is off under plain `?bench`.
