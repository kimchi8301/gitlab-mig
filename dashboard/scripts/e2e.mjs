// 통합 테스트: 실행 중인 대시보드(API)와 실제 source/target GitLab으로 양방향 동기화를 검증한다.
// 사용법: npm run dev (다른 터미널) → npm run e2e
// 주의: 설정의 첫 번째 그룹 매핑에 테스트 데이터를 만든다. 운영 인스턴스에서 실행하지 않는다.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DASH = process.env.DX_DASHBOARD_URL ?? "http://127.0.0.1:3100";
const cfg = JSON.parse(fs.readFileSync(new URL("../data/config.json", import.meta.url), "utf8"));
const ROOT = cfg.groupMappings[0];
const RUN = Date.now().toString(36);
const KINDS = ["users", "groups", "repos", "members", "labels", "milestones", "issues", "mrs", "variables"];
const enc = encodeURIComponent;

let passed = 0;
const failures = [];
function check(name, ok, detail = "") {
  if (ok) passed++;
  else failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  [${detail}]`}`);
}

async function gl(side, method, p, body, sudo) {
  const res = await fetch(`${cfg[side].url}/api/v4${p}`, {
    method,
    headers: {
      "PRIVATE-TOKEN": cfg[side].token,
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(sudo ? { Sudo: sudo } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${side} ${method} ${p} → ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

async function dash(method, p, body) {
  const res = await fetch(`${DASH}${p}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

const diff = async (kind, direction) => (await dash("GET", `/api/diff?kind=${kind}&mapping=0&direction=${direction}`)).body;
const sync = (kind, direction, keys) => dash("POST", "/api/sync", { kind, mapping: 0, direction, keys });

async function syncAll(direction, label) {
  for (const kind of KINDS) {
    const { status, body } = await sync(kind, direction);
    const bad = (body.results ?? []).filter((r) => !r.ok).map((r) => `${r.title}: ${r.message}`);
    check(`${label} 동기화 ${kind} (${body.ok ?? 0}건)`, status === 200 && body.failed === 0, body.error ?? bad.join(" | "));
  }
}

/** 고칠 수 없는 항목(수동 처리 대상)을 뺀 나머지에 차이가 없는지 확인 */
async function expectInSync(direction, label, allow = () => false) {
  for (const kind of KINDS) {
    const d = await diff(kind, direction);
    const left = (d.items ?? []).filter((i) => (i.status === "missing" || i.status === "different") && !allow(kind, i));
    check(`${label} 재비교 ${kind}: 차이 0`, !d.error && left.length === 0, d.error ?? left.map((i) => `${i.scope} ${i.title} ${i.status}`).join(" | "));
  }
}

const setOptions = (options) =>
  dash("PUT", "/api/settings", {
    source: { url: cfg.source.url, token: "" },
    target: { url: cfg.target.url, token: "" },
    groupMappings: cfg.groupMappings,
    options: { ...cfg.options, ...options },
  });

const projectPath = (side, rel) => enc(`${ROOT[side]}/${rel}`);
const commit = (side, rel, branch, file, content, extra = {}) =>
  gl(side, "POST", `/projects/${projectPath(side, rel)}/repository/files/${enc(file)}`, {
    branch,
    content,
    commit_message: `e2e ${RUN}: ${file}`,
    ...extra,
  });
const branchSha = async (side, rel, branch) =>
  (await gl(side, "GET", `/projects/${projectPath(side, rel)}/repository/branches/${enc(branch)}`)).commit.id;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sshPublicKey() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dx-e2e-"));
  try {
    execFileSync("ssh-keygen", ["-t", "ed25519", "-N", "", "-q", "-C", `e2e-${RUN}`, "-f", path.join(dir, "k")]);
    return fs.readFileSync(path.join(dir, "k.pub"), "utf8").trim();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}


// 기존 프로젝트에는 미러 등 다른 설정이 걸려 있을 수 있어, 검증은 매번 새로 만든 그룹·프로젝트에서 한다
const GROUP = `team-${RUN}`;
const APP = `${GROUP}/web-${RUN}`;
const VAR = `VAR_${RUN.toUpperCase()}`;
const find = (d, text) => (d.items ?? []).find((i) => i.scope.startsWith(GROUP) && i.title.includes(text));

// ── 0. 설정 API ──────────────────────────────────────────
console.log(`\n== 0. 설정 (run ${RUN})`);
{
  const { body } = await dash("GET", "/api/settings");
  const raw = JSON.stringify(body);
  check("설정 응답에 토큰 원문 없음", !raw.includes(cfg.source.token) && !raw.includes(cfg.target.token));
  check("토큰 설정 여부 표시", body.source.tokenSet && body.target.tokenSet);
  const bad = await dash("PUT", "/api/settings", { ...body, source: { url: "ftp://x" }, target: { url: cfg.target.url } });
  check("잘못된 URL은 400", bad.status === 400, `status ${bad.status}`);
  const kept = await setOptions({ syncEnabled: false, allowForcePush: false });
  check("토큰을 비워 저장해도 기존 토큰 유지", kept.status === 200 && kept.body.source.tokenSet);
  const tests = (await dash("POST", "/api/settings/test")).body;
  check("연결 테스트 source", tests[0].ok && tests[0].isAdmin, tests[0].error);
  check("연결 테스트 target", tests[1].ok && tests[1].isAdmin, tests[1].error);
  const off = await sync("labels", "forward");
  check("동기화가 꺼져 있으면 정방향을 서버가 거부", off.status === 400, `status ${off.status}`);
  const offReverse = await sync("labels", "reverse");
  check("동기화가 꺼져 있으면 역방향도 서버가 거부", offReverse.status === 400, `status ${offReverse.status}`);
  check("꺼져 있어도 비교는 가능", (await dash("GET", "/api/diff?kind=labels&mapping=0&direction=forward")).status === 200);
  const badInterval = await setOptions({ intervalMinutes: 1.5 });
  check("정수가 아닌 주기는 400", badInterval.status === 400, `status ${badInterval.status}`);
  const wrong = await dash("GET", "/api/diff?kind=nope&mapping=0&direction=forward");
  check("알 수 없는 종류는 400", wrong.status === 400);
}

// ── 1. 기준선: 양쪽을 먼저 맞춘다 ────────────────────────
console.log("\n== 1. 기준선");
await setOptions({ syncEnabled: true });
await syncAll("forward", "기준선 정방향");
await syncAll("reverse", "기준선 역방향");
await expectInSync("forward", "기준선");

// ── 2. source 에 새 그룹·프로젝트와 내용 만들기 ──────────
console.log("\n== 2. source 에 신규 그룹·프로젝트 생성");
const carol = `carol-${RUN}`;
const srcCarol = await gl("source", "POST", "/users", {
  username: carol,
  name: `Carol ${RUN}`,
  email: `${carol}@dx.example.com`,
  force_random_password: true,
  skip_confirmation: true,
});
await gl("source", "POST", `/users/${srcCarol.id}/keys`, { title: "laptop", key: sshPublicKey() });
const alice = (await gl("source", "GET", "/users?username=alice"))[0];
const srcRoot = await gl("source", "GET", `/groups/${enc(ROOT.source)}`);
const srcGroup = await gl("source", "POST", "/groups", { name: `Team ${RUN}`, path: GROUP, parent_id: srcRoot.id, description: "e2e 하위그룹" });
const srcApp = await gl("source", "POST", "/projects", { name: `web-${RUN}`, path: `web-${RUN}`, namespace_id: srcGroup.id, initialize_with_readme: true, description: "e2e 프로젝트" });
await gl("source", "POST", `/groups/${srcGroup.id}/members`, { user_id: srcCarol.id, access_level: 30 });
await gl("source", "POST", `/projects/${srcApp.id}/members`, { user_id: srcCarol.id, access_level: 40 });
await gl("source", "POST", `/projects/${srcApp.id}/repository/tags`, { tag_name: "v0.1", ref: "main", message: "주석 태그" });
await gl("source", "POST", `/projects/${srcApp.id}/repository/branches`, { branch: "feat-a", ref: "main" });
await commit("source", APP, "feat-a", "feat-a.txt", "feature a");
await gl("source", "POST", `/projects/${srcApp.id}/labels`, { name: "feature", color: "#00aa00", description: "e2e" });
await gl("source", "POST", `/groups/${srcGroup.id}/labels`, { name: "prio", color: "#aa0000" });
const srcMs = await gl("source", "POST", `/projects/${srcApp.id}/milestones`, { title: "m1", due_date: "2027-01-31", description: "e2e" });
// alice 명의로 이슈를 만들어 작성자 유지를 검증한다
const srcIssue = await gl(
  "source",
  "POST",
  `/projects/${srcApp.id}/issues`,
  { title: "E2E issue", description: "본문\n\n- 항목", labels: "feature,prio", assignee_ids: [srcCarol.id], milestone_id: srcMs.id, due_date: "2027-02-01" },
  "alice",
);
await gl("source", "POST", `/projects/${srcApp.id}/issues/${srcIssue.iid}/notes`, { body: "첫 댓글" }, "alice");
const srcNote2 = await gl("source", "POST", `/projects/${srcApp.id}/issues/${srcIssue.iid}/notes`, { body: "둘째 댓글" });
const srcMr = await gl("source", "POST", `/projects/${srcApp.id}/merge_requests`, {
  source_branch: "feat-a",
  target_branch: "main",
  title: "E2E MR A",
  description: "MR 본문",
  assignee_id: alice.id,
  labels: "feature",
});
await gl("source", "POST", `/projects/${srcApp.id}/merge_requests/${srcMr.iid}/notes`, { body: "MR 댓글" });
await gl("source", "POST", `/projects/${srcApp.id}/variables`, { key: VAR, value: `secret-${RUN}`, masked: true });
await gl("source", "POST", `/groups/${srcGroup.id}/variables`, { key: `G${VAR}`, value: `gsecret-${RUN}` });
check("source 신규 데이터 생성", true);

// ── 3. 비교가 변경과 선행 조건을 잡는지 ──────────────────
console.log("\n== 3. 비교 (source → target)");
{
  const d = Object.fromEntries(await Promise.all(KINDS.map(async (k) => [k, await diff(k, "forward")])));
  check("사용자 누락 감지(SSH 키 포함)", d.users.items.find((i) => i.title.includes(carol))?.status === "missing");
  check("하위그룹 누락 감지", d.groups.items.some((i) => i.title === GROUP && i.status === "missing"));
  const proj = find(d.repos, "프로젝트 전체");
  check("프로젝트 누락 감지", proj?.status === "missing" && proj.syncable, JSON.stringify(proj));
  for (const [kind, text] of [["members", carol], ["labels", "feature"], ["milestones", "m1"], ["issues", "E2E issue"], ["mrs", "E2E MR A"], ["variables", VAR]]) {
    const item = find(d[kind], text);
    check(`${kind}: 대상에 그룹·프로젝트가 없으면 동기화 불가로 표시`, item?.status === "missing" && !item.syncable && !!item.note, JSON.stringify(item));
  }
  check("변수 값이 비교 응답에 노출되지 않음", !JSON.stringify(d.variables).includes(`secret-${RUN}`));
}

// ── 4. 선택 동기화 ───────────────────────────────────────
console.log("\n== 4. 선택 동기화");
{
  const before = (await diff("users", "forward")).items;
  const key = before.find((i) => i.title.includes(carol)).key;
  const { body } = await sync("users", "forward", [key]);
  check("선택한 1건만 동기화", body.total === 1 && body.ok === 1, JSON.stringify(body).slice(0, 300));
  const tgtCarol = (await gl("target", "GET", `/users?username=${carol}`))[0];
  const keys = tgtCarol ? await gl("target", "GET", `/users/${tgtCarol.id}/keys`) : [];
  check("사용자·SSH 키 생성", !!tgtCarol && keys.length === 1);
}

// ── 5. 전체 동기화 후 재비교 ─────────────────────────────
console.log("\n== 5. 전체 동기화 (source → target)");
await syncAll("forward", "정방향");
await expectInSync("forward", "정방향");
const tgtApp = await gl("target", "GET", `/projects/${projectPath("target", APP)}`);
{
  check("프로젝트 속성 복사", tgtApp.default_branch === "main" && tgtApp.description === "e2e 프로젝트" && tgtApp.visibility === srcApp.visibility);
  check("main 커밋 일치", (await branchSha("source", APP, "main")) === (await branchSha("target", APP, "main")));
  check("feat-a 커밋 일치", (await branchSha("source", APP, "feat-a")) === (await branchSha("target", APP, "feat-a")));
  const tag = await gl("target", "GET", `/projects/${tgtApp.id}/repository/tags/v0.1`);
  check("주석 태그 복사", tag.message === "주석 태그", tag.message);
  const issue = await gl("target", "GET", `/projects/${tgtApp.id}/issues/${srcIssue.iid}`);
  check("이슈 iid·작성자 유지", issue.author.username === "alice", issue.author.username);
  check("이슈 담당자·마일스톤·라벨·기한", issue.assignees[0]?.username === carol && issue.milestone?.title === "m1" && issue.labels.length === 2 && issue.due_date === "2027-02-01", JSON.stringify([issue.assignees, issue.milestone?.title, issue.labels]));
  const notes = (await gl("target", "GET", `/projects/${tgtApp.id}/issues/${srcIssue.iid}/notes?sort=asc`)).filter((n) => !n.system);
  check("댓글 순서·작성자 유지", notes.length === 2 && notes[0].body === "첫 댓글" && notes[0].author.username === "alice", JSON.stringify(notes.map((n) => [n.body, n.author.username])));
  check("관리자 댓글은 작성 시각 유지", notes[1]?.created_at.slice(0, 19) === srcNote2.created_at.slice(0, 19), `${notes[1]?.created_at} vs ${srcNote2.created_at}`);
  const tgtMrs = await gl("target", "GET", `/projects/${tgtApp.id}/merge_requests?source_branch=feat-a`);
  check("MR 생성(담당자·댓글)", tgtMrs.length === 1 && tgtMrs[0].assignees[0]?.username === "alice" && tgtMrs[0].user_notes_count === 1, JSON.stringify(tgtMrs.map((m) => [m.iid, m.user_notes_count])));
  const v = await gl("target", "GET", `/projects/${tgtApp.id}/variables/${VAR}`);
  check("변수 값·masked 반영", v.value === `secret-${RUN}` && v.masked === true);
  const members = await gl("target", "GET", `/projects/${tgtApp.id}/members`);
  check("프로젝트 멤버 반영", members.some((m) => m.username === carol && m.access_level === 40));
}

console.log("\n== 6. 멱등성");
for (const kind of KINDS) {
  const { body } = await sync(kind, "forward");
  check(`재실행 ${kind}: 할 일 0건`, body.total === 0, `total ${body.total}`);
}

// ── 7. 이관 이후 source 에 쌓인 변경(증분) ───────────────
console.log("\n== 7. 증분 변경 (source → target)");
{
  await commit("source", APP, "main", "inc.txt", "incremental");
  await gl("source", "POST", `/projects/${srcApp.id}/repository/branches`, { branch: "feat-b", ref: "main" });
  await commit("source", APP, "feat-b", "feat-b.txt", "feature b");
  await gl("source", "POST", `/projects/${srcApp.id}/repository/tags`, { tag_name: "v0.2", ref: "main" });
  await gl("source", "POST", `/projects/${srcApp.id}/merge_requests`, { source_branch: "feat-b", target_branch: "main", title: "E2E MR B" });
  await gl("source", "PUT", `/projects/${srcApp.id}/issues/${srcIssue.iid}`, { title: "E2E issue (edited)", state_event: "close", labels: "feature" });
  await gl("source", "POST", `/projects/${srcApp.id}/issues/${srcIssue.iid}/notes`, { body: "셋째 댓글" });
  await gl("source", "PUT", `/projects/${srcApp.id}/merge_requests/${srcMr.iid}`, { description: "MR 본문 수정", title: "E2E MR A v2" });
  await gl("source", "PUT", `/projects/${srcApp.id}/variables/${VAR}`, { value: `secret2-${RUN}` });
  await gl("source", "PUT", `/projects/${srcApp.id}/members/${srcCarol.id}`, { access_level: 50 });
  const label = (await gl("source", "GET", `/projects/${srcApp.id}/labels?search=feature`))[0];
  await gl("source", "PUT", `/projects/${srcApp.id}/labels/${label.id}`, { color: "#0000aa" });
  await gl("source", "PUT", `/projects/${srcApp.id}/milestones/${srcMs.id}`, { state_event: "close" });
  await gl("source", "PUT", `/groups/${srcGroup.id}`, { description: "설명 변경" });

  const d = Object.fromEntries(await Promise.all(KINDS.map(async (k) => [k, await diff(k, "forward")])));
  const main = find(d.repos, "브랜치 main");
  check("main: 빨리감기 가능", main?.status === "different" && main.note === "빨리감기 가능" && main.syncable, JSON.stringify(main));
  check("새 브랜치·태그 누락 감지", find(d.repos, "브랜치 feat-b")?.status === "missing" && find(d.repos, "태그 v0.2")?.status === "missing");
  const mrB = find(d.mrs, "E2E MR B");
  check("브랜치가 아직 없는 MR은 소스 싱크 선행 안내", mrB && !mrB.syncable && /소스 싱크/.test(mrB.note ?? ""), JSON.stringify(mrB));
  const issue = find(d.issues, "E2E issue");
  const fields = (issue?.changes ?? []).map((c) => c.field).sort().join();
  check("이슈 변경 필드 감지(title·state·labels·댓글)", fields === "labels,state,title,댓글", fields);
  check("MR 변경 감지", find(d.mrs, "E2E MR A")?.status === "different");
  const member = d.members.items.find((i) => i.scope === APP && i.title === carol);
  check("멤버 권한 변경 감지", member?.changes[0]?.from === "Owner" && member.changes[0].to === "Maintainer", JSON.stringify(member));
  check("라벨·마일스톤·그룹 변경 감지", find(d.labels, "feature")?.status === "different" && find(d.milestones, "m1")?.status === "different" && d.groups.items.some((i) => i.title === GROUP && i.status === "different"));
  const v = d.variables.items.find((i) => i.scope === APP && i.title.startsWith(VAR));
  check("변수 값 변경 감지(값 미노출)", v?.status === "different" && !JSON.stringify(v).includes("secret"), JSON.stringify(v));

  await syncAll("forward", "증분");
  await expectInSync("forward", "증분");
  const notes = (await gl("target", "GET", `/projects/${tgtApp.id}/issues/${srcIssue.iid}/notes?sort=asc`)).filter((n) => !n.system);
  check("댓글은 새 것만 추가(중복 없음)", notes.length === 3 && notes[2].body === "셋째 댓글", `${notes.length}개`);
}

// ── 8. MR 병합은 소스 싱크로 반영 ────────────────────────
console.log("\n== 8. source 에서 MR 병합 → 소스 싱크");
{
  await gl("source", "PUT", `/projects/${srcApp.id}/merge_requests/${srcMr.iid}/merge`);
  const before = find(await diff("mrs", "forward"), "E2E MR A");
  check("병합 상태 차이는 직접 동기화 불가로 안내", before?.status === "different" && !before.syncable, JSON.stringify(before));
  const { body } = await sync("repos", "forward");
  check("병합 커밋 push", body.failed === 0 && body.ok >= 1, JSON.stringify(body.results));
  let state;
  for (let i = 0; i < 30 && state !== "same"; i++) {
    await sleep(3000);
    state = find(await diff("mrs", "forward"), "E2E MR A")?.status;
  }
  check("push 후 target MR이 자동으로 merged", state === "same", `status ${state}`);
}

// ── 9. 역방향(롤백) ──────────────────────────────────────
console.log("\n== 9. 역방향 (target → source)");
{
  await expectInSync("reverse", "역방향 시작 전");

  const tgtGroup = await gl("target", "GET", `/groups/${enc(`${ROOT.target}/${GROUP}`)}`);
  const dave = `dave-${RUN}`;
  await gl("target", "POST", "/users", { username: dave, name: `Dave ${RUN}`, email: `${dave}@dx.example.com`, force_random_password: true, skip_confirmation: true });
  await commit("target", APP, "main", "tgt.txt", "from target");
  await gl("target", "POST", `/projects/${tgtApp.id}/repository/branches`, { branch: "tgt-branch", ref: "main" });
  const tgtIssue = await gl("target", "POST", `/projects/${tgtApp.id}/issues`, { title: "Target issue", description: "컷오버 후 생성" }, "alice");
  await gl("target", "POST", `/projects/${tgtApp.id}/issues/${tgtIssue.iid}/notes`, { body: "target 댓글" });
  await gl("target", "PUT", `/projects/${tgtApp.id}/issues/${srcIssue.iid}`, { state_event: "reopen", labels: "prio" });
  const tgtMrB = (await gl("target", "GET", `/projects/${tgtApp.id}/merge_requests?source_branch=feat-b`))[0];
  await gl("target", "POST", `/projects/${tgtApp.id}/merge_requests/${tgtMrB.iid}/notes`, { body: "target MR 댓글" });
  await gl("target", "PUT", `/projects/${tgtApp.id}/merge_requests/${tgtMrB.iid}`, { state_event: "close" });
  await gl("target", "POST", `/projects/${tgtApp.id}/variables`, { key: `RB_${VAR}`, value: "rollback" });
  await gl("target", "POST", `/groups/${tgtGroup.id}/labels`, { name: "tgt-label", color: "#123456" });
  await gl("target", "POST", `/groups/${tgtGroup.id}/milestones`, { title: "gm1" });

  const fwd = await diff("issues", "forward");
  check("정방향에서는 target 전용 이슈가 '대상에만'", find(fwd, "Target issue")?.status === "extra");
  const ahead = find(await diff("repos", "forward"), "브랜치 main");
  check("정방향에서는 main이 '대상이 앞섬'", ahead?.status === "extra" && ahead.note === "대상이 앞섬", JSON.stringify(ahead));
  const fwdSync = await sync("repos", "forward");
  check("정방향 동기화는 앞선 대상을 되돌리지 않음", fwdSync.body.total === 0, `total ${fwdSync.body.total}`);

  await syncAll("reverse", "역방향");
  await expectInSync("reverse", "역방향");
  await expectInSync("forward", "역방향 후 정방향");
  check("source main 이 target 과 일치", (await branchSha("source", APP, "main")) === (await branchSha("target", APP, "main")));
  const back = await gl("source", "GET", `/projects/${srcApp.id}/issues/${tgtIssue.iid}`);
  check("source 에 이슈 생성(작성자 alice, 댓글 1)", back.author.username === "alice" && back.user_notes_count === 1, `${back.author.username} ${back.user_notes_count}`);
  const reopened = await gl("source", "GET", `/projects/${srcApp.id}/issues/${srcIssue.iid}`);
  check("source 이슈 상태·라벨 되돌림", reopened.state === "opened" && reopened.labels.join() === "prio", `${reopened.state} ${reopened.labels}`);
  const srcMrB = (await gl("source", "GET", `/projects/${srcApp.id}/merge_requests?source_branch=feat-b`))[0];
  check("source MR 닫힘·댓글 반영", srcMrB.state === "closed" && srcMrB.user_notes_count === 1, `${srcMrB.state} ${srcMrB.user_notes_count}`);
  check("source 에 사용자 생성", (await gl("source", "GET", `/users?username=${dave}`)).length === 1);
}

// ── 9b. 역방향 전수: target 에서 새로 만든 것이 종류별로 source 에 생기는지 ──
console.log("\n== 9b. 역방향 전수 (target 신규 → source)");
{
  const RB = `rb-${RUN}`;
  const RBAPP = `${GROUP}/${RB}/svc-${RUN}`;
  const erin = `erin-${RUN}`;
  const tgtGroup = await gl("target", "GET", `/groups/${enc(`${ROOT.target}/${GROUP}`)}`);
  const tgtErin = await gl("target", "POST", "/users", { username: erin, name: `Erin ${RUN}`, email: `${erin}@dx.example.com`, force_random_password: true, skip_confirmation: true });
  await gl("target", "POST", `/users/${tgtErin.id}/keys`, { title: "rb-key", key: sshPublicKey() });
  const tgtSub = await gl("target", "POST", "/groups", { name: `RB ${RUN}`, path: RB, parent_id: tgtGroup.id, description: "target 에서 만든 하위그룹" });
  const tgtSvc = await gl("target", "POST", "/projects", { name: `svc-${RUN}`, path: `svc-${RUN}`, namespace_id: tgtSub.id, initialize_with_readme: true, description: "target 에서 만든 프로젝트" });
  await gl("target", "POST", `/groups/${tgtSub.id}/members`, { user_id: tgtErin.id, access_level: 30 });
  await gl("target", "POST", `/projects/${tgtSvc.id}/members`, { user_id: tgtErin.id, access_level: 40 });
  await commit("target", RBAPP, "main", "svc.txt", "service");
  await gl("target", "POST", `/projects/${tgtSvc.id}/repository/tags`, { tag_name: "v9.0", ref: "main", message: "target 태그" });
  await gl("target", "POST", `/projects/${tgtSvc.id}/repository/branches`, { branch: "rb-feat", ref: "main" });
  await commit("target", RBAPP, "rb-feat", "rb-feat.txt", "rollback feature");
  await gl("target", "POST", `/projects/${tgtSvc.id}/labels`, { name: "rb-proj-label", color: "#0055aa", description: "target 라벨" });
  await gl("target", "POST", `/groups/${tgtSub.id}/labels`, { name: "rb-group-label", color: "#aa5500" });
  const tgtMs = await gl("target", "POST", `/projects/${tgtSvc.id}/milestones`, { title: "rb-m1", due_date: "2027-03-31", description: "target 마일스톤" });
  const tgtIssue = await gl(
    "target",
    "POST",
    `/projects/${tgtSvc.id}/issues`,
    { title: "RB issue", description: "target 본문", labels: "rb-proj-label,rb-group-label", assignee_ids: [tgtErin.id], milestone_id: tgtMs.id, due_date: "2027-04-01" },
    "alice",
  );
  await gl("target", "POST", `/projects/${tgtSvc.id}/issues/${tgtIssue.iid}/notes`, { body: "RB 댓글 1" }, "alice");
  await gl("target", "POST", `/projects/${tgtSvc.id}/issues/${tgtIssue.iid}/notes`, { body: "RB 댓글 2" });
  const tgtMr = await gl("target", "POST", `/projects/${tgtSvc.id}/merge_requests`, { source_branch: "rb-feat", target_branch: "main", title: "RB MR", description: "target MR 본문", labels: "rb-proj-label" });
  await gl("target", "POST", `/projects/${tgtSvc.id}/merge_requests/${tgtMr.iid}/notes`, { body: "RB MR 댓글" });
  await gl("target", "POST", `/projects/${tgtSvc.id}/variables`, { key: `RBP_${VAR}`, value: `rbsecret-${RUN}`, masked: true });
  await gl("target", "POST", `/groups/${tgtSub.id}/variables`, { key: `RBG_${VAR}`, value: `rbgsecret-${RUN}` });

  const before = Object.fromEntries(await Promise.all(KINDS.map(async (k) => [k, await diff(k, "reverse")])));
  check("역방향 비교: 사용자 누락 감지", before.users.items.find((i) => i.title.includes(erin))?.status === "missing");
  check("역방향 비교: 하위그룹 누락 감지", before.groups.items.some((i) => i.title === `${GROUP}/${RB}` && i.status === "missing"), JSON.stringify(before.groups.items.filter((i) => i.title.includes(RB))));
  check("역방향 비교: 프로젝트 누락 감지", (before.repos.items ?? []).some((i) => i.scope.includes(RB) && i.status === "missing"));
  check("역방향 비교 응답에 변수 값 없음", !JSON.stringify(before.variables).includes(`rbsecret-${RUN}`));
  const fwdBefore = await diff("groups", "forward");
  check("정방향에서는 target 전용 하위그룹이 '대상에만'", fwdBefore.items.some((i) => i.title === `${GROUP}/${RB}` && i.status === "extra"));

  await syncAll("reverse", "역방향 전수");
  await expectInSync("reverse", "역방향 전수");
  await expectInSync("forward", "역방향 전수 후 정방향");

  // source 를 GitLab API 로 직접 조회해 실제로 만들어졌는지 본다
  const sPath = enc(`${ROOT.source}/${RBAPP}`);
  const srcErin = (await gl("source", "GET", `/users?username=${erin}`))[0];
  check("source 사용자 생성", srcErin?.name === `Erin ${RUN}`, JSON.stringify(srcErin?.name));
  const erinKeys = srcErin ? await gl("source", "GET", `/users/${srcErin.id}/keys`) : [];
  check("source 사용자 SSH 키", erinKeys.some((k) => k.title === "rb-key"), JSON.stringify(erinKeys.map((k) => k.title)));
  const srcSub = await gl("source", "GET", `/groups/${enc(`${ROOT.source}/${GROUP}/${RB}`)}`);
  check("source 하위그룹 생성(이름·설명)", srcSub.name === `RB ${RUN}` && srcSub.description === "target 에서 만든 하위그룹", `${srcSub.name} / ${srcSub.description}`);
  const srcSvc = await gl("source", "GET", `/projects/${sPath}`);
  check("source 프로젝트 생성(설명)", srcSvc.description === "target 에서 만든 프로젝트", srcSvc.description);
  for (const b of ["main", "rb-feat"]) {
    check(`source 브랜치 ${b} 커밋 일치`, (await branchSha("source", RBAPP, b)) === (await branchSha("target", RBAPP, b)));
  }
  const [sTag, tTag] = await Promise.all(["source", "target"].map((side) => gl(side, "GET", `/projects/${projectPath(side, RBAPP)}/repository/tags/v9.0`)));
  check("source 태그 v9.0 (커밋·메시지)", sTag.commit?.id === tTag.commit.id && sTag.message === "target 태그", `${sTag.commit?.id} ${sTag.message}`);
  const gMembers = await gl("source", "GET", `/groups/${srcSub.id}/members`);
  check("source 그룹 멤버(권한 30)", gMembers.some((m) => m.username === erin && m.access_level === 30), JSON.stringify(gMembers.map((m) => [m.username, m.access_level])));
  const pMembers = await gl("source", "GET", `/projects/${srcSvc.id}/members`);
  check("source 프로젝트 멤버(권한 40)", pMembers.some((m) => m.username === erin && m.access_level === 40), JSON.stringify(pMembers.map((m) => [m.username, m.access_level])));
  const pLabels = await gl("source", "GET", `/projects/${srcSvc.id}/labels`);
  const pl = pLabels.find((l) => l.name === "rb-proj-label");
  check("source 프로젝트 라벨(색·설명)", pl?.color === "#0055aa" && pl.description === "target 라벨" && pl.is_project_label, JSON.stringify(pl));
  const gLabels = await gl("source", "GET", `/groups/${srcSub.id}/labels`);
  check("source 그룹 라벨(색)", gLabels.find((l) => l.name === "rb-group-label")?.color === "#aa5500");
  const ms = (await gl("source", "GET", `/projects/${srcSvc.id}/milestones`)).find((m) => m.title === "rb-m1");
  check("source 마일스톤(기한·설명)", ms?.due_date === "2027-03-31" && ms.description === "target 마일스톤", JSON.stringify(ms));
  const sIssue = (await gl("source", "GET", `/projects/${srcSvc.id}/issues?search=${enc("RB issue")}`))[0];
  check(
    "source 이슈(작성자·본문·라벨·담당자·마일스톤·기한)",
    sIssue?.author.username === "alice" && sIssue.description === "target 본문" && sIssue.labels.length === 2 && sIssue.assignees[0]?.username === erin && sIssue.milestone?.title === "rb-m1" && sIssue.due_date === "2027-04-01",
    JSON.stringify(sIssue && [sIssue.author.username, sIssue.description, sIssue.labels, sIssue.assignees.map((a) => a.username), sIssue.milestone?.title, sIssue.due_date]),
  );
  const sNotes = sIssue ? (await gl("source", "GET", `/projects/${srcSvc.id}/issues/${sIssue.iid}/notes?sort=asc`)).filter((n) => !n.system) : [];
  check("source 이슈 댓글 2건(순서·작성자)", sNotes.length === 2 && sNotes[0].body === "RB 댓글 1" && sNotes[0].author.username === "alice" && sNotes[1].body === "RB 댓글 2", JSON.stringify(sNotes.map((n) => [n.body, n.author.username])));
  const sMr = (await gl("source", "GET", `/projects/${srcSvc.id}/merge_requests?source_branch=rb-feat`))[0];
  check("source MR(제목·본문·라벨·상태)", sMr?.title === "RB MR" && sMr.description === "target MR 본문" && sMr.labels.join() === "rb-proj-label" && sMr.state === "opened", JSON.stringify(sMr && [sMr.title, sMr.description, sMr.labels, sMr.state]));
  const sMrNotes = sMr ? (await gl("source", "GET", `/projects/${srcSvc.id}/merge_requests/${sMr.iid}/notes`)).filter((n) => !n.system) : [];
  check("source MR 댓글 1건", sMrNotes.length === 1 && sMrNotes[0].body === "RB MR 댓글", JSON.stringify(sMrNotes.map((n) => n.body)));
  const pVar = await gl("source", "GET", `/projects/${srcSvc.id}/variables/RBP_${VAR}`);
  check("source 프로젝트 변수(값·masked)", pVar.value === `rbsecret-${RUN}` && pVar.masked === true, `masked ${pVar.masked}`);
  const gVar = await gl("source", "GET", `/groups/${srcSub.id}/variables/RBG_${VAR}`);
  check("source 그룹 변수(값)", gVar.value === `rbgsecret-${RUN}`);

  // 같은 내용을 다시 돌려도 중복으로 만들지 않아야 한다
  for (const kind of KINDS) {
    const again = await sync(kind, "reverse");
    check(`역방향 재실행 ${kind}: 할 일 0건`, again.status === 200 && again.body.total === 0, `total ${again.body.total}`);
  }
  const dupIssues = await gl("source", "GET", `/projects/${srcSvc.id}/issues`);
  check("source 이슈 중복 없음", dupIssues.length === 1, `${dupIssues.length}건`);

  // 역방향으로 만든 것을 source 에서 고치면 정방향으로 다시 target 에 간다 (왕복)
  await gl("source", "PUT", `/projects/${srcSvc.id}/issues/${sIssue.iid}`, { title: "RB issue (source 수정)" });
  await commit("source", RBAPP, "main", "round.txt", "round trip");
  await syncAll("forward", "왕복 정방향");
  const tIssue = await gl("target", "GET", `/projects/${tgtSvc.id}/issues/${tgtIssue.iid}`);
  check("왕복: target 이슈 제목 반영", tIssue.title === "RB issue (source 수정)", tIssue.title);
  check("왕복: target main 커밋 일치", (await branchSha("source", RBAPP, "main")) === (await branchSha("target", RBAPP, "main")));
  await expectInSync("forward", "왕복 후 정방향");
  await expectInSync("reverse", "왕복 후 역방향");
}

// ── 10. 분기된 브랜치와 강제 push ────────────────────────
console.log("\n== 10. 분기 · 강제 push");
{
  await gl("source", "POST", `/projects/${srcApp.id}/repository/branches`, { branch: "div", ref: "main" });
  await sync("repos", "forward");
  await commit("source", APP, "div", "div-src.txt", "source side");
  await commit("target", APP, "div", "div-tgt.txt", "target side");
  let item = find(await diff("repos", "forward"), "브랜치 div");
  check("분기 감지, 강제 push 꺼짐 → 동기화 불가", item?.status === "different" && !item.syncable && /분기/.test(item.note), JSON.stringify(item));
  await setOptions({ syncEnabled: true, allowForcePush: true });
  item = find(await diff("repos", "forward"), "브랜치 div");
  check("강제 push 켜짐 → 동기화 가능", item?.syncable === true, JSON.stringify(item));
  const { body } = await sync("repos", "forward", [item.key]);
  check("강제 push 성공", body.ok === 1 && body.failed === 0, JSON.stringify(body.results));
  check("분기 브랜치 커밋 일치", (await branchSha("source", APP, "div")) === (await branchSha("target", APP, "div")));
}

// ── 10b. 자동 동기화 ─────────────────────────────────────
console.log("\n== 10b. 자동 동기화 (주기 1분)");
{
  const name = `auto-${RUN}`;
  await gl("source", "POST", `/groups/${srcGroup.id}/labels`, { name, color: "#123456" });
  await setOptions({ syncEnabled: true, direction: "forward", intervalMinutes: 1 });
  let synced = false;
  for (let i = 0; i < 72 && !synced; i++) {
    await sleep(5000);
    synced = find(await diff("labels", "forward"), name)?.status === "same";
  }
  check("버튼 없이 주기 실행으로 라벨 반영", synced);
  const history = (await dash("GET", "/api/history")).body;
  check("이력에 자동 실행 표시", history.some((h) => h.trigger === "auto" && h.kind === "labels"));
  await setOptions({ syncEnabled: false, intervalMinutes: 0 });
}

// ── 11. 이력 · 설정 원복 ─────────────────────────────────
console.log("\n== 11. 이력 · 정리");
{
  const history = (await dash("GET", "/api/history")).body;
  check("이력에 양방향 기록", history.some((h) => h.direction === "forward") && history.some((h) => h.direction === "reverse"));
  check("이력에 변수 값 없음", !JSON.stringify(history).includes(`secret-${RUN}`));
  const restored = await setOptions({});
  check("옵션 원복", restored.status === 200 && restored.body.options.syncEnabled === cfg.options.syncEnabled);
}

console.log(`\n결과: 통과 ${passed}건, 실패 ${failures.length}건`);
for (const f of failures) console.log(`  - ${f}`);
process.exit(failures.length ? 1 : 0);
