// next.config.js — SmartStock LiveRetail Next.js configuration
// (Single config file. Next.js loads next.config.js before next.config.ts, so a
// second .ts file was silently ignored; its settings are merged here.)

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Output standalone bundle for Netlify/Docker deployment
  output: 'standalone',

  // Strict mode catches extra renders in dev; production parity.
  reactStrictMode: true,

  // Do not ship browser source maps by default.
  productionBrowserSourceMaps: false,

  // Allow images from Supabase storage
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: '*.supabase.co',
      },
    ],
  },

  experimental: {
    // Tree-shake icon imports (expects a list of package names).
    optimizePackageImports: ['lucide-react'],
    serverActions: {
      allowedOrigins: ['localhost:3000'],
    },
  },

  // Disable x-powered-by header for security
  poweredByHeader: false,
};

module.exports = nextConfig;
