// Relative paths, not the `@/` alias the rest of the repo uses: Node loads this
// file directly, before any bundler, and cannot resolve `@/`. Moving either
// required file means updating these two paths (the second is in headers()).
const { frameDenySource } = require('./lib/security/frame-deny-source.cjs');
const createNextIntlPlugin = require('next-intl/plugin');

// The interface-language request config (§138 t-1071): locale, messages and
// formats per request. No i18n routing, so no URL changes. See
// .context/ui/i18n.md.
const withNextIntl = createNextIntlPlugin('./lib/i18n/request.ts');

/**
 * Hosts allowed to reach Next's internal dev endpoints (HMR socket,
 * `/_next/*` dev resources). Next allows `localhost` and `*.localhost` on its
 * own and blocks everything else, so an app served through a local reverse
 * proxy — `https://myapp.test` in front of the loopback port — loses hot reload
 * with "Blocked cross-origin request to Next.js dev resource" until its
 * hostname is named here.
 *
 * Derived from the URLs the app is *already* configured to be served on rather
 * than hardcoded, so no fork has to edit this file: set NEXT_PUBLIC_APP_URL and
 * BETTER_AUTH_URL to the proxied hostname and hot reload follows.
 * ALLOWED_DEV_ORIGINS adds anything else (a LAN IP for device testing, or a
 * `*.myapp.test` wildcard if you serve tenants on subdomains).
 *
 * Development only — Next ignores this key in production builds. It widens
 * nothing in a deployed app.
 *
 * @returns {string[]}
 */
