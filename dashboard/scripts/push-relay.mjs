#!/usr/bin/env node
/**
 * push-relay — source GitLab 시스템 훅(push) → 대시보드 소스(repos) 동기화
 *
 * 웨이브에 든 그룹의 프로젝트에 push가 오면, 바뀐 브랜치·태그만 골라
 * 같은 서버의 대시보드 API(POST /api/sync, kind=repos, source → target)를 부른다.
 * git push 자체는 대시보드가 하므로 충돌 판정(분기·강제 push 금지)도 대시보드 규칙을 그대로 따른다.
 *
 * 환경변수
 *   RELAY_TOKEN     필수. source 시스템 훅의 Secret token과 같은 값
 *   WAVE_GROUPS     필수. 훅을 받을 source 그룹 전체 경로, 쉼표 구분 (예: "dx-demo,team-a")
 *                   대시보드 그룹 매핑에 같은 source 경로가 있어야 한다
 *   RELAY_HOST      기본 0.0.0.0
 *   RELAY_PORT      기본 3200
 *   DASHBOARD_URL   기본 http://127.0.0.1:3100
 *   RELAY_DEBOUNCE_MS 기본 3000. 이 시간 동안 들어온 이벤트를 매핑별로 모아 한 번에 보낸다
 *
 * 실행: node scripts/push-relay.mjs
 */
import http from "node:http";
import { timingSafeEqual } from "node:crypto";

const TOKEN = process.env.RELAY_TOKEN ?? "";
const clean = (p) => p.trim().replace(/^\/+|\/+$/g, "");
const WAVES = (process.env.WAVE_GROUPS ?? "").split(",").map(clean).filter(Boolean);
const HOST = process.env.RELAY_HOST ?? "0.0.0.0";
const PORT = Number(process.env.RELAY_PORT ?? 3200);
const DASHBOARD = (process.env.DASHBOARD_URL ?? "http://127.0.0.1:3100").replace(/\/+$/, "");
const DEBOUNCE = Number(process.env.RELAY_DEBOUNCE_MS ?? 3000);
const MAX_BODY = 5 * 1024 * 1024;
const ZERO = /^0+$/;

if (!TOKEN || WAVES.length === 0) {
  console.error("RELAY_TOKEN 과 WAVE_GROUPS 를 지정해야 합니다.");
  process.exit(1);
}

const log = (...a) => console.log(new Date().toISOString(), ...a);

const under = (path, group) => path === group || path.startsWith(`${group}/`);

