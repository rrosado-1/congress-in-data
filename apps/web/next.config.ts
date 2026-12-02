import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // The build type-checks only the app. Tests may import the sync's code (and through it the
  // `postgres` package), which Vercel's install for this app doesn't include; `npm run
  // typecheck` still checks them with tsconfig.json.
  typescript: { tsconfigPath: "tsconfig.build.json" },
};

export default nextConfig;
