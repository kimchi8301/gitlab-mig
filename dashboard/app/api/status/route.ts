import { handle } from "@/lib/api";
import { compareProgress } from "@/lib/progress";
import { syncStatus } from "@/lib/status";

export const dynamic = "force-dynamic";

export const GET = handle(async () => ({ ...syncStatus, compares: compareProgress() }));
