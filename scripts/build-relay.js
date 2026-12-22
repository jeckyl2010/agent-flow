#!/usr/bin/env node
/**
 * Builds the dev relay by bundling scripts/dev-relay.ts with the code in core/.
 */
'use strict'

const esbuild = require('esbuild')
const path = require('path')

esbuild.buildSync({
  entryPoints: [path.join(__dirname, 'dev-relay.ts')],
  bundle: true,
  platform: 'node',
  target: 'node22',
  outfile: path.join(__dirname, '.dev-relay.js'),
  sourcemap: true,
  logLevel: 'warning',
})
