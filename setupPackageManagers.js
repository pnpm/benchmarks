'use strict'
import fs from 'node:fs'
import path from 'node:path'

import spawn from 'cross-spawn'
import YAML from 'js-yaml'
import pathKey from 'path-key'

import { yamlText } from './benchmarkFixture.js'

/**
 * pnpm 12 installs the other package managers natively: `pnpm add --global`
 * resolves npm, Yarn, and Bun through their trusted release channels and
 * verifies each npm-published one against npm's signature, and
 * `pnpm self-update` does the same for pnpm itself. The benchmark uses that
 * instead of installing whatever npm package shares a manager's name — which
 * for Yarn 6 (a Rust binary published on GitHub, not npm) used to take a
 * downloader of its own. fnm, which the Node.js section measures, comes from
 * its GitHub release the same way, through `gh-release:`.
 *
 * Every manager is provisioned into a `PNPM_HOME` of its own, so its
 * executable, its packages, and the store they came from all live under the
 * one directory the scenarios put on `PATH` — `<managersDir>/bin` is where
 * the executables land.
 */

// The pnpm every other manager is installed with. It is itself installed the
// only way that works before any pnpm 12 exists on the machine: as a package,
// by whatever pnpm the machine has.
const INSTALLER_SPEC = 'pnpm@next-12'

/**
 * Installs the pnpm 12 that provisions every package manager, and returns the
 * path to its executable. It lives in a directory of its own that no scenario
 * ever puts on `PATH`, so the installer can never be what a benchmark measures.
 */
export function bootstrapInstaller (setupDir) {
  fs.mkdirSync(setupDir, { recursive: true })
  fs.writeFileSync(path.join(setupDir, 'package.json'), '{}', 'utf8')
  // pnpm holds versions younger than `minimumReleaseAge` back, and the
  // benchmark exists to measure the newest release, not the newest mature one.
  fs.writeFileSync(
    path.join(setupDir, 'pnpm-workspace.yaml'),
    yamlText({ packages: ['.'], minimumReleaseAge: 0 }),
    'utf8'
  )
  // pnpm 12 ships its Rust binary via an install script, so the build must be
  // allowed; otherwise the `pnpm` bin is left as a placeholder that errors out.
  run('pnpm', ['add', INSTALLER_SPEC, '--allow-build=pnpm'], { cwd: setupDir, stdio: 'inherit' })
  return path.join(setupDir, 'node_modules/.bin/pnpm')
}

/**
 * Provisions every benchmarked package manager into its directory.
 *
 * A package manager that fails to install is worse than a failed benchmark:
 * the scenarios still find the machine's own `npm`/`pnpm`/`bun` further down
 * PATH and quietly measure that version instead of the one being benchmarked.
 * That is why every install here throws on failure.
 */
export function provisionPackageManagers (installerPnpm, managersDirs) {
  provision(installerPnpm, managersDirs.npm, ['add', '--global', 'npm@latest'])
  provisionPnpm11(installerPnpm, managersDirs.pnpm11)
  provisionPnpm12(installerPnpm, managersDirs.pnpm12)
  // `yarn@6` rather than `yarn@latest`: a specifier that doesn't commit to a
  // major resolves to Yarn Berry from npm, while the benchmark measures the
  // current Yarn line — the Rust rewrite released on GitHub.
  provision(installerPnpm, managersDirs.yarn, ['add', '--global', 'yarn@6'])
  provision(installerPnpm, managersDirs.bun, ['add', '--global', 'bun@latest'])
  provisionFnm(installerPnpm, managersDirs.fnm)
}

/**
 * fnm is not a package manager, but it is installed the same way: from its
 * GitHub release, through pnpm's `gh-release:` protocol, into a pnpm home of
 * its own.
 *
 * pnpm picks a release asset by the system and architecture in its name, and
 * fnm's names don't follow that: `fnm-linux.zip` is the x64 build and
 * `fnm-arm64.zip` the Linux arm64 one. So the assets are described in
 * `ghReleaseTools`, which pnpm reads from the `pnpm-workspace.yaml` of the
 * directory it runs in, not from the global configuration.
 *
 * nvm stays a clone (see `cloneNvm`): it is a shell script with no release
 * assets at all, so there is nothing for `gh-release:` to download.
 */
