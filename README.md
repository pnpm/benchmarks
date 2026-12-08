# Benchmarks of JavaScript Package Managers

The current numbers are in [benchmarks.json](./benchmarks.json), and are published as a page at [pnpm.io/benchmarks](https://pnpm.io/benchmarks).

This repository measures; it does not present. It writes one file — `benchmarks.json` — carrying the numbers, the version of every tool they were measured with, and the conditions they were measured under. Which of them a reader is shown, what the columns and rows are called, how the charts look and what the prose around them says are all decided in [pnpm/pnpm.io](https://github.com/pnpm/pnpm.io), which reads that file and renders the page from it (`scripts/update-benchmarks.mjs` there). Wording and presentation change far more often than the measurement does, and keeping them apart means neither drags the other through a benchmark run.

## Usage

```
pnpm install
pnpm run benchmark
```

A run measures every package manager, appends the timings to `results/<manager>/<version>/<fixture>.yaml`, and rewrites `benchmarks.json` from them. The published number for a tool at a version is the minimum of the samples recorded for it — the statistic lives here rather than downstream, because only the code that took the samples knows what they are samples of.

`pnpm run report` rewrites `benchmarks.json` from results already recorded, without provisioning a package manager or starting a registry. It measures nothing, so it cannot invent a number a measuring run failed to record; it fails instead.

The benchmark installs every measured package manager itself, with pnpm 12: it bootstraps a `pnpm@next-12` and uses `pnpm add --global` / `pnpm self-update` to provision npm, pnpm, Yarn, and Bun — each into an isolated directory of its own (`setupPackageManagers.js`). That covers Yarn 6, which is not on the registry anymore — it ships as a platform binary that pnpm fetches from Yarn's GitHub releases. GitHub rate-limits anonymous API calls, so on CI a `GITHUB_TOKEN` should be exported for the release-list request.

Every manager listed in `commandsMap.js` is measured and reported. Which of them a reader is shown is a separate question, answered downstream: pnpm.io draws npm and the pnpm columns, and the rest are measured for comparisons of our own.

## The registry the install benchmark runs against

Every package manager installs through a [pnpr](https://pnpm.io/pnpr) registry of the benchmark's own rather than npmjs, and pnpm 12 is measured a second time with dependency resolution offloaded to that server. `benchmarkRegistry.js` brings all of that up. pnpr is installed from the registry by the benchmark, like the package managers are, and needs no setup.

Five things about it are worth knowing before changing it.

The registry is reached across an emulated network. A registry on the benchmark machine hides what resolving a dependency graph costs — round trips — which is exactly what the `pnpm + pnpr` column exists to measure.

The accelerated scenario makes the server resolve on loopback. pnpr resolves against the registry URL the client sends, and the client's configured registry sits behind the emulated link — so left alone, the server would fetch every packument by crossing that link back into its own public endpoint, paying per graph level the very round trips server-side resolution exists to remove. The accelerated scenario therefore tells the client (through the `PACQUET_BENCHMARK_*` env hooks pnpm carries for the pnpm monorepo's `integrated-benchmark` task, which models the same thing) to have the server resolve against its own un-proxied address, declared as a route in the server's config. That is the production shape — a resolver co-located with its registry — while tarballs still cross the emulated link like every other scenario's.

The accelerated scenario also installs from a different registry on the same server: a [tar registry](https://pnpm.io/registries#tar-registries) (`tarballs: tar`, at `/npm/~zstd/`), which serves every package as the uncompressed tar of its `.tgz`, compressed with zstd for a client that accepts it. pnpm 12.15 and pnpr 0.1.0-alpha.16 are the first that can do this, and no other client can, so every other column keeps installing `.tgz` files from `/npm/`. Both registries sit over the same sources and the same cache. The client declares the tar registry with `serverType: pnpr` in `pnpm-workspace.yaml`, under both of its addresses — the one across the link it downloads from and the un-proxied one the server resolves against.

A tar registry is only as fast as what pnpr has already worked out about it, so the populate pass installs each fixture through it as well as through `/npm/`. pnpr learns a proxied package's tar hash the first time it serves the tar, and until then the package's metadata carries no integrity, so a resolver meeting it would download the tarball mid-resolution to hash it. And pnpr streams a tar at zstd level 3 until a background worker has stored its level-19 encoding — one worker with a short queue that drops what it has no room for, so one burst of five thousand downloads leaves most tars at level 3. The populate pass therefore waits for the queue the install left to drain, then asks for every tar only while the queue has room for its copy, and waits for its encoding. That also keeps the worker idle during the measured runs, instead of compressing on the cores a timed install is using. All this puts the registry in the state one in service settles into rather than the state right after a cold start.

Its cache is filled once per run, by a job of its own. The warm-up is the slowest thing a run does — the current fixtures come to some 5.4k packages and ~3 GB — and it is identical work in every sample job. `pnpm run populate-cache` (`populatePnprCache.js`) does it alone and leaves the storage in `.pnpr-cache`, which the workflow shares with the three measuring jobs through the run's own cache key; each of them points `BENCHMARK_PNPR_CACHE` at it and skips the warm-up. Three jobs warming their own registry is not merely three times the load on the upstreams: it is three *different* answers whenever a package publishes mid-run, and the samples stop being samples of the same thing. A run whose cache didn't arrive warms the registry itself, so a miss costs time rather than numbers.

The populate pass deliberately does not go through the emulated link. Nothing it does is timed, and pulling thousands of packages through a rate-limited proxy while pnpr fetches from its upstreams is both pointless and, at the size of the larger fixture, where the warm-up wedged: a hundred sockets open on the link and no progress.

Packages that are not on npmjs are routed by the server, not by the clients. Bit publishes `@teambit/*` and `@bitdev/*` to a registry of its own, and `alotta-packages` depends on them; the config declares that registry alongside npmjs and puts a `router` in front of both, which resolves each name to the first source whose declared packages claim it. `defaultRegistry` names the router rather than a concrete registry — a concrete one resolves only its own namespace and answers "unclaimed" for everything else, with no fall-through to a sibling. Every manager therefore keeps installing from the single registry URL it is handed, with no scoped-registry configuration of its own, and bit's tarballs cross the emulated link like every other package's.

The numbers are recorded under their own fixture name (`alotta-files-pnpr`), and the runs recorded before the benchmark installed through pnpr are left where they are under `alotta-files`. They were measured against a different registry over a different network, so pooling the two would average unrelated things together. The same rule holds within the name: change the setup in a way that changes what a number means, and the runs recorded before the change have to be deleted, or `min()` pools them with the new ones and a number from the old setup stands in for the new one.

The network is emulated by `latencyProxy.js`, which every client's traffic passes through — including pnpm's resolution requests, at the same round trip, so no client gets a cheaper link than another. The bandwidth cap is enforced for the link as a whole, not per connection: package managers differ enormously in how many connections they open, and a per-connection cap silently hands the most connection-hungry client a multiple of the configured bandwidth — enough to finish a download-bound install in less time than the bytes could physically cross the configured wire. It runs as a process of its own because installs are measured with a synchronous spawn: a proxy inside the benchmark process would accept no connection until the install it is serving had already finished. The same reasoning applies to output — pnpr and the proxy write to files rather than pipes, because nothing drains a pipe while a measured install holds the event loop, and a full pipe buffer would stop the server answering mid-scenario.

## Node.js version management

The Node.js version management section compares pnpm with fnm and nvm. The benchmark installs both itself: fnm from its GitHub release through pnpm's `gh-release:` protocol, and nvm as a clone of its newest tag.

That section times commands inside the shell with `$EPOCHREALTIME`, so it needs Bash 5 or newer on `PATH` and refuses to measure without it. macOS still ships Bash 3.2 as `/bin/bash`:

```
brew install bash
```

## Lockfile Git merge conflicts

`benchmarkLockfileConflicts.js` measures 3-way `git merge-file` conflicts and semantic drift across 29 concurrent-branch scenarios (`lockfileConflictScenarios.js`) for `pnpm-lock.yaml` (`13.0` and `9.0`), `package-lock.json` (npm v3), `yarn.lock` (Berry and Classic v1), `bun.lock`, and `vlt-lock.json`, and writes the results (both across all scenarios and across the subset where `package.json` files merge without conflicts) to [lockfile-conflicts.json](./lockfile-conflicts.json):

```
pnpm run benchmark:conflicts
```
