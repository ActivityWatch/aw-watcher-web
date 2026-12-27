import { defineConfig } from 'vite'
import webExtension, { readJsonFile } from 'vite-plugin-web-extension'

function generateManifest() {
  const manifest = readJsonFile('src/manifest.json')
  const pkg = readJsonFile('package.json')
  return {
    name: pkg.name,
    description: pkg.description,
    version: pkg.version,
    ...manifest,
  }
}

export default defineConfig({
  build: {
    minify: false,
    outDir: 'build',
  },
  plugins: [
    webExtension({
      manifest: generateManifest,
      additionalInputs: [
        'src/consent/index.html',
        'src/consent/main.ts',
        'src/offscreen.html',
        'src/content/urlInTitle.ts',
      ],
      browser: process.env.VITE_TARGET_BROWSER,
      // The check downloads a schema from GitHub on every build, and a failed
      // download fails the build. Only `make dev` runs it.
      skipManifestValidation: process.env.NODE_ENV !== 'development',
    }),
  ],
})