function provisionFnm (installerPnpm, managersDir) {
  const workspaceFile = path.join(managersDir, 'pnpm-workspace.yaml')
  const workspace = fs.existsSync(workspaceFile)
    ? YAML.load(fs.readFileSync(workspaceFile, 'utf8')) ?? {}
    : {}
  workspace.ghReleaseTools = {
    'Schniz/fnm': {
      asset: 'fnm-{{.OS}}.{{.Format}}',
      format: 'zip',
      replacements: { darwin: 'macos' },
      overrides: [
        { goos: 'linux', goarch: 'arm64', asset: 'fnm-arm64.{{.Format}}' },
      ],
      // fnm has one macOS build, used on both architectures, and an x64-only
      // Windows build.
      supported_envs: ['linux', 'darwin', 'windows/amd64'],
    },
  }
  fs.writeFileSync(workspaceFile, yamlText(workspace), 'utf8')
  provision(installerPnpm, managersDir, ['add', '--global', 'fnm@gh-release:Schniz/fnm'])
}

/**
 * The pnpm the registry's populate pass installs with. Exported because
 * `populatePnprCache.js` provisions this one alone: nothing it does is
 * timed, so the managers the benchmark measures would be installed for
 * no one.
 *
 * pnpm refuses `pnpm add --global pnpm`: switching pnpm is `self-update`'s
 * job, so that is what installs both pnpm lines. The v11 column pins the
 * line's own dist-tag rather than `latest`, which would follow the
 * registry's default tag onto pnpm 12 the moment that becomes the stable
 * line — and this column exists to measure the previous major.
 */
export function provisionPnpm11 (installerPnpm, managersDir) {
  provision(installerPnpm, managersDir, ['self-update', 'latest-11'])
}

/**
 * The pnpm the registry's populate pass installs with. Exported for
 * `populatePnprCache.js`, which provisions this one alone: nothing it
 * does is timed, so the managers the benchmark measures would be
 * installed for no one.
 *
 * pnpm 12 rather than pnpm 11 because the populate pass resolves the
 * whole graph, and the two resolvers are not in the same league on a
 * large one: the `alotta-packages` graph takes pnpm 12 six seconds and
 * pnpm 11 twenty-one minutes.
 */
export function provisionPnpm12 (installerPnpm, managersDir) {
  provision(installerPnpm, managersDir, ['self-update', 'next-12'])
}

function provision (installerPnpm, managersDir, args) {
  const pathEnv = pathKey()
  const env = Object.create(process.env)
  // The manager's own pnpm home: executables in `<managersDir>/bin`, packages
  // and store next to them, nothing shared with the machine or the other
  // managers.
  env.PNPM_HOME = managersDir
  // pnpm refuses to install globally when the global bin directory is not in
  // PATH.
  env[pathEnv] = [path.join(managersDir, 'bin'), process.env[pathEnv]].join(path.delimiter)
  // Left to itself, pnpm links a globally installed package manager as a shim
  // that re-resolves the version on every invocation, so a project's pin wins
  // over the global install. The benchmark measures the package manager, not
  // the shim, so the executables have to be linked directly.
  env.PNPM_CONFIG_GLOBAL_SHIMS = 'false'
  // `self-update` deliberately ignores what a project's `pnpm-workspace.yaml`
  // says about release maturity — a repository must not decide whether the
  // binary gets replaced — so the benchmark's `minimumReleaseAge: 0` has to
  // arrive through the trusted env-var layer instead.
  env.PNPM_CONFIG_MINIMUM_RELEASE_AGE = '0'
  run(installerPnpm, args, { cwd: managersDir, env, stdio: 'inherit' })
}

function run (command, args, opts) {
  const result = spawn.sync(command, args, opts)
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`\`${path.basename(command)} ${args.join(' ')}\` failed with status code ${result.status}`)
  }
}
