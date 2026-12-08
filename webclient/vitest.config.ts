// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="vitest" />
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import packageJson from './package.json'

// Vitest config — kept separate from vite.config.ts to avoid affecting the
// production build. The unit tests run under jsdom so React components can
// render against a DOM. ``setup-tests.ts`` wires @testing-library/jest-dom
// matchers globally.
export default defineConfig({
  plugins: [react()],
  define: {
    // Mirror the vite.config.ts define so components that consume __APP_VERSION__
    // at module scope (e.g. Footer.tsx) resolve correctly in the test environment.
    __APP_VERSION__: JSON.stringify(packageJson.version),
  },
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: ['./src/setup-tests.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
    css: false,
    // CI splits the suite across runners: VITEST_SHARD="<index>/<count>" (see
    // the typescript job in .github/workflows/ci.yml). Unset locally, so a
    // plain `npm test` still runs everything.
    ...(process.env.VITEST_SHARD ? { shard: process.env.VITEST_SHARD } : {}),
  },
})
