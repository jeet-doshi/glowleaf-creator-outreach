import { error, options } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const notFound = async (req: Request) =>
  error(404, "not_found", `No API route at ${new URL(req.url).pathname}. See GET /api/health and the README for the API.`);
export const GET = notFound;
export const POST = notFound;
export const PUT = notFound;
export const DELETE = notFound;
export const PATCH = notFound;
export const OPTIONS = options;
