import { outreachGET, outreachPOST } from "@/lib/outreach-handler";
import { options } from "@/lib/http";

export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

export const POST = outreachPOST;
export const GET = outreachGET;
export const OPTIONS = options;