function tokenOk(got) {
  const a = Buffer.from(String(got ?? ""));
  const b = Buffer.from(TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** 시스템 훅 본문 → [프로젝트 경로, [{ref, after}]] */
function changesOf(body) {
  const path = body.project?.path_with_namespace;
  if (!path) return null;
  if (body.event_name === "push" || body.event_name === "tag_push") {
    return [path, [{ ref: body.ref, after: body.after }]];
  }
  if (body.event_name === "repository_update" && Array.isArray(body.changes)) {
    return [path, body.changes.map((c) => ({ ref: c.ref, after: c.after }))];
  }
  return null;
}

/** refs/heads/x → branch::x, refs/tags/x → tag::x (대시보드 repos 항목 키 형식) */
function refKey(ref) {
  if (typeof ref !== "string") return null;
  if (ref.startsWith("refs/heads/")) return `branch::${ref.slice(11)}`;
  if (ref.startsWith("refs/tags/")) return `tag::${ref.slice(10)}`;
  return null;
}

async function dashboard(path, init) {
  const res = await fetch(`${DASHBOARD}${path}`, init);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${res.status} ${body.error ?? ""}`.trim());
  return body;
}

/** 프로젝트 경로가 속한 대시보드 매핑 (가장 긴 source 경로 우선) */
async function findMapping(path) {
  const { groupMappings = [] } = await dashboard("/api/settings");
  let best = null;
  groupMappings.forEach((m, i) => {
    const src = clean(m.source ?? "");
    if (src && under(path, src) && path !== src && (!best || src.length > best.src.length)) best = { i, src, target: clean(m.target ?? "") };
  });
  return best;
}

// "매핑 번호|source|target" → { 매핑, 보낼 키 }. 대시보드는 한 번에 하나만 실행하므로 여기서도 순서대로 보낸다
const pending = new Map();
let timer = null;
let running = false;

function enqueue(m, keys) {
  const id = `${m.i}|${m.src}|${m.target}`;
  const job = pending.get(id) ?? { m, set: new Set() };
  for (const k of keys) job.set.add(k);
  pending.set(id, job);
  if (!timer && !running) timer = setTimeout(flush, DEBOUNCE);
}

async function flush() {
  timer = null;
  running = true;
  try {
    while (pending.size) {
      const [id, { m, set }] = pending.entries().next().value;
      pending.delete(id);
      const mapping = m.i;
      const keys = [...set];
      try {
        const r = await dashboard("/api/sync", {
          method: "POST",
          headers: { "content-type": "application/json" },
          // auto: 사람이 고른 요청이 아니므로 대시보드가 충돌 항목(분기된 브랜치 등)과 강제 push를 건너뛴다.
          // source·target: 매핑을 찾은 뒤 대시보드에서 매핑 순서가 바뀌었으면 대시보드가 거부한다(다른 매핑에 쓰지 않게)
          body: JSON.stringify({ kind: "repos", mapping, source: m.src, target: m.target, direction: "forward", keys, auto: true }),
          signal: AbortSignal.timeout(15 * 60_000),
        });
        log(`동기화 mapping=${mapping} 요청 ${keys.length} 성공 ${r.ok} 실패 ${r.failed} 건너뜀 ${r.skipped}`);
        for (const x of r.results ?? []) if (!x.ok) log(`  실패 ${x.title}: ${x.message ?? x.action}`);
      } catch (e) {
        log(`동기화 실패 mapping=${mapping} 키 ${keys.join(", ")}: ${e.message}`);
      }
    }
  } finally {
    running = false;
  }
}

async function handle(body) {
  const parsed = changesOf(body);
  if (!parsed) return;
  const [path, changes] = parsed;
  if (!WAVES.some((g) => under(path, g))) return;
  const m = await findMapping(path);
  if (!m) {
    log(`매핑 없음: ${path} (대시보드 그룹 매핑에 source 그룹을 등록하세요)`);
    return;
  }
  const rel = path.slice(m.src.length + 1);
  const keys = [];
  for (const c of changes) {
    const key = refKey(c.ref);
    if (!key) continue;
    if (ZERO.test(String(c.after ?? ""))) {
      log(`삭제는 전파하지 않음: ${path} ${c.ref}`);
      continue;
    }
    keys.push(`${rel}::${key}`);
  }
  if (keys.length === 0) return;
  // target에 프로젝트가 없을 때만 대시보드가 이 키로 프로젝트를 만든다. 있으면 일치 항목이 없어 무시된다
  keys.push(`${rel}::project`);
  log(`수신 ${body.event_name} ${path} by ${body.user_name ?? body.user_username ?? "?"}: ${keys.slice(0, -1).join(", ")}`);
  enqueue(m, keys);
}

const server = http.createServer((req, res) => {
  if (req.method !== "POST" || req.url !== "/hook") {
    res.writeHead(404).end();
    return;
  }
  if (!tokenOk(req.headers["x-gitlab-token"])) {
    res.writeHead(401).end();
    return;
  }
  const chunks = [];
  let size = 0;
  req.on("data", (c) => {
    size += c.length;
    if (size > MAX_BODY) {
      res.writeHead(413).end();
      req.destroy();
      return;
    }
    chunks.push(c);
  });
  req.on("end", () => {
    if (res.writableEnded) return;
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      res.writeHead(400).end();
      return;
    }
    // GitLab이 기다리지 않게 먼저 응답하고 처리한다
    res.writeHead(200).end();
    handle(body).catch((e) => log(`처리 실패: ${e.message}`));
  });
});

server.listen(PORT, HOST, () => log(`push-relay ${HOST}:${PORT} 웨이브 그룹: ${WAVES.join(", ")} → ${DASHBOARD}`));
