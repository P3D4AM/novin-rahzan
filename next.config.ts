import type { NextConfig } from "next";
import path from "path";

const nextConfig: NextConfig = {
  output: "standalone",
  // v1.9.3: make the workspace root EXPLICIT. Without this, Next/Turbopack
  // INFERS the root from lockfiles — inside a nested checkout (e.g. a git
  // worktree checked out under the parent project) it inferred the PARENT
  // directory, emitted .next/standalone/server.js under the wrong root and
  // pulled the sibling worktree into the bundle trace (~17 MB of junk).
  // An explicit root keeps the build self-contained everywhere (CI included).
  turbopack: {
    root: path.join(__dirname),
  },
  // v1.10.0-audit: the legacy v1.0.0 `ignoreBuildErrors: true` is REMOVED —
  // `next build` now type-checks for real (tsc --noEmit is the repo's gate and
  // is clean, so this hardening is free and honest).
  reactStrictMode: false,
};

export default nextConfig;
