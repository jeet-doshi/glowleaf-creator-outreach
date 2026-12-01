import type { NextConfig } from "next";

const cors = [
  { key: "Access-Control-Allow-Origin", value: "*" },
  { key: "Access-Control-Allow-Methods", value: "GET,POST,OPTIONS" },
  { key: "Access-Control-Allow-Headers", value: "*" },
];

const nextConfig: NextConfig = {
  serverExternalPackages: ["imapflow", "mailparser", "nodemailer", "xlsx"],
  async headers() {
    return [
      { source: "/api/:path*", headers: cors },
      { source: "/upload", headers: cors },
    ];
  },
};

export default nextConfig;
