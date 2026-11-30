/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "standalone",
  // Stabilized in Next.js 15. The experimental key is no longer read, and
  // instrumentation.ts is loaded without experimental.instrumentationHook.
  serverExternalPackages: ["pg", "pdf-parse", "pdfjs-dist"],
  // The upload route spawns parseChild.mjs by path. That file is not a static
  // import, so the standalone trace has to be told about the child and the
  // parser packages it loads. Mammoth's runtime dependencies are listed too;
  // the tracer does not walk a file that was added only by this include.
  outputFileTracingIncludes: {
    "/api/upload": [
      "./lib/domain/ingestion/parseChild.mjs",
      "./node_modules/pdf-parse/**/*",
      "./node_modules/pdfjs-dist/**/*",
      "./node_modules/mammoth/**/*",
      "./node_modules/@xmldom/xmldom/**/*",
      "./node_modules/argparse/**/*",
      "./node_modules/base64-js/**/*",
      "./node_modules/bluebird/**/*",
      "./node_modules/dingbat-to-unicode/**/*",
      "./node_modules/jszip/**/*",
      "./node_modules/pako/**/*",
      "./node_modules/lie/**/*",
      "./node_modules/readable-stream/**/*",
      "./node_modules/safe-buffer/**/*",
      "./node_modules/string_decoder/**/*",
      "./node_modules/inherits/**/*",
      "./node_modules/util-deprecate/**/*",
      "./node_modules/setimmediate/**/*",
      "./node_modules/lop/**/*",
      "./node_modules/path-is-absolute/**/*",
      "./node_modules/underscore/**/*",
      "./node_modules/xmlbuilder/**/*",
    ],
  },
};

export default nextConfig;
