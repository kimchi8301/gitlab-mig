import { handle } from "@/lib/api";
import { lastWrites } from "@/lib/history";
import { compareProgress } from "@/lib/progress";
import { serverStartedAt, syncStatus } from "@/lib/status";

export const dynamic = "force-dynamic";

export const GET = handle(async () => ({ ...syncStatus, compares: compareProgress(), lastWrite: lastWrites(), serverStartedAt }));
