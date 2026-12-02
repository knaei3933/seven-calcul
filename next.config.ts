import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  typedRoutes: true,
  serverExternalPackages: ["@sparticuz/chromium", "playwright-core"],
};

export default nextConfig;
