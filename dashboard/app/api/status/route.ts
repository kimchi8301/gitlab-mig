import { handle } from "@/lib/api";
import { syncStatus } from "@/lib/status";

export const dynamic = "force-dynamic";

export const GET = handle(async () => syncStatus);
