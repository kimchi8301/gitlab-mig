import { handle, parseTarget } from "@/lib/api";
import { UserError } from "@/lib/context";
import { adoptBaseline } from "@/lib/tools";

export const dynamic = "force-dynamic";
export const maxDuration = 900;

/**
 * 양쪽에 다 있는 항목의 지금 상태를 기준선으로 잡는다(원격에는 쓰지 않음). keys가 없으면 전체.
 * syncEnabled가 꺼져 있어도 허용하는 예외다: 서버가 막는 "쓰기"는 원격(대상 서버)에 쓰는 동작이고,
 * 이 요청은 로컬 기준선 파일만 바꾼다(비교만 하는 동안에도 충돌 표시를 정리할 수 있게)
 */
export const POST = handle(async (req) => {
  const body = (await req.json()) as { kind?: unknown; mapping?: unknown; direction?: unknown; pair?: unknown; keys?: unknown };
  const t = parseTarget(body);
  if (!t.tool) throw new UserError("기준선 잡기는 jenkins·nexus 에서만 씁니다.");
  if (body.keys !== undefined && !(Array.isArray(body.keys) && body.keys.every((k) => typeof k === "string"))) {
    throw new UserError("keys는 문자열 배열이어야 합니다.");
  }
  return adoptBaseline(t.tool, body.keys as string[] | undefined);
});
