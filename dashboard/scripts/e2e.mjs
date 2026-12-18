// 통합 테스트: 실행 중인 대시보드(API)와 실제 source/target GitLab으로 양방향 동기화를 검증한다.
// 사용법: npm run dev (다른 터미널) → npm run e2e
// 주의: 설정의 첫 번째 그룹 매핑에 테스트 데이터를 만든다. 운영 인스턴스에서 실행하지 않는다.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const DASH = process.env.DX_DASHBOARD_URL ?? "http://127.0.0.1:3100";
const cfg = JSON.parse(fs.readFileSync(new URL("../data/config.json", import.meta.url), "utf8"));
const ROOT = cfg.groupMappings[0];
const RUN = Date.now().toString(36);
const START = new Date().toISOString();
const KINDS = ["users", "groups", "repos", "members", "labels", "milestones", "issues", "mrs", "variables", "deploy_keys"];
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

const diff = async (kind, direction, mapping = 0) => (await dash("GET", `/api/diff?kind=${kind}&mapping=${mapping}&direction=${direction}`)).body;
const sync = (kind, direction, keys, mapping = 0) => dash("POST", "/api/sync", { kind, mapping, direction, keys });

/** fetch 로는 못 바꾸는 Host·Origin 헤더까지 직접 넣어 보낸다. 상태 코드만 돌려준다. */
function rawStatus(method, p, headers, body) {
  const u = new URL(DASH);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: u.hostname, port: u.port, path: p, method, headers }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end(body);
  });
}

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

const setOptions = (options) => dash("PATCH", "/api/settings", options);
const connections = { source: { url: cfg.source.url, token: "" }, target: { url: cfg.target.url, token: "" } };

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
  await setOptions({ syncEnabled: false, allowForcePush: false });
  const kept = await dash("PUT", "/api/settings", { ...connections, groupMappings: cfg.groupMappings });
  check("토큰을 비워 저장해도 기존 토큰 유지, 옵션도 유지", kept.status === 200 && kept.body.source.tokenSet && kept.body.options.syncEnabled === false);
  const moved = await dash("PUT", "/api/settings", { ...connections, source: { url: "http://127.0.0.1:9", token: "" }, groupMappings: cfg.groupMappings });
  check("URL만 바꾸고 토큰을 비우면 400 (저장된 토큰을 다른 서버로 보내지 않음)", moved.status === 400, `status ${moved.status}`);
  check("거부 후 URL 그대로", (await dash("GET", "/api/settings")).body.source.url === cfg.source.url);
  check("문자열 \"false\" 는 400", (await setOptions({ syncEnabled: "false" })).status === 400);
  check("알 수 없는 옵션 키는 400", (await setOptions({ nope: 1 })).status === 400);
  check("허용하지 않은 Host 는 403", (await rawStatus("GET", "/api/settings", { Host: "evil.example:3100" })) === 403);
  check("다른 출처(Origin)의 요청은 403", (await rawStatus("POST", "/api/sync", { Origin: "http://evil.example", "Content-Type": "application/json" }, "{}")) === 403);
  check("다른 사이트(Sec-Fetch-Site)의 요청은 403", (await rawStatus("GET", "/api/settings", { "Sec-Fetch-Site": "cross-site" })) === 403);
  check("text/plain 본문은 403", (await rawStatus("POST", "/api/sync", { "Content-Type": "text/plain" }, "{}")) === 403);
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
  // AD(LDAP) 연동 사용자: provider 는 LDAP 서버 ID, extern_uid 는 DN
  provider: "ldapmain",
  extern_uid: `CN=${carol},OU=Dev,DC=corp,DC=example,DC=com`,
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
const srcDk = await gl("source", "POST", `/projects/${srcApp.id}/deploy_keys`, { title: "deploy-e2e", key: sshPublicKey(), can_push: false });
check("source 신규 데이터 생성", true);