function allowedDevOrigins() {
  const hosts = new Set();

  for (const url of [process.env.NEXT_PUBLIC_APP_URL, process.env.BETTER_AUTH_URL]) {
    if (!url) continue;
    try {
      const { hostname } = new URL(url);
      if (hostname) hosts.add(hostname);
    } catch {
      // A malformed URL is lib/env.ts's problem to report, not this file's —
      // it validates both at startup with a far better message.
    }
  }

  for (const host of (process.env.ALLOWED_DEV_ORIGINS ?? '').split(',')) {
    const trimmed = host.trim();
    if (trimmed) hosts.add(trimmed);
  }

  return [...hosts];
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Standalone output for Docker deployments — but NOT when a deployment
  // adapter is driving the build (Vercel).
  //
  // Next 16.3.0 stopped emitting `next-server.js.nft.json` under Turbopack when
  // an adapter is present, on the grounds that "adapters don't read these
  // files" (vercel/next.js#93684). `output: 'standalone'` does read it —
  // `writeStandaloneDirectory` opens it — so the two together fail the build
  // with `ENOENT: .next/next-server.js.nft.json` (vercel/next.js#93915).
  //
  // Vercel never needed standalone: it builds its own serverless output and
  // the setting was only ever here for `docker-compose`/self-hosting, where no
  // adapter exists and the file is still generated. Keying on VERCEL keeps
  // both paths working. Revisit once the upstream interaction is fixed.
  output: process.env.VERCEL ? undefined : 'standalone',

  // A production build type-checks what it ships, not the tests, which are half
  // the program: with them it needed more than the 4 GB the Dockerfile allows
  // (t-1276). `npm run type-check` still covers everything, and CI runs it.
  typescript: {
    tsconfigPath: process.env.NODE_ENV === 'production' ? 'tsconfig.build.json' : 'tsconfig.json',
  },

  // Strict mode for React
  reactStrictMode: true,

  // See allowedDevOrigins() above — dev-only, derived from the app's own URLs.
  allowedDevOrigins: allowedDevOrigins(),

  // Prevent Next.js from bundling Prisma's WASM query compiler.
  // Without this, Turbopack/webpack breaks the WASM module loading.
  // `ioredis` is an optional peer dep loaded lazily by the Redis rate-limit
  // store; marking it external silences the "Module not found" warning when
  // it isn't installed (the runtime try/catch already handles absence).
  // `@opentelemetry/api` is the same pattern — opt-in tracer dep loaded
  // lazily by `lib/orchestration/tracing/otel-bootstrap.ts`.
  // `pdf-parse` and `pdfjs-dist` both dynamically `import('./pdf.worker.mjs')`
  // from inside their own package, via a variable specifier no static analysis
  // can follow. That breaks in two independent ways:
  //   1. Bundling — Turbopack pulls them into `.next/dev/server/chunks/` and the
  //      relative target isn't copied alongside. Marking both external is the
  //      fix: they stay in node_modules where relative resolution works.
  //   2. Tracing — on Vercel the Node file tracer never uploads
  //      `pdf.worker.mjs` into the function at all, so externalizing doesn't
  //      help. `pdf-parser.ts` fixes that half by importing the worker with a
  //      literal specifier and registering it on `globalThis.pdfjsWorker`,
  //      which pdfjs prefers over resolving one itself.
  // Both symptoms read the same: "Setting up fake worker failed: Cannot find
  // module …/pdf.worker.mjs". Keep both halves.
  serverExternalPackages: [
    '@prisma/client',
    '@prisma/adapter-pg',
    'ioredis',
    '@opentelemetry/api',
    'pdf-parse',
    'pdfjs-dist',
    // Native canvas backend. `pdf-parser.ts` imports it to polyfill the
    // `DOMMatrix`/`Path2D`/`ImageData` globals pdfjs-dist needs in Node.
    // It ships platform-specific `.node` binaries that must not be bundled.
    '@napi-rs/canvas',
    // Core's OCR (§129 t-1258). It starts a worker thread from a script
    // inside its own package (`src/worker-script/node/index.js`), and the
    // engine loads its WebAssembly from beside itself; bundled, neither path
    // exists. Kept in node_modules, and the files no import reaches are
    // traced in below.
    'tesseract.js',
  ],

  // Files the OCR reads by path, which no `import` reaches, so the tracer
  // never finds them: the worker script and what it requires, the engine
  // (the `.js` loader and its `.wasm`, in plain, SIMD and relaxed SIMD builds;
  // the worker picks one by what the CPU supports), and the English model,
  // LSTM only. The engine is the full build, not the `-lstm` one: in Node,
  // tesseract.js 7 hands `getCore` a boolean where it checks for an OEM, so
  // the `-lstm` builds are never loaded (a run of the standalone output in
  // node:24-alpine, with nothing else to fall back on, found it).
  // `tests/unit/next-config-ocr-trace.test.ts` checks each file is matched. Without them `output: 'standalone'` and the
  // Docker image read no image (spec § Images, "The build"). Every route
  // under /api, since a chat turn can arrive on several; standalone output
  // copies each file once whatever the number of routes.
  outputFileTracingIncludes: {
    '/api/**': [
      './node_modules/tesseract.js/package.json',
      './node_modules/tesseract.js/src/**/*.js',
      './node_modules/tesseract.js-core/package.json',
      './node_modules/tesseract.js-core/tesseract-core{,-simd,-relaxedsimd}.{js,wasm}',
      './node_modules/@tesseract.js-data/eng/package.json',
      './node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz',
      './node_modules/{bmp-js,is-url,regenerator-runtime,wasm-feature-detect}/**/*',
      // Core's document worker (§129 t-1261): a child process started from a
      // plain-JavaScript entry by path, which no `import` reaches, so the
      // tracer never sees it or what it loads. The entry and its watchdog,
      // then the libraries it imports from `node_modules`: pdf-parse's ESM
      // build (the one the in-process parser loads) over pdfjs-dist's legacy
      // build and its worker, the canvas polyfill and whichever platform
      // binary is installed, and mammoth with its dependencies: the files the tracer
      // finds, not whole packages (each route's trace lists every one, and
      // a whole-package glob tripled the count). Without them the
      // standalone output, the Docker image and a Vercel function read no
      // PDF or DOCX (each is `unreadable`, and blocked where the mode
      // protects). `tests/unit/next-config-document-worker-trace.test.ts`
      // traces the entry and checks every file it loads is matched here.
      './lib/privacy/media/document-worker{,-watchdog}.mjs',
      './node_modules/pdf-parse/package.json',
      './node_modules/pdf-parse/dist/pdf-parse/{esm/**/*.js,cjs/index.cjs}',
      './node_modules/pdfjs-dist/package.json',
      './node_modules/pdfjs-dist/build/pdf.worker.mjs',
      './node_modules/pdfjs-dist/legacy/build/pdf.mjs',
      './node_modules/@napi-rs/canvas/{package.json,*.js}',
      './node_modules/@napi-rs/canvas-*/{package.json,*.node}',
      './node_modules/{mammoth,jszip,lie,immediate,core-util-is,string_decoder,@xmldom/xmldom,xmlbuilder}/{package.json,lib/**/*.js}',
      './node_modules/{lop,pako}/{package.json,index.js,lib/**/*.js}',
      './node_modules/{base64-js,option,process-nextick-args,safe-buffer}/{package.json,index.js}',
      './node_modules/dingbat-to-unicode/{package.json,dist/**/*.js}',
      './node_modules/inherits/{package.json,inherits.js,inherits_browser.js}',
      './node_modules/readable-stream/{package.json,readable.js,lib/**/*.js,node_modules/**/*.{js,json}}',
      './node_modules/setimmediate/{package.json,setImmediate.js}',
      './node_modules/underscore/{package.json,underscore-node.cjs,underscore-node-f.cjs,underscore-umd.js}',
      './node_modules/util-deprecate/{package.json,node.js}',
    ],
  },

  // Security headers
  async headers() {
    return [
      {
        // Embed widget routes — allow framing and cross-origin access
        source: '/api/v1/embed/:path*',
        headers: [
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff',
          },
        ],
      },
      {
        // DENY everywhere except the path prefixes a fork lists in
        // lib/app/frameable-paths.json. On those, proxy.ts sets the framing
        // headers itself: DENY and `frame-ancestors 'none'` unless the fork's
        // lib/app/frame-ancestors.ts names sites for that request. With the
        // list empty (vanilla Sunrise) the source is '/(.*)' and nothing
        // changes. Why this is a path list: lib/security/frame-deny-source.cjs.
        source: frameDenySource(require('./lib/app/frameable-paths.json')),
        headers: [
          {
            key: 'X-Frame-Options',
            value: 'DENY',
          },
        ],
      },
      {
        source: '/(.*)',
        headers: [
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff',
          },
          {
            key: 'Referrer-Policy',
            value: 'strict-origin-when-cross-origin',
          },
        ],
      },
    ];
  },
};

module.exports = withNextIntl(nextConfig);
