import { createHash } from "node:crypto";
import { norm } from "./diff-core";

/** 필드별 해시. 변수 값 같은 비밀도 원문 없이 "바뀌었는지"만 비교할 수 있다. */
export type Snap = Record<string, string>;

/** 기준선이 없는 항목(이관 직후 등)을 판단할 때 쓰는 시각 정보 */
export type Stamps = {
  originUpdated?: string;
  destUpdated?: string;
  originCreated?: string;
  destCreated?: string;
  titleDiffers?: boolean;
};

// 이관·동기화로 만든 항목은 작성 시각이 초 단위까지 같다. 그보다 벌어지면 따로 만든 항목으로 본다.
const CREATED_TOLERANCE_MS = 2_000;

export function hashSnap(fields: Record<string, unknown>): Snap {
  return Object.fromEntries(
    Object.entries(fields).map(([k, v]) => [k, createHash("sha256").update(norm(v)).digest("hex").slice(0, 16)]),
  );
}

/**
 * 원본 값으로 덮어쓰면 대상 쪽 수정이 사라지는 경우 그 사유를 돌려준다.
 * baseOrigin·baseDest: 마지막으로 두 쪽을 맞췄을 때 각 쪽의 값(기준선).
 */
export function conflictReason(
  origin: Snap,
  dest: Snap,
  baseOrigin: Snap | undefined,
  baseDest: Snap | undefined,
  stamps?: Stamps,
): string | undefined {
  const differing = Object.keys(origin).filter((f) => origin[f] !== dest[f]);
  if (differing.length === 0) return undefined;

  if (baseDest) {
    const destChanged = differing.filter((f) => baseDest[f] !== undefined && dest[f] !== baseDest[f]);
    if (destChanged.length === 0) return undefined;
    const both = destChanged.some((f) => baseOrigin?.[f] !== undefined && origin[f] !== baseOrigin[f]);
    const names = destChanged.join(", ");
    return both ? `양쪽에서 수정됨 (${names})` : `대상에서 수정됨 (${names}): 동기화하면 되돌아감`;
  }

  if (!stamps) return undefined;
  const { originCreated, destCreated, originUpdated, destUpdated } = stamps;
  if (
    stamps.titleDiffers &&
    originCreated &&
    destCreated &&
    Math.abs(Date.parse(originCreated) - Date.parse(destCreated)) > CREATED_TOLERANCE_MS
  ) {
    return "작성 시각과 제목이 달라 서로 다른 항목일 수 있음";
  }
  if (originUpdated && destUpdated && Date.parse(destUpdated) > Date.parse(originUpdated)) {
    return "대상이 더 최근에 수정됨";
  }
  return undefined;
}