// ── 3. 비교가 변경과 선행 조건을 잡는지 ──────────────────
console.log("\n== 3. 비교 (source → target)");
{
  const d = Object.fromEntries(await Promise.all(KINDS.map(async (k) => [k, await diff(k, "forward")])));
  check("사용자 누락 감지(SSH 키 포함)", d.users.items.find((i) => i.title.includes(carol))?.status === "missing");
  check("하위그룹 누락 감지", d.groups.items.some((i) => i.title === GROUP && i.status === "missing"));
  const proj = find(d.repos, "프로젝트 전체");
  check("프로젝트 누락 감지", proj?.status === "missing" && proj.syncable, JSON.stringify(proj));
  for (const [kind, text] of [["members", carol], ["labels", "feature"], ["milestones", "m1"], ["issues", "E2E issue"], ["mrs", "E2E MR A"], ["variables", VAR], ["deploy_keys", "deploy-e2e"]]) {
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
  const dn = `cn=${carol},ou=dev,dc=corp,dc=example,dc=com`;
  const ldapOf = async (side) => {
    const u = (await gl(side, "GET", `/users?username=${carol}`))[0];
    return { external: u.external, dn: u.identities.find((i) => i.provider === "ldapmain")?.extern_uid, count: u.identities.length };
  };
  check("LDAP 연동(provider·DN) 함께 생성", (await ldapOf("target")).dn === dn, JSON.stringify(await ldapOf("target")));

  // DN 변경(AD에서 OU 이동)·외부 사용자 표시·두 번째 연동 추가가 반영되는지
  const moved = `cn=${carol},ou=ops,dc=corp,dc=example,dc=com`;
  await gl("source", "PUT", `/users/${srcCarol.id}`, { provider: "ldapmain", extern_uid: moved, external: true });
  await gl("source", "PUT", `/users/${srcCarol.id}`, { provider: "ldapsecondary", extern_uid: `cn=${carol},dc=second` });
  // 대상에만 있는 연동은 지우지 않는다
  await gl("target", "PUT", `/users/${tgtCarol.id}`, { provider: "github", extern_uid: `gh-${RUN}` });
  const item = (await diff("users", "forward")).items.find((i) => i.key === key);
  const fields = item.changes.map((c) => c.field);
  check(
    "LDAP DN·외부 사용자·추가 연동 차이 감지",
    item.status === "different" && ["인증 연동(ldapmain)", "인증 연동(ldapsecondary)", "외부 사용자"].every((f) => fields.includes(f)),
    JSON.stringify(item.changes),
  );
  const again = await sync("users", "forward", [key]);
  const after = await ldapOf("target");
  check("LDAP DN 교체·연동 추가·외부 사용자 반영", again.body.ok === 1 && after.dn === moved && after.external === true && after.count === 3, JSON.stringify(after));
  check("연동 반영 후 사용자 차이 없음", (await diff("users", "forward")).items.find((i) => i.key === key).status === "same");
  // 대상에만 둔 연동은 역방향에서는 차이로 잡히므로 지운다
  await gl("target", "DELETE", `/users/${tgtCarol.id}/identities/github`);
  // 외부 사용자는 뒤 단계(멤버·이슈)에 영향을 주지 않게 되돌린다
  await gl("source", "PUT", `/users/${srcCarol.id}`, { external: false });
  await sync("users", "forward", [key]);
  check("외부 사용자 해제 반영", (await ldapOf("target")).external === false);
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
  const dks = await gl("target", "GET", `/projects/${tgtApp.id}/deploy_keys`);
  check("배포 키 생성(제목·push 허용)", dks.some((k) => k.title === "deploy-e2e" && k.can_push === false && k.fingerprint_sha256 === srcDk.fingerprint_sha256), JSON.stringify(dks.map((k) => [k.title, k.can_push])));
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
  await gl("source", "PUT", `/projects/${srcApp.id}/deploy_keys/${srcDk.id}`, { can_push: true });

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
  const dkItem = find(d.deploy_keys, "deploy-e2e");
  check("배포 키 push 허용 변경 감지", dkItem?.status === "different" && dkItem.changes.some((c) => c.field === "can_push"), JSON.stringify(dkItem));

  await syncAll("forward", "증분");
  await expectInSync("forward", "증분");
  const notes = (await gl("target", "GET", `/projects/${tgtApp.id}/issues/${srcIssue.iid}/notes?sort=asc`)).filter((n) => !n.system);
  check("댓글은 새 것만 추가(중복 없음)", notes.length === 3 && notes[2].body === "셋째 댓글", `${notes.length}개`);
  // 대시보드의 재비교가 아니라 target 을 직접 읽어 값이 바뀌었는지 본다
  const tIssue = await gl("target", "GET", `/projects/${tgtApp.id}/issues/${srcIssue.iid}`);
  check("증분 실측: 이슈 제목·상태·라벨", tIssue.title === "E2E issue (edited)" && tIssue.state === "closed" && tIssue.labels.join() === "feature", JSON.stringify([tIssue.title, tIssue.state, tIssue.labels]));
  const tMr = (await gl("target", "GET", `/projects/${tgtApp.id}/merge_requests?source_branch=feat-a`))[0];
  check("증분 실측: MR 제목·본문", tMr.title === "E2E MR A v2" && tMr.description === "MR 본문 수정", JSON.stringify([tMr.title, tMr.description]));
  check("증분 실측: 변수 값", (await gl("target", "GET", `/projects/${tgtApp.id}/variables/${VAR}`)).value === `secret2-${RUN}`);
  const tMember = (await gl("target", "GET", `/projects/${tgtApp.id}/members`)).find((m) => m.username === carol);
  check("증분 실측: 멤버 권한 50", tMember?.access_level === 50, String(tMember?.access_level));
  const tLabel = (await gl("target", "GET", `/projects/${tgtApp.id}/labels`)).find((l) => l.name === "feature");
  check("증분 실측: 라벨 색", tLabel?.color === "#0000aa", tLabel?.color);
  const tMs = (await gl("target", "GET", `/projects/${tgtApp.id}/milestones?title=m1`))[0];
  check("증분 실측: 마일스톤 닫힘", tMs?.state === "closed", tMs?.state);
  const tGroup = await gl("target", "GET", `/groups/${enc(`${ROOT.target}/${GROUP}`)}`);
  check("증분 실측: 그룹 설명", tGroup.description === "설명 변경", tGroup.description);
  const tDk = (await gl("target", "GET", `/projects/${tgtApp.id}/deploy_keys`)).find((k) => k.title === "deploy-e2e");
  check("증분 실측: 배포 키 push 허용", tDk?.can_push === true, JSON.stringify(tDk?.can_push));
  for (const b of ["main", "feat-b"]) check(`증분 실측: 브랜치 ${b}`, (await branchSha("source", APP, b)) === (await branchSha("target", APP, b)));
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
  const tgtErin = await gl("target", "POST", "/users", { username: erin, name: `Erin ${RUN}`, email: `${erin}@dx.example.com`, force_random_password: true, skip_confirmation: true, provider: "ldapmain", extern_uid: `cn=${erin},ou=dev,dc=corp,dc=example,dc=com` });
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
  await gl("target", "POST", `/projects/${tgtSvc.id}/deploy_keys`, { title: "rb-deploy", key: sshPublicKey(), can_push: true });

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
  check("source 사용자 LDAP 연동(역방향)", srcErin?.identities?.some((i) => i.provider === "ldapmain" && i.extern_uid === `cn=${erin},ou=dev,dc=corp,dc=example,dc=com`), JSON.stringify(srcErin?.identities));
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
  const sDks = await gl("source", "GET", `/projects/${srcSvc.id}/deploy_keys`);
  check("source 배포 키(제목·push 허용)", sDks.some((k) => k.title === "rb-deploy" && k.can_push === true), JSON.stringify(sDks.map((k) => [k.title, k.can_push])));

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

// ── 9c. 충돌: 덮어쓰면 한쪽 수정이 사라지는 경우 ─────────
console.log("\n== 9c. 충돌 감지");
{
  await expectInSync("forward", "충돌 시험 전");
  const iid = srcIssue.iid;
  const key = (n) => `${APP}::#${n}`;
  const tIssue = (n) => gl("target", "GET", `/projects/${tgtApp.id}/issues/${n}`);
  const sIssue = (n) => gl("source", "GET", `/projects/${srcApp.id}/issues/${n}`);
  const itemOf = async (kind, direction, k) => (await diff(kind, direction)).items.find((i) => i.key === k);

  // (1) 같은 이슈를 양쪽에서 다르게 수정
  await gl("source", "PUT", `/projects/${srcApp.id}/issues/${iid}`, { title: "S 수정" });
  await gl("target", "PUT", `/projects/${tgtApp.id}/issues/${iid}`, { title: "T 수정" });
  let item = await itemOf("issues", "forward", key(iid));
  check("양쪽 수정: 충돌로 표시", /양쪽에서 수정됨/.test(item?.conflict ?? ""), JSON.stringify(item));
  const all = await sync("issues", "forward");
  check("양쪽 수정: 전체 동기화는 충돌 항목을 건너뜀", all.status === 200 && !all.body.results.some((r) => r.key === key(iid)), JSON.stringify(all.body.results));
  check("양쪽 수정: target 값 보존", (await tIssue(iid)).title === "T 수정");
  check("양쪽 수정: 역방향에서도 충돌", /양쪽에서 수정됨/.test((await itemOf("issues", "reverse", key(iid)))?.conflict ?? ""));
  const forced = await sync("issues", "forward", [key(iid)]);
  check("양쪽 수정: 직접 고르면 덮어씀", forced.body.ok === 1 && (await tIssue(iid)).title === "S 수정", JSON.stringify(forced.body.results));

  // (2) target 에서만 수정: 정방향은 되돌리지 않고, 역방향으로는 정상 반영
  await gl("target", "PUT", `/projects/${tgtApp.id}/issues/${iid}`, { description: "T 에서만 수정" });
  item = await itemOf("issues", "forward", key(iid));
  check("대상만 수정: 정방향에서 충돌", /대상에서 수정됨/.test(item?.conflict ?? ""), JSON.stringify(item));
  await sync("issues", "forward");
  check("대상만 수정: 정방향 전체 동기화가 되돌리지 않음", (await tIssue(iid)).description === "T 에서만 수정");
  check("대상만 수정: 역방향에서는 충돌 아님", !(await itemOf("issues", "reverse", key(iid)))?.conflict);
  const back = await sync("issues", "reverse");
  check("대상만 수정: 역방향으로 source 에 반영", back.body.failed === 0 && (await sIssue(iid)).description === "T 에서만 수정", JSON.stringify(back.body.results));

  // (3) 수정 시각이 없는 종류(라벨)도 기준선으로 판정
  const tLabel = (await gl("target", "GET", `/projects/${tgtApp.id}/labels`)).find((l) => l.name === "feature");
  await gl("target", "PUT", `/projects/${tgtApp.id}/labels/${tLabel.id}`, { color: "#ff00ff" });
  check("라벨 대상만 수정: 충돌", /대상에서 수정됨/.test(find(await diff("labels", "forward"), "feature")?.conflict ?? ""));
  await sync("labels", "forward");
  check("라벨: 정방향이 되돌리지 않음", (await gl("target", "GET", `/projects/${tgtApp.id}/labels/${tLabel.id}`)).color === "#ff00ff");
  await sync("labels", "reverse");
  const sLabel = (await gl("source", "GET", `/projects/${srcApp.id}/labels`)).find((l) => l.name === "feature");
  check("라벨: 역방향으로 source 에 반영", sLabel?.color === "#ff00ff", sLabel?.color);

  // (4) 변수 값을 양쪽에서 다르게 수정 (값은 어디에도 노출되지 않아야 한다)
  await gl("source", "PUT", `/projects/${srcApp.id}/variables/${VAR}`, { value: `s3-${RUN}` });
  await gl("target", "PUT", `/projects/${tgtApp.id}/variables/${VAR}`, { value: `t3-${RUN}` });
  const dv = await diff("variables", "forward");
  const v = dv.items.find((i) => i.scope === APP && i.title.startsWith(VAR));
  check("변수 양쪽 수정: 충돌, 값 미노출", /양쪽에서 수정됨/.test(v?.conflict ?? "") && !/[st]3-/.test(JSON.stringify(dv)), JSON.stringify(v));
  await sync("variables", "forward");
  check("변수: 전체 동기화가 덮어쓰지 않음", (await gl("target", "GET", `/projects/${tgtApp.id}/variables/${VAR}`)).value === `t3-${RUN}`);
  await sync("variables", "forward", [v.key]);
  check("변수: 직접 고르면 덮어씀", (await gl("target", "GET", `/projects/${tgtApp.id}/variables/${VAR}`)).value === `s3-${RUN}`);

  // (5) 양쪽에서 따로 만든 이슈가 같은 번호를 받은 경우
  const sNew = await gl("source", "POST", `/projects/${srcApp.id}/issues`, { title: `따로 만든 S ${RUN}` });
  await sleep(3000);
  const tNew = await gl("target", "POST", `/projects/${tgtApp.id}/issues`, { title: `따로 만든 T ${RUN}` });
  check("따로 만든 이슈가 같은 번호", sNew.iid === tNew.iid, `${sNew.iid} vs ${tNew.iid}`);
  check("같은 번호 다른 이슈: 정방향 충돌", !!(await itemOf("issues", "forward", key(sNew.iid)))?.conflict);
  check("같은 번호 다른 이슈: 역방향 충돌", !!(await itemOf("issues", "reverse", key(sNew.iid)))?.conflict);
  await sync("issues", "forward");
  await sync("issues", "reverse");
  check("같은 번호 다른 이슈: 양방향 전체 동기화가 서로 덮어쓰지 않음", (await tIssue(sNew.iid)).title === tNew.title && (await sIssue(sNew.iid)).title === sNew.title);
  await sync("issues", "forward", [key(sNew.iid)]);
  check("같은 번호 다른 이슈: 직접 고르면 정리됨", (await tIssue(sNew.iid)).title === sNew.title);

  await expectInSync("forward", "충돌 해소 후");
  await expectInSync("reverse", "충돌 해소 후 역방향");
}

// ── 9d. 실패 경로 ────────────────────────────────────────
console.log("\n== 9d. 실패 경로");
{
  await gl("source", "POST", `/projects/${srcApp.id}/repository/branches`, { branch: "locked", ref: "main" });
  await sync("repos", "forward");
  await gl("target", "POST", `/projects/${tgtApp.id}/protected_branches`, { name: "locked", push_access_level: 0, merge_access_level: 0 });
  await commit("source", APP, "locked", "locked.txt", "blocked");
  const before = await branchSha("target", APP, "locked");
  const res = await sync("repos", "forward");
  const r = (res.body.results ?? []).find((x) => /locked/.test(x.title));
  check("보호 브랜치 push 거부가 실패로 집계", res.status === 200 && res.body.failed >= 1 && r && !r.ok && !!r.message, JSON.stringify(res.body.results ?? res.body));
  check("실패한 브랜치는 target 에서 그대로", (await branchSha("target", APP, "locked")) === before);
  const last = (await dash("GET", "/api/history")).body[0];
  check("실패가 이력에 기록", last.kind === "repos" && last.failed >= 1 && last.results.some((x) => !x.ok && /locked/.test(x.title)), JSON.stringify([last.kind, last.failed]));
  await gl("target", "DELETE", `/projects/${tgtApp.id}/protected_branches/locked`);
  const retry = await sync("repos", "forward");
  check("보호 해제 후 재시도 성공", retry.body.failed === 0 && (await branchSha("source", APP, "locked")) === (await branchSha("target", APP, "locked")), JSON.stringify(retry.body.results));

  // 잘못된 토큰: 비교는 502, 연결 테스트는 실패로 표시. 끝나면 반드시 원래 토큰으로 되돌린다.
  try {
    const broken = await dash("PUT", "/api/settings", { ...connections, target: { url: cfg.target.url, token: "glpat-invalid-token" }, groupMappings: cfg.groupMappings });
    check("토큰 교체 저장", broken.status === 200);
    const d = await dash("GET", "/api/diff?kind=labels&mapping=0&direction=forward");
    check("잘못된 토큰: 비교가 502 와 사유를 돌려줌", d.status === 502 && /401/.test(d.body.error ?? ""), `${d.status} ${d.body.error}`);
    const s = await sync("labels", "forward");
    check("잘못된 토큰: 동기화도 502", s.status === 502, `status ${s.status}`);
    const tests = (await dash("POST", "/api/settings/test")).body;
    check("잘못된 토큰: 연결 테스트 실패 표시", tests[1].ok === false && tests[0].ok === true, JSON.stringify(tests.map((t) => t.ok)));
  } finally {
    const fixed = await dash("PUT", "/api/settings", { ...connections, target: { url: cfg.target.url, token: cfg.target.token }, groupMappings: cfg.groupMappings });
    check("토큰 원복", fixed.status === 200 && (await dash("GET", "/api/diff?kind=labels&mapping=0&direction=forward")).status === 200);
  }
}

// ── 9e. 100건이 넘는 목록 ────────────────────────────────
console.log("\n== 9e. 100건 초과 (페이지 넘김)");
{
  const names = Array.from({ length: 105 }, (_, i) => `bulk-${RUN}-${String(i).padStart(3, "0")}`);
  for (let i = 0; i < names.length; i += 15) {
    await Promise.all(names.slice(i, i + 15).map((name) => gl("source", "POST", `/projects/${srcApp.id}/labels`, { name, color: "#888888" })));
  }
  const res = await sync("labels", "forward");
  check("라벨 105개 동기화", res.body.failed === 0 && res.body.ok === 105, `ok ${res.body.ok} failed ${res.body.failed}`);
  const pages = await Promise.all([1, 2, 3].map((page) => gl("target", "GET", `/projects/${tgtApp.id}/labels?per_page=100&page=${page}`)));
  const got = pages.flat().filter((l) => l.name.startsWith(`bulk-${RUN}-`)).length;
  check("target 실측: 라벨 105개", got === 105, `${got}개`);
  check("재실행: 할 일 0건", (await sync("labels", "forward")).body.total === 0);
}

// ── 9f. 이관으로 이미 있던 프로젝트의 증분 ───────────────
console.log("\n== 9f. 기존 프로젝트 증분");
{
  const all = await gl("source", "GET", `/groups/${srcRoot.id}/projects?include_subgroups=true&per_page=100`);
  const existing = all.find((p) => !p.path_with_namespace.includes("/team-"));
  check("테스트가 만들지 않은 기존 프로젝트가 있음", !!existing);
  if (existing) {
    const rel = existing.path_with_namespace.slice(ROOT.source.length + 1);
    const tgt = await gl("target", "GET", `/projects/${enc(`${ROOT.target}/${rel}`)}`);
    const title = `기존 프로젝트 증분 ${RUN}`;
    const si = await gl("source", "POST", `/projects/${existing.id}/issues`, { title, description: "이관 이후 생성" });
    await gl("source", "POST", `/projects/${existing.id}/issues/${si.iid}/notes`, { body: "증분 댓글" });
    const item = (await diff("issues", "forward")).items.find((i) => i.scope === rel && i.title.includes(title));
    if (item?.status === "missing") {
      const res = await sync("issues", "forward", [item.key]);
      const ti = await gl("target", "GET", `/projects/${tgt.id}/issues/${si.iid}`);
      check("기존 프로젝트: 새 이슈가 같은 번호로 생성", res.body.ok === 1 && ti.title === title && ti.description === "이관 이후 생성" && ti.user_notes_count === 1, JSON.stringify([res.body.results, ti.title, ti.user_notes_count]));
      check("기존 프로젝트: 재실행 시 할 일 없음", (await sync("issues", "forward", [item.key])).body.total === 0);
    } else {
      // target 에 같은 번호의 다른 이슈가 이미 있으면 덮어쓰지 않고 충돌로 남아야 한다
      const before = await gl("target", "GET", `/projects/${tgt.id}/issues/${si.iid}`);
      await sync("issues", "forward");
      const after = await gl("target", "GET", `/projects/${tgt.id}/issues/${si.iid}`);
      check("기존 프로젝트: 번호가 겹치면 충돌로 표시하고 덮어쓰지 않음", !!item?.conflict && after.title === before.title, JSON.stringify(item));
    }
  }
}

// ── 9g. 경로가 다른 두 번째 그룹 매핑 ────────────────────
console.log("\n== 9g. 두 번째 매핑 (source 와 target 경로가 다름)");
const M2S = `${ROOT.source}/${GROUP}/m2src-${RUN}`;
const M2T = `${ROOT.target}/m2tgt-${RUN}`;
const m2SrcGroup = await gl("source", "POST", "/groups", { name: `M2 ${RUN}`, path: `m2src-${RUN}`, parent_id: srcGroup.id });
let m2 = -1;
{
  const pr = await gl("source", "POST", "/projects", { name: "m2app", path: "m2app", namespace_id: m2SrcGroup.id, initialize_with_readme: true });
  await gl("source", "POST", `/groups/${m2SrcGroup.id}/labels`, { name: "m2-label", color: "#334455" });
  await gl("source", "POST", `/projects/${pr.id}/issues`, { title: "M2 issue" });
  const put = await dash("PUT", "/api/settings", { ...connections, groupMappings: [...cfg.groupMappings, { source: M2S, target: M2T }] });
  m2 = (put.body.groupMappings ?? []).length - 1;
  check("두 번째 매핑 등록(옵션 유지)", put.status === 200 && put.body.groupMappings[m2]?.target === M2T && put.body.options.syncEnabled === true, JSON.stringify(put.body));
  for (const kind of ["groups", "repos", "labels", "issues"]) {
    const r = await sync(kind, "forward", undefined, m2);
    check(`매핑2 동기화 ${kind}`, r.status === 200 && r.body.failed === 0 && r.body.ok >= 1, JSON.stringify(r.body.results ?? r.body));
  }
  const tg = await gl("target", "GET", `/groups/${enc(M2T)}`);
  check("매핑2 실측: 다른 경로에 그룹 생성", tg.full_path === M2T, tg.full_path);
  const tp = await gl("target", "GET", `/projects/${enc(`${M2T}/m2app`)}`);
  const shaOf = async (side, id) => (await gl(side, "GET", `/projects/${id}/repository/branches/main`)).commit.id;
  check("매핑2 실측: 프로젝트 커밋 일치", (await shaOf("source", pr.id)) === (await shaOf("target", tp.id)));
  check("매핑2 실측: 그룹 라벨", (await gl("target", "GET", `/groups/${tg.id}/labels`)).some((l) => l.name === "m2-label" && l.color === "#334455"));
  check("매핑2 실측: 이슈", (await gl("target", "GET", `/projects/${tp.id}/issues`)).some((i) => i.title === "M2 issue"));
  for (const kind of KINDS) {
    const d = await diff(kind, "forward", m2);
    const left = (d.items ?? []).filter((i) => i.status === "missing" || i.status === "different");
    check(`매핑2 재비교 ${kind}: 차이 0`, !d.error && left.length === 0, d.error ?? left.map((i) => `${i.title} ${i.status}`).join(" | "));
  }
  await gl("target", "POST", `/groups/${tg.id}/labels`, { name: "m2-back", color: "#556677" });
  const rev = await sync("labels", "reverse", undefined, m2);
  check("매핑2 역방향: source 그룹에 라벨 반영", rev.body.failed === 0 && (await gl("source", "GET", `/groups/${m2SrcGroup.id}/labels`)).some((l) => l.name === "m2-back"), JSON.stringify(rev.body.results));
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
  check("분기 브랜치는 충돌로 표시", !!item?.conflict, JSON.stringify(item));
  const bulk = await sync("repos", "forward");
  check("전체 동기화는 분기 브랜치를 덮어쓰지 않음", !bulk.body.results.some((r) => r.key === item.key), JSON.stringify(bulk.body.results));
  const { body } = await sync("repos", "forward", [item.key]);
  check("강제 push 성공", body.ok === 1 && body.failed === 0, JSON.stringify(body.results));
  check("분기 브랜치 커밋 일치", (await branchSha("source", APP, "div")) === (await branchSha("target", APP, "div")));

  await gl("source", "POST", `/projects/${srcApp.id}/repository/tags`, { tag_name: "moved", ref: "main" });
  await gl("target", "POST", `/projects/${tgtApp.id}/repository/tags`, { tag_name: "moved", ref: "div" });
  const tag = find(await diff("repos", "forward"), "태그 moved");
  check("다른 커밋을 가리키는 태그 감지", tag?.status === "different" && tag.syncable && !!tag.conflict, JSON.stringify(tag));
  const pushed = await sync("repos", "forward", [tag.key]);
  const tagSha = async (side, id) => (await gl(side, "GET", `/projects/${id}/repository/tags/moved`)).commit.id;
  check("태그 강제 push 로 일치", pushed.body.ok === 1 && (await tagSha("source", srcApp.id)) === (await tagSha("target", tgtApp.id)), JSON.stringify(pushed.body.results));
}

// ── 10b. 자동 동기화 ─────────────────────────────────────
console.log("\n== 10b. 자동 동기화 (주기 1분)");
{
  const name = `auto-${RUN}`;
  const tgtGroup = await gl("target", "GET", `/groups/${enc(`${ROOT.target}/${GROUP}`)}`);
  const tgtM2 = await gl("target", "GET", `/groups/${enc(M2T)}`);
  const hasLabel = async (side, groupId, n) => (await gl(side, "GET", `/groups/${groupId}/labels?search=${enc(n)}`)).some((l) => l.name === n);
  await gl("source", "POST", `/groups/${srcGroup.id}/labels`, { name, color: "#123456" });
  await gl("source", "POST", `/groups/${m2SrcGroup.id}/labels`, { name: `auto2-${RUN}`, color: "#123456" });
  await gl("target", "POST", `/groups/${tgtGroup.id}/labels`, { name: `autorev-${RUN}`, color: "#654321" });
  // 분기된 브랜치: 강제 push 를 허용해 두어도 자동 실행은 덮어쓰지 않아야 한다
  await commit("source", APP, "div", "auto-src.txt", "auto source");
  await commit("target", APP, "div", "auto-tgt.txt", "auto target");
  const divBefore = await branchSha("target", APP, "div");
  // 화면 방향을 역방향으로 두어도 자동 실행은 source → target 으로만 돈다
  const armedAt = Date.now();
  await setOptions({ syncEnabled: true, direction: "reverse", intervalMinutes: 1, allowForcePush: true });
  let synced = false;
  for (let i = 0; i < 72 && !synced; i++) {
    await sleep(5000);
    synced = (await hasLabel("target", tgtGroup.id, name)) && (await hasLabel("target", tgtM2.id, `auto2-${RUN}`));
  }
  check("버튼 없이 주기 실행으로 두 매핑 모두 반영", synced);
  check("켠 직후가 아니라 한 주기 뒤에 실행", Date.now() - armedAt >= 55_000, `${Math.round((Date.now() - armedAt) / 1000)}초`);
  await setOptions({ syncEnabled: false, intervalMinutes: 0, direction: "forward", allowForcePush: false });
  const autos = (await dash("GET", "/api/history")).body.filter((h) => h.trigger === "auto" && h.at >= START);
  check("이력에 자동 실행 표시", autos.some((h) => h.kind === "labels"));
  check("자동 실행은 모두 source → target", autos.length > 0 && autos.every((h) => h.direction === "forward"), JSON.stringify(autos.map((h) => h.direction)));
  check("자동 실행은 source 에 쓰지 않음", !(await hasLabel("source", srcGroup.id, `autorev-${RUN}`)));
  check("자동 실행은 분기된 브랜치를 강제 push 하지 않음", (await branchSha("target", APP, "div")) === divBefore);

  // 끈 뒤에는 돌지 않는다
  await gl("source", "POST", `/groups/${srcGroup.id}/labels`, { name: `after-${RUN}`, color: "#123456" });
  await sleep(100_000);
  check("끈 뒤에는 자동 실행 없음", !(await hasLabel("target", tgtGroup.id, `after-${RUN}`)));

  // 일부러 만든 분기를 정리한다. 남겨 두면 다음 실행의 "차이 0" 검증에 걸린다.
  await setOptions({ syncEnabled: true, allowForcePush: true });
  const div = find(await diff("repos", "forward"), "브랜치 div");
  const fixed = await sync("repos", "forward", [div.key]);
  check("분기 정리", fixed.body.ok === 1 && (await branchSha("source", APP, "div")) === (await branchSha("target", APP, "div")), JSON.stringify(fixed.body.results));
  await setOptions({ syncEnabled: false, allowForcePush: false });
}

// ── 11. 이력 · 설정 원복 ─────────────────────────────────
console.log("\n== 11. 이력 · 정리");
{
  const history = (await dash("GET", "/api/history")).body.filter((h) => h.at >= START);
  check("이번 실행의 이력에 양방향 기록", history.some((h) => h.direction === "forward") && history.some((h) => h.direction === "reverse"));
  const text = JSON.stringify(history);
  const secrets = [`secret-${RUN}`, `secret2-${RUN}`, `rbsecret-${RUN}`, `rbgsecret-${RUN}`, `s3-${RUN}`, `t3-${RUN}`];
  check("이력에 변수 값 없음", !secrets.some((s) => text.includes(s)));
  check("이력에 토큰 없음", !text.includes(cfg.source.token) && !text.includes(cfg.target.token));
  const mappings = await dash("PUT", "/api/settings", { ...connections, groupMappings: cfg.groupMappings });
  const restored = await setOptions(cfg.options);
  check("매핑·옵션 원복", mappings.status === 200 && mappings.body.groupMappings.length === cfg.groupMappings.length && restored.status === 200 && restored.body.options.syncEnabled === cfg.options.syncEnabled);
}

console.log(`\n결과: 통과 ${passed}건, 실패 ${failures.length}건`);
for (const f of failures) console.log(`  - ${f}`);
process.exit(failures.length ? 1 : 0);
