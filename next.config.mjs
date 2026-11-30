/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "standalone",
  // Stabilized in Next.js 15. The experimental key is no longer read, and
  // instrumentation.ts is loaded without experimental.instrumentationHook.
  serverExternalPackages: ["pg", "pdf-parse", "pdfjs-dist"],
};

export default nextConfig;
