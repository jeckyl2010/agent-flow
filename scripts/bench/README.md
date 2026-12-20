# Render benchmarks

Measure what the main view costs, and prove a change draws the same picture. Each starts its own
headless Chrome with a throwaway profile, against a local build.

Build and serve the demo bundle first:

```sh
pnpm --dir web exec vite build --config vite.config.dev.ts --outDir /tmp/af-new
pnpm --dir web exec vite preview --config vite.config.dev.ts --outDir /tmp/af-new --port 4173
```

- `render-bench.mjs`: per scenario, the work of that Chrome's page renderer and GPU process (other
  apps aren't counted): instructions, cycles and energy from the kernel's per-process accounting
  (`proc_pid_rusage`, read by `rusage.c`, compiled on first use; no root needed), and CPU time,
  GPU time (the I/O registry), frame draw times (`?bench`), memory. `--profile` adds the hottest
  functions, with `AF_INCL=<regex>` choosing which are added up inclusively and `AF_CALLERS=<name>`
  sharing one function's time out to the `draw*` functions that call it; `--keys` the atlas's
  churn. `floor` is the least any canvas redrawn 60 times a second costs.
- On Apple Silicon, compare instructions and energy, not CPU %: the clock and the core a process
  runs on change with load, so the same work shows as a different share of a core from run to run.
- `compare.mjs --a <url> --b <url>`: two builds alternating over several rounds, medians, so a busy
  machine weighs on both alike. `--extra-a` / `--extra-b` add a query to one side, `--headed` runs a
  visible window (keep it uncovered: macOS slows hidden windows down).
- `pixel-diff.mjs --a <url> --b <url>`: both builds play the same frames (Math.random seeded, the
  clock and frames stepped by the script) and their screenshots are compared pixel by pixel: the
  largest difference and where it is (`maxAt`), the mean, and the share over 2, 8 and 32 levels.
  `--out <dir>` (it must exist) keeps both screenshots and the difference, 8× brighter.

`?bench=verts` makes the painter count where its vertices come from (`__afVerts()`); counting has a
cost of its own, so it is off under plain `?bench`.
