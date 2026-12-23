/** @type {import('next').NextConfig} */
export default {
  serverExternalPackages: ["pg"],
  experimental: {
    serverActions: {
      bodySizeLimit: "10mb",
      // The app is served through a proxy, so allow its domains to submit forms.
      allowedOrigins: ["**.replit.dev", "**.replit.app", "**.repl.co"],
    },
  },
  // The Replit preview is served through a proxy on these domains.
  allowedDevOrigins: ["**.replit.dev", "**.replit.app", "**.repl.co", "127.0.0.1"],
};
