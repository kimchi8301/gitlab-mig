import { handle } from "@/lib/api";
import { readHistory } from "@/lib/history";

export const dynamic = "force-dynamic";

export const GET = handle(async () => readHistory());
