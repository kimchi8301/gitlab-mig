#!/usr/bin/env node
/**
 * tools-e2e: Jenkins·Nexus 비교·동기화(lib/tools) 통합 테스트.
 * 실제 Jenkins·Nexus 컨테이너(up.sh)와 떠 있는 대시보드 dev 서버(격리된 DX_DATA_DIR)를 대상으로
 * API 만으로 상태를 만들고 비교·동기화한 뒤 양쪽 REST 로 결과를 확인한다.
 *
 * 필요한 환경변수(up.sh 가 $E2E_STATE/e2e.env 에 씀): JS_URL JT_URL JS_USER JT_USER JS_TOKEN JT_TOKEN
 *   NS_URL NT_URL NS_USER NT_USER NS_PW NT_PW
 * 선택: DX_URL(기본 http://127.0.0.1:3100) DEV_LOG(dev 서버 로그 경로, 비밀값 노출 검사) ONLY(시나리오 번호 쉼표 목록)
 *   SCALE_N(기본 3100) BIG_MB(기본 20)
 * 비밀값은 출력하지 않는다. 실패가 하나라도 있으면 종료 코드 1.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import zlib from "node:zlib";
import { normalizeConfig } from "../../lib/tools/jenkins-xml.ts";

const env = (k, d) => {
  const v = process.env[k] ?? d;
  if (v === undefined) throw new Error(`환경변수 ${k} 가 필요합니다`);
  return v;
};
const DX = env("DX_URL", "http://127.0.0.1:3100");
const J = {
  s: { url: env("JS_URL"), user: env("JS_USER", "admin"), token: env("JS_TOKEN") },
  t: { url: env("JT_URL"), user: env("JT_USER", "admin"), token: env("JT_TOKEN") },
};
const NX = {
  s: { url: env("NS_URL"), user: env("NS_USER", "admin"), token: env("NS_PW") },
  t: { url: env("NT_URL"), user: env("NT_USER", "admin"), token: env("NT_PW") },
};
const ONLY = process.env.ONLY ? new Set(process.env.ONLY.split(",").map((s) => s.trim())) : null;
const SCALE_N = Number(process.env.SCALE_N ?? 3100);
const BIG_MB = Number(process.env.BIG_MB ?? 20);
const RID = `r${Date.now().toString(36)}`;
const P = `e2e${RID}`; // Jenkins job 이름 접두사
const WRONG = crypto.randomBytes(12).toString("hex"); // 일부러 틀린 토큰
const SECRETS = [J.s.token, J.t.token, NX.s.token, NX.t.token, WRONG].filter((s) => s && s.length >= 8);

// ---------------- 공통 ----------------
const responses = []; // 비밀값 노출 검사용 응답 본문
const results = [];
const metrics = {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const basic = (e) => `Basic ${Buffer.from(`${e.user}:${e.token}`).toString("base64")}`;
const sha1 = (b) => crypto.createHash("sha1").update(b).digest("hex");
const enc = (p) => p.split("/").map(encodeURIComponent).join("/");
// Jenkins(XStream)가 저장할 때와 같은 이스케이프(" ' 포함). 원본 2.346은 받은 XML을 그대로 저장하고 2.580은 다시 직렬화하므로 맞춰 둔다
const xmlEsc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
const mask = (s) => SECRETS.reduce((a, x) => a.split(x).join("***"), String(s));

class AssertError extends Error {}
function ok(cond, msg) {
  if (!cond) throw new AssertError(msg);
}

async function scenario(id, name, fn) {
  if (ONLY && !ONLY.has(String(id))) return;
  const t0 = Date.now();
  process.stdout.write(`▶ ${id} ${name} ... `);
  try {
    const r = (await fn()) ?? {};
    const status = r.status ?? "PASS";
    results.push({ id, name, status, evidence: mask(r.evidence ?? ""), secs: (Date.now() - t0) / 1000 });
    console.log(`${status} (${((Date.now() - t0) / 1000).toFixed(1)}s) ${mask(r.evidence ?? "")}`);
  } catch (e) {
    results.push({ id, name, status: "FAIL", evidence: mask(e.message), secs: (Date.now() - t0) / 1000 });
    console.log(`FAIL (${((Date.now() - t0) / 1000).toFixed(1)}s) ${mask(e.message)}`);
    if (!(e instanceof AssertError)) console.log(mask(e.stack ?? ""));
  }
}

// ---------------- 대시보드 API ----------------
async function api(method, path, body, headers = {}) {
  const res = await fetch(`${DX}${path}`, {
    method,
    headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20 * 60_000),
  });
  const text = await res.text();
  responses.push(text);
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, json, text };
}
async function apiOk(method, path, body) {
  const r = await api(method, path, body);
  ok(r.status === 200, `${method} ${path} → ${r.status} ${r.text.slice(0, 300)}`);
  return r.json;
}
const diff = (kind, mapping = 0, direction = "forward") => apiOk("GET", `/api/diff?kind=${kind}&mapping=${mapping}&direction=${direction}`);
const sync = (kind, mapping = 0, direction = "forward", keys) =>
  apiOk("POST", "/api/sync", { kind, mapping, direction, ...(keys ? { keys } : {}) });
const setOpts = (o) => apiOk("PATCH", "/api/settings", o);
const byKey = (d, key) => d.items.find((i) => i.key === key);

function jenkinsPairs(extra = []) {
  const ep = (e, token) => ({ url: e.url, user: e.user, token: token ?? e.token });
  return [{ name: "dev", source: ep(J.s), target: ep(J.t) }, ...extra];
}
const NEXUS_REPOS = ["maven-releases", "maven-snapshots", "raw-e2e", "npm-e2e", "nuget-hosted", "raw-srconly", "fmt-x"];
function nexusPairs(extra = [], repos = NEXUS_REPOS) {
  const ep = (e) => ({ url: e.url, user: e.user, token: e.token });
  return [{ name: "main", source: ep(NX.s), target: ep(NX.t), repositories: repos }, ...extra];
}
const putTools = (tool, pairs) => api("PUT", "/api/tools", { tool, pairs });

// ---------------- Jenkins 직접 호출 ----------------
const jobPath = (p) => (p === "" ? "" : p.split("/").map((s) => `/job/${encodeURIComponent(s)}`).join(""));
const parentOf = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const nameOf = (p) => p.slice(p.lastIndexOf("/") + 1);
async function jk(side, method, path, body, ctype = "application/xml; charset=utf-8", allow = []) {
  const e = J[side];
  const res = await fetch(`${e.url}${path}`, {
    method,
    headers: { Authorization: basic(e), ...(body !== undefined ? { "Content-Type": ctype } : {}) },
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(120_000),
  });
  const text = await res.text();
  if (!(res.ok || res.status === 302 || allow.includes(res.status))) throw new Error(`jenkins ${side} ${method} ${path} → ${res.status} ${text.slice(0, 200)}`);
  return { status: res.status, text };
}
const jCreate = (side, path, xml) => jk(side, "POST", `${jobPath(parentOf(path))}/createItem?name=${encodeURIComponent(nameOf(path))}`, xml);
const jConfig = async (side, path) => (await jk(side, "GET", `${jobPath(path)}/config.xml`)).text;
const jSetConfig = (side, path, xml) => jk(side, "POST", `${jobPath(path)}/config.xml`, xml);
const jExists = async (side, path) => (await jk(side, "GET", `${jobPath(path)}/api/json?tree=name`, undefined, undefined, [404])).status === 200;
const jClass = async (side, path) => JSON.parse((await jk(side, "GET", `${jobPath(path)}/api/json?tree=name`)).text)._class;
const jDelete = (side, path) => jk(side, "POST", `${jobPath(path)}/doDelete`, undefined, undefined, [404]);
const jScript = async (side, script) =>
  (await jk(side, "POST", "/scriptText", new URLSearchParams({ script }).toString(), "application/x-www-form-urlencoded")).text;
async function jRootJobs(side) {
  return JSON.parse((await jk(side, "GET", `/api/json?tree=${encodeURIComponent("jobs[name]")}`)).text).jobs.map((j) => j.name);
}

const freestyle = (desc) => `<?xml version='1.1' encoding='UTF-8'?>
<project>
  <description>${xmlEsc(desc)}</description>
  <keepDependencies>false</keepDependencies>
  <properties/>
  <scm class="hudson.scm.NullSCM"/>
  <canRoam>true</canRoam>
  <disabled>false</disabled>
  <blockBuildWhenDownstreamBuilding>false</blockBuildWhenDownstreamBuilding>
  <blockBuildWhenUpstreamBuilding>false</blockBuildWhenUpstreamBuilding>
  <triggers/>
  <concurrentBuild>false</concurrentBuild>
  <builders/>
  <publishers/>
  <buildWrappers/>
</project>`;
const pipeline = (script, desc = "e2e", plugin = "workflow-job") => `<?xml version='1.1' encoding='UTF-8'?>
<flow-definition plugin="${plugin}">
  <description>${xmlEsc(desc)}</description>
  <keepDependencies>false</keepDependencies>
  <properties/>
  <definition class="org.jenkinsci.plugins.workflow.cps.CpsFlowDefinition" plugin="workflow-cps">
    <script>${xmlEsc(script)}</script>
    <sandbox>true</sandbox>
  </definition>
  <triggers/>
  <disabled>false</disabled>
</flow-definition>`;
let FOLDER_TEMPLATE = "";
const credProp = (id, value) =>
  `<com.cloudbees.hudson.plugins.folder.properties.FolderCredentialsProvider_-FolderCredentialsProperty><domainCredentialsMap class="hudson.util.CopyOnWriteMap$Hash"><entry><com.cloudbees.plugins.credentials.domains.Domain><specifications/></com.cloudbees.plugins.credentials.domains.Domain><java.util.concurrent.CopyOnWriteArrayList><org.jenkinsci.plugins.plaincredentials.impl.StringCredentialsImpl><scope>GLOBAL</scope><id>${id}</id><description>e2e</description><secret>${value}</secret></org.jenkinsci.plugins.plaincredentials.impl.StringCredentialsImpl></java.util.concurrent.CopyOnWriteArrayList></entry></domainCredentialsMap></com.cloudbees.hudson.plugins.folder.properties.FolderCredentialsProvider_-FolderCredentialsProperty>`;
function folder(desc, cred) {
  let x = FOLDER_TEMPLATE.replace(/<description>[\s\S]*?<\/description>\s*/, "");
  x = x.replace(/(<com\.cloudbees\.hudson\.plugins\.folder\.Folder[^>]*>)/, `$1\n  <description>${xmlEsc(desc)}</description>`);
  const props = cred ? `<properties>${credProp(cred.id, cred.value)}</properties>` : "<properties/>";
  return x.replace(/<properties\/>|<properties>[\s\S]*?<\/properties>(?=\s*<folderViews)/, props);
}
const dummyValue = () => `e2e-dummy-${crypto.randomBytes(4).toString("hex")}`; // 자격증명 내용(테스트용 가짜 값)

// ---------------- Nexus 직접 호출 ----------------
async function nx(side, method, path, body, headers = {}, allow = []) {
  const e = NX[side];
  const res = await fetch(`${e.url}${path}`, {
    method,
    headers: { Authorization: basic(e), ...headers },
    body,
    signal: AbortSignal.timeout(10 * 60_000),
  });
  if (!(res.ok || allow.includes(res.status))) throw new Error(`nexus ${side} ${method} ${path} → ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res;
}
const nxPut = (side, repo, path, buf, ctype = "application/octet-stream") =>
  nx(side, "PUT", `/repository/${repo}/${enc(path)}`, buf, { "Content-Type": ctype });
async function nxGet(side, repo, path) {
  const res = await nx(side, "GET", `/repository/${repo}/${enc(path)}`, undefined, { "Accept-Encoding": "identity" }, [404]);
  return res.status === 404 ? null : Buffer.from(await res.arrayBuffer());
}
async function nxAssets(side, repo, { firstPageOnly = false } = {}) {
  const out = [];
  let token = null;
  let pages = 0;
  let firstPage = 0;
  do {
    const q = token ? `&continuationToken=${encodeURIComponent(token)}` : "";
    const page = await (await nx(side, "GET", `/service/rest/v1/assets?repository=${encodeURIComponent(repo)}${q}`, undefined, { Accept: "application/json" })).json();
    if (pages === 0) firstPage = page.items.length;
    pages++;
    out.push(...page.items);
    token = page.continuationToken;
  } while (token && !firstPageOnly);
  return { items: out, pages, firstPage };
}
async function nxWipe(side, repo) {
  const { items } = await nxAssets(side, repo);
  await mapLimit(items, 8, (a) => nx(side, "DELETE", `/service/rest/v1/assets/${a.id}`, undefined, {}, [404]));
  return items.length;
}
async function mapLimit(list, n, fn) {
  const out = new Array(list.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, list.length) }, async () => {
      while (i < list.length) {
        const k = i++;
        out[k] = await fn(list[k], k);
      }
    }),
  );
  return out;
}
const assetKey = (repo, path) => `asset:${repo}/${path}`;

// npm 패키지(tgz) 만들기: package/package.json 하나짜리 ustar
function tarGz(files) {
  const blocks = [];
  for (const [name, data] of files) {
    const h = Buffer.alloc(512);
    h.write(name, 0, 100);
    h.write("0000644\0", 100);
    h.write("0000000\0", 108);
    h.write("0000000\0", 116);
    h.write(data.length.toString(8).padStart(11, "0") + "\0", 124);
    h.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, "0") + "\0", 136);
    h.write("        ", 148);
    h.write("0", 156);
    h.write("ustar\0", 257);
    h.write("00", 263);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(blocks));
}
async function npmPublish(side, repo, name, version) {
  const pkg = Buffer.from(JSON.stringify({ name, version, description: "e2e" }));
  const tgz = tarGz([["package/package.json", pkg]]);
  const file = `${name}-${version}.tgz`;
  const body = {
    _id: name,
    name,
    description: "e2e",
    "dist-tags": { latest: version },
    versions: { [version]: { name, version, description: "e2e", _id: `${name}@${version}`, dist: { shasum: sha1(tgz), tarball: `${NX[side].url}/repository/${repo}/${name}/-/${file}` } } },
    _attachments: { [file]: { content_type: "application/octet-stream", data: tgz.toString("base64"), length: tgz.length } },
  };
  await nx(side, "PUT", `/repository/${repo}/${encodeURIComponent(name)}`, JSON.stringify(body), { "Content-Type": "application/json" });
}

// ---------------- 상태 감시 ----------------
async function rawRequest({ method = "GET", path, headers = {}, body }) {
  const u = new URL(DX + path);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method, headers }, (res) => {
      let d = "";
      res.on("data", (c) => (d += c));
      res.on("end", () => {
        responses.push(d);
        resolve({ status: res.statusCode, text: d });
      });
    });
    req.setTimeout(30_000, () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

// =====================================================================
async function main() {
  console.log(`tools-e2e run=${RID} dashboard=${DX}`);
  const st = await api("GET", "/api/status");
  ok(st.status === 200, `대시보드 응답 없음: ${st.status}`);

  // ---------- 준비: 설정·이전 실행 흔적 정리 ----------
  await setOpts({ syncEnabled: false, intervalMinutes: 0, autoTools: [] });
  ok((await putTools("jenkins", jenkinsPairs())).status === 200, "jenkins 연결 저장 실패");
  ok((await putTools("nexus", nexusPairs())).status === 200, "nexus 연결 저장 실패");
  for (const side of ["s", "t"]) {
    for (const n of await jRootJobs(side)) if (n.startsWith("e2e")) await jDelete(side, n);
  }
  for (const side of ["s", "t"]) {
    for (const repo of ["raw-e2e", "maven-releases", "maven-snapshots", "raw-srconly", "fmt-x", "npm-e2e"]) {
      if (side === "t" && repo === "raw-srconly") continue;
      await nxWipe(side, repo);
    }
  }
  FOLDER_TEMPLATE = await jConfig("s", "team-a");
  const versions = {
    js: (await fetch(`${J.s.url}/login`)).headers.get("x-jenkins"),
    jt: (await fetch(`${J.t.url}/login`)).headers.get("x-jenkins"),
  };
  metrics.versions = versions;

  // ===================== Jenkins =====================
  await scenario(1, "Jenkins 연결 테스트(정상·틀린 토큰·익명·접속 불가)", async () => {
    const good = await apiOk("POST", "/api/tools/test", { tool: "jenkins" });
    ok(good.length === 2 && good.every((t) => t.ok), `정상 쌍 실패: ${JSON.stringify(good)}`);
    // http 주소면 평문 전송 경고는 의도한 것이라 제외하고 본다
    const otherWarn = good.map((t) => t.warnings.filter((w) => !w.startsWith("http(평문)")));
    ok(otherWarn.every((w) => w.length === 0), `정상 쌍 경고: ${JSON.stringify(otherWarn)}`);
    const vers = good.map((t) => `${t.side}=${t.version}`).join(",");
    // 익명 응답을 흉내 내는 로컬 스텁(실제 Jenkins는 틀린 자격으로 401을 내므로 익명 응답을 만들 수 없음)
    const stub = http.createServer((req, res) => {
      res.setHeader("X-Jenkins", "stub");
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ name: "anonymous", authenticated: true, anonymous: true }));
    });
    await new Promise((r) => stub.listen(0, "127.0.0.1", r));
    const stubUrl = `http://127.0.0.1:${stub.address().port}`;
    try {
      const r = await putTools("jenkins", [
        ...jenkinsPairs(),
        { name: "bad", source: { url: J.s.url, user: J.s.user, token: WRONG }, target: { url: "http://127.0.0.1:1", user: "admin", token: WRONG } },
        { name: "anon", source: { url: stubUrl, user: "x", token: WRONG }, target: { url: stubUrl, user: "x", token: WRONG } },
      ]);
      ok(r.status === 200, `연결 저장 실패 ${r.text}`);
      const all = await apiOk("POST", "/api/tools/test", { tool: "jenkins" });
      const bad = all.filter((t) => t.pair === "bad");
      ok(!bad[0].ok && /401/.test(bad[0].error ?? ""), `틀린 토큰이 401 오류가 아님: ${bad[0].error}`);
      ok(!bad[1].ok && /연결 실패/.test(bad[1].error ?? ""), `접속 불가 오류 문구 없음: ${bad[1].error}`);
      const anon = all.filter((t) => t.pair === "anon");
      ok(anon.every((t) => t.ok && t.warnings.some((w) => w.includes("익명"))), `익명 경고 없음: ${JSON.stringify(anon)}`);
      const inv = await api("POST", "/api/tools/test", { tool: "gitlab" });
      ok(inv.status === 400, `잘못된 tool → ${inv.status}`);
      return { evidence: `${vers}; 틀린 토큰="${bad[0].error.slice(0, 60)}"; 접속불가="${bad[1].error.slice(0, 50)}"; 익명 경고 OK` };
    } finally {
      stub.close();
      await putTools("jenkins", jenkinsPairs());
    }
  });

  // 정규화한 두 설정에서 한쪽에만 있는 줄(최대 n개씩)
  const lineDiff = (x, y, n = 4) => {
    const A = normalizeConfig(x).split("\n");
    const B = normalizeConfig(y).split("\n");
    const cnt = new Map();
    for (const l of B) cnt.set(l, (cnt.get(l) ?? 0) + 1);
    const onlyA = [];
    for (const l of A) {
      if ((cnt.get(l) ?? 0) > 0) cnt.set(l, cnt.get(l) - 1);
      else onlyA.push(l);
    }
    const onlyB = [...cnt].flatMap(([l, c]) => Array(c).fill(l));
    return { onlyS: onlyA.slice(0, n).map((l) => l.trim().slice(0, 90)), onlyT: onlyB.slice(0, n).map((l) => l.trim().slice(0, 90)) };
  };
  const seedDiffs = async () => {
    const d = await diff("jenkins");
    const seed = d.items.filter((i) => i.key.startsWith("job:") && !i.title.startsWith("e2e"));
    const out = [];
    for (const i of seed.filter((x) => x.status !== "same")) {
      const p = i.key.slice(4);
      out.push({ key: i.key, status: i.status, conflict: i.conflict, ...lineDiff(await jConfig("s", p), await jConfig("t", p)) });
    }
    return { total: seed.length, out };
  };
  const fmtDiffs = (out) => out.map((o) => `${o.key.slice(4)}: S[${o.onlyS.join(" / ")}] T[${o.onlyT.join(" / ")}]${o.conflict ? ` {${o.conflict}}` : ""}`).join(" ; ");

  await scenario("7a", "Jenkins 복원 직후(2.346 jobs 폴더 → 2.580 홈, reload) 비교", async () => {
    const { total, out } = await seedDiffs();
    metrics.restoredSeed = out;
    if (!out.length) return { evidence: `시드 ${total}건 모두 same` };
    return { status: "WARN", evidence: `시드 ${out.length}/${total}건 different. 한쪽에만 있는 줄 → ${fmtDiffs(out)}` };
  });

  await scenario("7e", "복원 직후 형식 차이 → '현재 상태를 기준선으로' 뒤 same, 기준선 없던 다름은 충돌로 표시", async () => {
    const d0 = await diff("jenkins");
    const seedDiff = d0.items.filter((i) => i.key.startsWith("job:") && !i.title.startsWith("e2e") && i.status === "different");
    ok(seedDiff.every((i) => i.conflict?.startsWith("기준선 없음")), `기준선 없는 다름이 충돌이 아님: ${seedDiff.filter((i) => !i.conflict).map((i) => i.title).join(",")}`);
    const r = await apiOk("POST", "/api/tools/baseline", { kind: "jenkins", mapping: 0, direction: "forward", pair: "dev" });
    const { total, out } = await seedDiffs();
    ok(!out.length, `기준선 잡은 뒤에도 다름: ${out.map((o) => o.key).join(",")}`);
    const wrong = await api("POST", "/api/tools/baseline", { kind: "jenkins", mapping: 0, direction: "forward", pair: "not-dev" });
    ok(wrong.status === 400, `연결 이름이 다르면 거부해야 함 → ${wrong.status}`);
    return { evidence: `기준선 없음 충돌 ${seedDiff.length}건 → 기준선 ${r.adopted}건 기록 → 시드 ${total}건 모두 same(형식 차이만), 이름 불일치 400` };
  });

  await scenario("7b", "양쪽이 각자 설정을 다시 저장(2.346 UI 저장본 ↔ 2.580 저장본) 후 비교", async () => {
    // 운영 소스는 화면에서 저장된 설정이다 → 소스도 2.346 이 다시 직렬화하게 하고 대상은 2.580 이 다시 저장
    const groovy = "Jenkins.get().getAllItems(hudson.model.AbstractItem).findAll{ !it.fullName.startsWith('e2e') }.each{ it.save() }; println 'ok'";
    await jScript("s", groovy);
    await jScript("t", groovy);
    const { total, out } = await seedDiffs();
    metrics.resavedBoth = out;
    if (!out.length) return { evidence: `시드 ${total}건 모두 same` };
    return { status: "WARN", evidence: `${out.length}/${total}건 different → ${fmtDiffs(out)}` };
  });

  await scenario("7d", "동기화 직후 재비교가 same 으로 수렴하는지(2.580 은 받은 XML 을 다시 직렬화)", async () => {
    // 2.346 은 createItem·config.xml POST 를 받은 그대로 저장하지만 2.580 은 다시 직렬화해 저장한다.
    // 원본이 손으로 쓴/REST로 만든 XML(따옴표 그대로, 기본 필드 생략)이면 대상에 써도 다시 different 로 남는지 본다
    const raw = `<?xml version='1.0' encoding='UTF-8'?><flow-definition plugin="workflow-job"><description>it's "raw"</description><keepDependencies>false</keepDependencies><properties/><definition class="org.jenkinsci.plugins.workflow.cps.CpsFlowDefinition" plugin="workflow-cps"><script>echo 'raw'</script><sandbox>true</sandbox></definition><triggers/><disabled>false</disabled></flow-definition>`;
    await jCreate("s", `${P}-rawxml`, raw);
    const d0 = await diff("jenkins");
    const keys = d0.items.filter((i) => i.key.startsWith("job:") && i.syncable && ["missing", "different"].includes(i.status) && (!i.title.startsWith("e2e") || i.title.startsWith(`${P}-rawxml`))).map((i) => i.key);
    await setOpts({ syncEnabled: true });
    const r = await sync("jenkins", 0, "forward", keys);
    await setOpts({ syncEnabled: false });
    ok(r.failed === 0, `동기화 실패: ${JSON.stringify(r.results.filter((x) => !x.ok))}`);
    const d1 = await diff("jenkins");
    const left = keys.map((k) => byKey(d1, k)).filter((i) => i.status !== "same");
    const detail = [];
    for (const i of left) detail.push({ key: i.key, conflict: i.conflict, ...lineDiff(await jConfig("s", i.key.slice(4)), await jConfig("t", i.key.slice(4)), 2) });
    metrics.notConverged = detail;
    // 한 번 더 전체 동기화해도 같은 항목을 또 쓰는지(자동 동기화가 매 회차 다시 쓰게 됨)
    await setOpts({ syncEnabled: true });
    const again = await sync("jenkins", 0, "forward", left.map((i) => i.key));
    await setOpts({ syncEnabled: false });
    // 다음 시나리오에 섞이지 않게 지운다
    await jDelete("s", `${P}-rawxml`);
    await jDelete("t", `${P}-rawxml`);
    ok(!left.length, `동기화 ${r.ok}건 뒤에도 ${left.length}건 different(다시 동기화해도 ${again.ok}건 또 씀): ${fmtDiffs(detail)}`);
    return { evidence: `${r.ok}건 동기화 후 모두 same` };
  });

  await scenario("7c", "plugin 버전·XML 선언 1.0/1.1·한 줄 저장 차이 무시", async () => {
    const src = pipeline("echo 'plug'", "plug", "workflow-job@2.40");
    const tgt = pipeline("echo 'plug'", "plug", "workflow-job@1400.v7fd111b_ec82f")
      .replace("<?xml version='1.1' encoding='UTF-8'?>", "<?xml version='1.0' encoding='UTF-8'?>")
      .replace('plugin="workflow-cps"', 'plugin="workflow-cps@9999.x"');
    await jCreate("s", `${P}-plug`, src);
    await jCreate("t", `${P}-plug`, tgt);
    const one = freestyle("oneline").replace(/>\s+</g, "><");
    await jCreate("s", `${P}-oneline`, one);
    await jCreate("t", `${P}-oneline`, freestyle("oneline"));
    const d = await diff("jenkins");
    const a = byKey(d, `job:${P}-plug`);
    const b = byKey(d, `job:${P}-oneline`);
    ok(a?.status === "same", `plugin/선언 차이: ${JSON.stringify(a)}`);
    ok(b?.status === "same", `한 줄 저장 차이: ${JSON.stringify(b)}`);
    return { evidence: "plugin=@2.40 vs @1400…, version 1.0/1.1, 한 줄/들여쓴 XML 모두 same" };
  });

  // ---- 2. 초기 동일 상태 + 원본 변경 ----
  const K = (p) => `job:${p}`;
  const names = {
    desc: `${P}-desc`,
    fold: `${P}-fold`,
    indent: `${P}-indent`,
    credfold: `${P}-credfold`,
    newroot: `${P}-newroot`,
    n1: `${P}-n1`,
    uni: `${P} 한글 job`,
    space: `${P} a b`,
    plus: `${P}+plus`,
    apos: `${P}'s`,
    stale: `${P}-stale`,
  };
  const SCRIPT1 = "pipeline {\n  agent none\n  stages {\n    stage('a') {\n      steps { echo 'x' }\n    }\n  }\n}";
  const SCRIPT2 = "pipeline {\n    agent none\n    stages {\n        stage('a') {\n            steps { echo 'x' }\n        }\n    }\n}";
  await scenario(2, "Jenkins 동일 상태 → 원본 변경 유형별 비교", async () => {
    for (const side of ["s", "t"]) {
      await jCreate(side, names.desc, freestyle("v1"));
      await jCreate(side, names.fold, folder("fold"));
      await jCreate(side, `${names.fold}/inner`, freestyle("inner"));
      await jCreate(side, names.indent, pipeline(SCRIPT1));
      await jCreate(side, names.newroot, freestyle("both-v1")); // 4번 시나리오용(대상에 이미 있음)
      await jCreate(side, names.stale, freestyle("stale-v1"));
    }
    await jCreate("s", names.credfold, folder("cred", { id: "src-cred", value: dummyValue() }));
    await jCreate("t", names.credfold, folder("cred", { id: "tgt-cred", value: dummyValue() }));
    const d0 = await diff("jenkins");
    const e2e0 = d0.items.filter((i) => i.title.startsWith(P) || i.scope.startsWith(P));
    const ns0 = e2e0.filter((i) => i.status !== "same");
    ok(ns0.length === 0, `초기 상태가 같지 않음: ${ns0.map((i) => `${i.key}:${i.status}:${JSON.stringify(i.changes)}`).join(" | ")}`);

    // 원본 변경
    await jSetConfig("s", names.desc, freestyle("v2 description edited"));
    await jCreate("s", `${P}-root2`, freestyle("new root"));
    await jCreate("s", `${names.fold}/inner2`, freestyle("new in folder"));
    await jCreate("s", names.n1, folder("n1", { id: "n1-cred", value: dummyValue() }));
    await jCreate("s", `${names.n1}/n2`, folder("n2"));
    await jCreate("s", `${names.n1}/n2/deep job`, pipeline("echo 'deep'"));
    // 자격증명만 바꿈 → 같아야 함
    await jSetConfig("s", names.credfold, folder("cred", { id: "src-cred2", value: dummyValue() }));
    for (const n of [names.uni, names.space, names.plus, names.apos]) await jCreate("s", n, freestyle(`name test ${n}`));
    await jSetConfig("s", names.indent, pipeline(SCRIPT2));

    const d = await diff("jenkins");
    const exp = {
      [K(names.desc)]: "different",
      [K(`${P}-root2`)]: "missing",
      [K(`${names.fold}/inner2`)]: "missing",
      [K(names.n1)]: "missing",
      [K(`${names.n1}/n2`)]: "missing",
      [K(`${names.n1}/n2/deep job`)]: "missing",
      [K(names.credfold)]: "same",
      [K(names.uni)]: "missing",
      [K(names.space)]: "missing",
      [K(names.plus)]: "missing",
      [K(names.apos)]: "missing",
      [K(names.indent)]: "different",
      [K(`${names.fold}/inner`)]: "same",
      [K(names.fold)]: "same",
    };
    const bad = Object.entries(exp).filter(([k, s]) => byKey(d, k)?.status !== s).map(([k, s]) => `${k}: 기대 ${s}, 실제 ${byKey(d, k)?.status}`);
    ok(!bad.length, bad.join(" | "));
    const deep = byKey(d, K(`${names.n1}/n2/deep job`));
    ok(/상위 폴더도 함께 만듦/.test(deep.note ?? ""), `상위 폴더 안내 없음: ${deep.note}`);
    ok(deep.syncable && !deep.conflict, "deep job 동기화 불가/충돌");
    const desc = byKey(d, K(names.desc));
    ok(!desc.conflict, `원본만 바꾼 항목이 충돌로 표시됨: ${desc.conflict}`);
    const ind = byKey(d, K(names.indent));
    return {
      evidence: `기대 상태 ${Object.keys(exp).length}건 일치; desc 차이="${desc.changes[0]?.field}: ${desc.changes[0]?.from}"; 들여쓰기만 바꾼 script → different("${ind.changes[0]?.from}")`,
    };
  });

  await scenario(3, "Jenkins 전체 동기화(스위치 꺼짐 400 → 켬 → 결과·재비교·대상 확인)", async () => {
    const off = await api("POST", "/api/sync", { kind: "jenkins", mapping: 0, direction: "forward" });
    ok(off.status === 400 && /꺼져/.test(off.json?.error ?? ""), `꺼진 상태 동기화 → ${off.status} ${off.text}`);
    await setOpts({ syncEnabled: true });
    const r = await sync("jenkins");
    ok(r.failed === 0, `실패: ${JSON.stringify(r.results.filter((x) => !x.ok))}`);
    const written = new Set(r.results.map((x) => x.key));
    for (const k of [K(names.desc), K(`${P}-root2`), K(`${names.n1}/n2/deep job`), K(names.uni), K(names.apos), K(names.indent)]) ok(written.has(k), `결과에 없음: ${k}`);
    const d = await diff("jenkins");
    const ns = d.items.filter((i) => (i.title.startsWith(P) || i.scope.startsWith(P)) && i.status !== "same");
    // 다른 확인을 다 한 뒤 마지막에 판정한다
    const nsMsg = ns.map((i) => `${i.key}:${i.status} ${JSON.stringify(i.changes[0])}`).join(",");
    // 대상 REST 확인
    for (const p of [`${names.n1}/n2/deep job`, names.uni, names.space, names.plus, names.apos, `${names.fold}/inner2`]) ok(await jExists("t", p), `대상에 없음: ${p}`);
    for (const p of [names.desc, names.indent, `${names.n1}/n2/deep job`, names.uni]) {
      ok(normalizeConfig(await jConfig("s", p)) === normalizeConfig(await jConfig("t", p)), `설정 불일치: ${p}`);
    }
    const n1 = await jConfig("t", names.n1);
    ok(!n1.includes("n1-cred"), "원본 폴더 자격증명(n1-cred)이 대상에 복사됨");
    // 폴더 설명 변경 후 동기화 → 대상 자격증명 유지, 원본 자격증명 미복사
    await jSetConfig("s", names.credfold, folder("cred desc changed", { id: "src-cred2", value: dummyValue() }));
    const d2 = await diff("jenkins");
    ok(byKey(d2, K(names.credfold))?.status === "different", "credfold 설명 변경이 different 가 아님");
    const r2 = await sync("jenkins");
    ok(r2.results.some((x) => x.key === K(names.credfold) && x.ok), `credfold 동기화 결과 없음: ${JSON.stringify(r2.results)}`);
    const cf = await jConfig("t", names.credfold);
    ok(cf.includes("<id>tgt-cred</id>"), "대상 고유 폴더 자격증명(tgt-cred)이 사라짐");
    ok(!cf.includes("src-cred"), "원본 폴더 자격증명이 대상에 복사됨");
    ok(cf.includes("cred desc changed"), "credfold 설명이 갱신되지 않음");
    const tgtCredLoaded = await jScript(
      "t",
      `def f=Jenkins.get().getItemByFullName(${JSON.stringify(names.credfold)}); println com.cloudbees.plugins.credentials.CredentialsProvider.lookupCredentials(org.jenkinsci.plugins.plaincredentials.StringCredentials, f, hudson.security.ACL.SYSTEM, []).collect{it.id}`,
    );
    ok(!ns.length, `동기화 직후 재비교에서 다름(나머지 확인은 통과): ${nsMsg}`);
    return { evidence: `ok=${r.ok}, failed=0; 재비교 same; 대상 credfold 자격증명 유지(로드된 id ${tgtCredLoaded.trim()}), 원본 자격증명 미복사` };
  });

  await scenario(4, "Jenkins 충돌(대상만 수정·양쪽 수정) 제외와 keys 덮어쓰기", async () => {
    await jSetConfig("t", names.desc, freestyle("target-only edit"));
    await jSetConfig("t", names.newroot, freestyle("both-target"));
    await jSetConfig("s", names.newroot, freestyle("both-source"));
    const d = await diff("jenkins");
    const a = byKey(d, K(names.desc));
    const b = byKey(d, K(names.newroot));
    ok(a.status === "different" && /대상에서 수정됨/.test(a.conflict ?? ""), `대상만 수정: ${JSON.stringify(a)}`);
    ok(b.status === "different" && /양쪽에서 수정됨/.test(b.conflict ?? ""), `양쪽 수정: ${JSON.stringify(b)}`);
    const r = await sync("jenkins");
    ok(!r.results.some((x) => x.key === a.key || x.key === b.key), "전체 동기화가 충돌 항목을 건드림");
    ok((await jConfig("t", names.desc)).includes("target-only edit"), "대상 수정이 덮어써짐");
    const r2 = await sync("jenkins", 0, "forward", [a.key, b.key]);
    ok(r2.ok === 2, `keys 동기화 결과: ${JSON.stringify(r2)}`);
    ok((await jConfig("t", names.newroot)).includes("both-source"), "keys 동기화로 덮어쓰지 않음");
    const d2 = await diff("jenkins");
    ok(byKey(d2, a.key).status === "same" && byKey(d2, b.key).status === "same", "keys 동기화 후 다름");
    return { evidence: `"${a.conflict}" / "${b.conflict}"; 전체 동기화 제외, keys 2건 덮어씀` };
  });

  await scenario("4b", "기준선 갱신: 양쪽을 같게 바꾼 뒤 원본만 다시 바꾸면 충돌이 아니어야 함", async () => {
    // stale: 처음 same 으로 기준선이 남음 → 양쪽을 똑같이 v2 로 바꿈(same) → 원본만 v3
    await jSetConfig("s", names.stale, freestyle("stale-v2"));
    await jSetConfig("t", names.stale, freestyle("stale-v2"));
    const d1 = await diff("jenkins");
    ok(byKey(d1, K(names.stale)).status === "same", "v2 에서 same 이 아님");
    await jSetConfig("s", names.stale, freestyle("stale-v3"));
    const d2 = await diff("jenkins");
    const it = byKey(d2, K(names.stale));
    ok(it.status === "different", "v3 different 아님");
    ok(!it.conflict, `대상은 그대로인데 충돌로 표시됨: "${it.conflict}" (기준선이 same 확인 때 갱신되지 않음)`);
    return { evidence: "충돌 없음" };
  });

  await scenario(5, "Jenkins 대상에만 있는 job·유형 불일치", async () => {
    await jCreate("t", `${P}-tgtonly`, freestyle("target only"));
    await jCreate("s", `${P}-type`, freestyle("freestyle"));
    await jCreate("t", `${P}-type`, pipeline("echo 'pipe'"));
    const tgtOnlyBefore = await jConfig("t", `${P}-tgtonly`);
    const d = await diff("jenkins");
    const ex = byKey(d, K(`${P}-tgtonly`));
    const ty = byKey(d, K(`${P}-type`));
    ok(ex.status === "extra" && !ex.syncable, `extra: ${JSON.stringify(ex)}`);
    ok(!ty.syncable && /유형이 다름/.test(ty.note ?? ""), `유형 불일치: ${JSON.stringify(ty)}`);
    const r = await sync("jenkins");
    ok(!r.results.some((x) => x.key === ex.key || x.key === ty.key), "전체 동기화가 extra/유형 불일치를 건드림");
    const r2 = await sync("jenkins", 0, "forward", [ty.key, ex.key]);
    ok(r2.total === 0 && r2.skipped === 2, `keys 로 골라도 쓰면 안 됨: ${JSON.stringify(r2)}`);
    ok((await jConfig("t", `${P}-tgtonly`)) === tgtOnlyBefore, "extra job 설정이 바뀜");
    ok((await jClass("t", `${P}-type`)).endsWith("WorkflowJob"), "유형 불일치 job 이 바뀜");
    return { evidence: `extra syncable=false 유지, 유형 불일치 note="${ty.note.slice(0, 40)}…", keys 지정 시 skipped=2` };
  });

  await scenario("5b", "유형 불일치(원본 폴더 ↔ 대상 job)의 하위 job 처리", async () => {
    await jCreate("s", `${P}-ftype`, folder("ftype"));
    await jCreate("s", `${P}-ftype/child`, freestyle("child"));
    await jCreate("t", `${P}-ftype`, freestyle("job not folder"));
    try {
      const d = await diff("jenkins");
      const parent = byKey(d, K(`${P}-ftype`));
      const child = byKey(d, K(`${P}-ftype/child`));
      ok(!parent.syncable, "부모 유형 불일치가 syncable");
      const r = await sync("jenkins", 0, "forward", [child.key]);
      const res = r.results.find((x) => x.key === child.key);
      ok(!child.syncable, `하위 job 이 syncable=true 로 표시됨 → 동기화 시 ${res ? (res.ok ? "성공" : `실패: ${res.message?.slice(0, 120)}`) : "건너뜀"}`);
      return { evidence: "하위 job 도 동기화 불가로 표시" };
    } finally {
      await jDelete("s", `${P}-ftype`);
      await jDelete("t", `${P}-ftype`);
    }
  });

  await scenario(6, "Jenkins 역방향(target → source) 비교·동기화", async () => {
    await jCreate("t", `${P}-rev`, freestyle("made on target"));
    await jSetConfig("t", names.space, freestyle("edited on target"));
    const d = await diff("jenkins", 0, "reverse");
    const rv = byKey(d, K(`${P}-rev`));
    const sp = byKey(d, K(names.space));
    ok(rv.status === "missing" && rv.syncable, `역방향 missing: ${JSON.stringify(rv)}`);
    ok(sp.status === "different", `역방향 different: ${JSON.stringify(sp)}`);
    ok(d.origin.side === "target" && d.dest.side === "source", "역방향 origin/dest 표시 오류");
    // 정방향 전체 동기화는 원본(source)에 쓰지 않는다
    await sync("jenkins");
    ok(!(await jExists("s", `${P}-rev`)), "정방향 동기화가 source 에 job 을 만듦");
    const r = await sync("jenkins", 0, "reverse", [rv.key]);
    ok(r.ok === 1 && (await jExists("s", `${P}-rev`)), `역방향 keys 동기화 실패: ${JSON.stringify(r)}`);
    ok((await jConfig("s", names.space)).includes(`name test ${names.space}`), "keys 밖 항목이 source 에 쓰임");
    // 온프레미스(source)는 읽기 전용 원칙: 역방향 전체 동기화는 서버가 거부하고, 고른 항목만 쓴다
    const full = await api("POST", "/api/sync", { kind: "jenkins", mapping: 0, direction: "reverse" });
    ok(full.status === 400 && /직접 골라/.test(full.json?.error ?? ""), `역방향 전체 동기화 차단 → ${full.status} ${full.text.slice(0, 120)}`);
    const r2 = await sync("jenkins", 0, "reverse", [sp.key]);
    ok(r2.results.some((x) => x.key === sp.key && x.ok), `역방향 선택 동기화에 space 없음: ${JSON.stringify(r2.results)}`);
    ok((await jConfig("s", names.space)).includes("edited on target"), "역방향 선택 동기화가 source 에 쓰지 않음");
    // extra(원본에만 있는 것 = 역방향의 대상에만) 은 그대로
    const histRev = (await apiOk("GET", "/api/history")).find((h) => h.kind === "jenkins" && h.direction === "reverse");
    ok(histRev, "역방향 이력 없음");
    return { evidence: `reverse missing/different 판정, keys 1건·선택 ${r2.ok}건 source 에 씀, 전체 역방향 400, forward 는 source 미변경` };
  });

  await scenario(8, "멀티브랜치 프로젝트(설정만, 하위 재귀 안 함)", async () => {
    const out = await jScript(
      "s",
      `def p = Jenkins.get().createProject(org.jenkinsci.plugins.workflow.multibranch.WorkflowMultiBranchProject, ${JSON.stringify(`${P}-mb`)}); p.description='mb'; p.save(); println p.class.name`,
    );
    ok(/WorkflowMultiBranchProject/.test(out), `멀티브랜치 생성 실패: ${out.slice(0, 200)}`);
    const d = await diff("jenkins");
    const mb = byKey(d, K(`${P}-mb`));
    ok(mb?.status === "missing" && mb.syncable, `mb: ${JSON.stringify(mb)}`);
    ok(!d.items.some((i) => i.key.startsWith(`${K(`${P}-mb`)}/`)), "멀티브랜치 하위를 재귀함");
    const r = await sync("jenkins", 0, "forward", [mb.key]);
    ok(r.ok === 1, `mb 동기화 실패: ${JSON.stringify(r.results)}`);
    ok((await jClass("t", `${P}-mb`)).endsWith("WorkflowMultiBranchProject"), "대상 mb 유형 다름");
    const d2 = await diff("jenkins");
    const after = byKey(d2, mb.key);
    return {
      status: after.status === "same" ? "PASS" : "WARN",
      evidence: `2.346 → 2.580 생성 OK, 재비교 ${after.status}${after.changes[0] ? ` (${after.changes[0].field} "${after.changes[0].from}"→"${after.changes[0].to}")` : ""}; 조직 폴더는 SCM navigator 플러그인이 없어 생략`,
    };
  });

  await scenario(9, "job 이름 특수문자(% # &) 허용 여부", async () => {
    const out = [];
    for (const ch of ["%", "#", "&"]) {
      const r = await jk("s", "POST", `/createItem?name=${encodeURIComponent(`${P}x${ch}y`)}`, freestyle("x"), undefined, [400, 500]);
      out.push(`${ch}:${r.status}`);
    }
    const created = out.filter((s) => /:(200|302)$/.test(s));
    ok(!created.length, `Jenkins 가 허용함 → 별도 검증 필요: ${created.join(",")}`);
    return { evidence: `Jenkins 가 이름 거부(${out.join(" ")}) → 대시보드 경로 처리 대상 아님. 공백·한글·+·' 는 2·3번에서 확인` };
  });

  // ===================== Nexus =====================
  await scenario(10, "Nexus 연결 테스트(정상·틀린 비밀번호)", async () => {
    const good = await apiOk("POST", "/api/tools/test", { tool: "nexus" });
    ok(good.length === 2 && good.every((t) => t.ok), `정상 실패: ${JSON.stringify(good)}`);
    const w = good.map((t) => t.warnings.join(";")).join(" | ");
    ok(/npm-e2e\(npm\)/.test(w), `미지원 형식 경고 없음: ${w}`);
    await putTools("nexus", nexusPairs([{ name: "badpw", source: { url: NX.s.url, user: "admin", token: WRONG }, target: { url: NX.t.url, user: "admin", token: WRONG } }]));
    try {
      const all = await apiOk("POST", "/api/tools/test", { tool: "nexus" });
      const bad = all.filter((t) => t.pair === "badpw");
      ok(bad.every((t) => !t.ok && /401/.test(t.error ?? "")), `틀린 비밀번호: ${JSON.stringify(bad)}`);
      return { evidence: `버전 ${good.map((t) => `${t.side}=${t.version}`).join(",")}; 경고 "${w.slice(0, 90)}…"; 틀린 비번 401` };
    } finally {
      await putTools("nexus", nexusPairs());
    }
  });

  const G = `com/e2e/${RID}`;
  await scenario(11, "Nexus maven2: missing/different/same/extra, 스냅샷 덮어쓰기, 릴리스 409, 메타데이터 순서, 체크섬 제외", async () => {
    const ts = "20261202.120000-1";
    const snapDir = `${G}/app/1.0-SNAPSHOT`;
    const jarS = `${snapDir}/app-1.0-${ts}.jar`;
    const pomS = `${snapDir}/app-1.0-${ts}.pom`;
    const pom = Buffer.from(`<project><modelVersion>4.0.0</modelVersion><groupId>com.e2e.${RID}</groupId><artifactId>app</artifactId><version>1.0-SNAPSHOT</version></project>`);
    const snapMeta = Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?><metadata modelVersion="1.1.0"><groupId>com.e2e.${RID}</groupId><artifactId>app</artifactId><version>1.0-SNAPSHOT</version><versioning><snapshot><timestamp>20261202.120000</timestamp><buildNumber>1</buildNumber></snapshot><lastUpdated>20261202120000</lastUpdated></versioning></metadata>`,
    );
    const relJar = `${G}/lib/1.0/lib-1.0.jar`;
    const relNew = `${G}/lib/1.1/lib-1.1.jar`;
    const relMeta = `${G}/lib/maven-metadata.xml`;
    const libMeta = Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?><metadata><groupId>com.e2e.${RID}</groupId><artifactId>lib</artifactId><versioning><latest>1.1</latest><release>1.1</release><versions><version>1.0</version><version>1.1</version></versions><lastUpdated>20261202120000</lastUpdated></versioning></metadata>`,
    );
    // source
    await nxPut("s", "maven-snapshots", pomS, pom);
    await nxPut("s", "maven-snapshots", jarS, crypto.randomBytes(2048));
    await nxPut("s", "maven-snapshots", `${jarS}.sha1`, Buffer.from("0".repeat(40)));
    await nxPut("s", "maven-snapshots", `${snapDir}/maven-metadata.xml`, snapMeta);
    await nxPut("s", "maven-releases", relJar, crypto.randomBytes(1024));
    await nxPut("s", "maven-releases", relNew, crypto.randomBytes(1024));
    await nxPut("s", "maven-releases", relMeta, libMeta);
    // target: pom 같음, jar 다름, 대상에만 있는 파일, 릴리스 jar 다름
    await nxPut("t", "maven-snapshots", pomS, pom);
    await nxPut("t", "maven-snapshots", jarS, crypto.randomBytes(2048));
    const extraPath = `${snapDir}/app-1.0-20261202.130000-2.jar`;
    await nxPut("t", "maven-snapshots", extraPath, crypto.randomBytes(100));
    await nxPut("t", "maven-releases", relJar, crypto.randomBytes(1024));

    const d = await diff("nexus");
    const st = (repo, p) => byKey(d, assetKey(repo, p));
    const checks = {
      pom: [st("maven-snapshots", pomS)?.status, "same"],
      jar: [st("maven-snapshots", jarS)?.status, "different"],
      meta: [st("maven-snapshots", `${snapDir}/maven-metadata.xml`)?.status, "missing"],
      extra: [st("maven-snapshots", extraPath)?.status, "extra"],
      rel: [st("maven-releases", relJar)?.status, "different"],
      relNew: [st("maven-releases", relNew)?.status, "missing"],
      relMeta: [st("maven-releases", relMeta)?.status, "missing"],
    };
    const bad = Object.entries(checks).filter(([, [a, b]]) => a !== b).map(([k, [a, b]]) => `${k}: 기대 ${b}, 실제 ${a}`);
    ok(!bad.length, `${bad.join(" | ")}`);
    const sidecars = d.items.filter((i) => /\.(md5|sha1|sha256|sha512)$/.test(i.key));
    ok(!sidecars.length, `체크섬 파일이 비교에 나옴: ${sidecars.map((i) => i.key).join(",")}`);
    const relItem = st("maven-releases", relJar);
    const keys = [jarS, `${snapDir}/maven-metadata.xml`].map((p) => assetKey("maven-snapshots", p)).concat([relMeta, relNew, relJar].map((p) => assetKey("maven-releases", p)));
    await setOpts({ syncEnabled: true });
    const r = await sync("nexus", 0, "forward", keys);
    const res = (k) => r.results.find((x) => x.key === k);
    ok(res(assetKey("maven-snapshots", jarS))?.ok, `스냅샷 덮어쓰기 실패: ${JSON.stringify(res(assetKey("maven-snapshots", jarS)))}`);
    const relRes = res(assetKey("maven-releases", relJar));
    ok(relRes && !relRes.ok && /(400|409)/.test(relRes.message) && /Deployment policy/.test(relRes.message), `릴리스 덮어쓰기 차단 메시지: ${JSON.stringify(relRes)}`);
    ok(res(assetKey("maven-releases", relNew))?.ok && res(assetKey("maven-releases", relMeta))?.ok, "릴리스 새 파일/메타데이터 업로드 실패");
    // 메타데이터는 결과 순서상 마지막 그룹
    const order = r.results.map((x) => x.key);
    const lastNonMeta = Math.max(...order.map((k, i) => (/maven-metadata\.xml$/.test(k) ? -1 : i)));
    const firstMeta = Math.min(...order.map((k, i) => (/maven-metadata\.xml$/.test(k) ? i : 1e9)));
    ok(firstMeta > lastNonMeta, `메타데이터가 먼저 올라감: ${order.join(",")}`);
    const served = await nxGet("t", "maven-releases", relMeta);
    ok(served && sha1(served) === sha1(libMeta), "대상이 올린 메타데이터를 그대로 주지 않음");
    const servedSnap = await nxGet("t", "maven-snapshots", `${snapDir}/maven-metadata.xml`);
    const snapMetaSame = servedSnap && sha1(servedSnap) === sha1(snapMeta);
    // 3.98 lastModified 로 실제 기록 순서 확인
    const tAssets = (await nxAssets("t", "maven-releases")).items.filter((a) => a.path.includes(`${RID}/lib/`));
    const lm = (p) => tAssets.find((a) => a.path.replace(/^\//, "") === p)?.lastModified;
    const metaAfter = Date.parse(lm(relMeta)) >= Date.parse(lm(relNew));
    ok(metaAfter, `대상 lastModified 상 메타데이터가 먼저: meta=${lm(relMeta)} jar=${lm(relNew)}`);
    const d2 = await diff("nexus");
    ok(byKey(d2, assetKey("maven-snapshots", jarS)).status === "same", "스냅샷 재비교 다름");
    ok(byKey(d2, assetKey("maven-snapshots", extraPath)).status === "extra" && (await nxGet("t", "maven-snapshots", extraPath)), "대상에만 있는 파일이 사라짐");
    metrics.releaseBlockedMsg = relRes.message.slice(0, 160);
    return {
      evidence: `상태 7종 일치, .sha1 제외, 스냅샷 덮어씀, 릴리스 "${relRes.message.slice(0, 70)}…", 메타데이터 마지막(결과 순서·lastModified), 스냅샷 메타 그대로 제공=${snapMetaSame}, 릴리스 conflict=${relItem.conflict ?? "없음"}`,
    };
  });

  await scenario(12, `Nexus raw: 특수 경로·중첩·${BIG_MB}MB 스트리밍·빈 파일·gzip 파일`, async () => {
    const base = `e2e/${RID}`;
    const big = crypto.randomBytes(BIG_MB * 1024 * 1024);
    const gz = zlib.gzipSync(Buffer.from("hello gzip ".repeat(1000)));
    const files = {
      [`${base}/dir a/file b.txt`]: Buffer.from("space"),
      [`${base}/한글/파일 이름.txt`]: Buffer.from("unicode"),
      [`${base}/hash#name.txt`]: Buffer.from("hash"),
      [`${base}/pct%20name.txt`]: Buffer.from("percent"),
      [`${base}/plus+amp&name.txt`]: Buffer.from("plus amp"),
      [`${base}/nested/d1/d2/d3/deep.txt`]: Buffer.from("deep"),
      [`${base}/big.bin`]: big,
      [`${base}/empty.txt`]: Buffer.alloc(0),
      [`${base}/archive.tar.gz`]: gz,
      [`${base}/plain.gz`]: gz,
    };
    const uploadErr = [];
    for (const [p, b] of Object.entries(files)) {
      try {
        await nxPut("s", "raw-e2e", p, b);
      } catch (e) {
        uploadErr.push(`${p}: ${e.message.slice(0, 80)}`);
        delete files[p];
      }
    }
    await nxPut("s", "raw-e2e", `${base}/same.txt`, Buffer.from("same"));
    await nxPut("t", "raw-e2e", `${base}/same.txt`, Buffer.from("same"));
    await nxPut("s", "raw-e2e", `${base}/diff.txt`, Buffer.from("source"));
    await nxPut("t", "raw-e2e", `${base}/diff.txt`, Buffer.from("target"));
    await nxPut("t", "raw-e2e", `${base}/tgt-only.txt`, Buffer.from("extra"));
    const d = await diff("nexus");
    const missing = Object.keys(files).filter((p) => byKey(d, assetKey("raw-e2e", p))?.status !== "missing");
    ok(!missing.length, `missing 으로 안 나온 경로: ${missing.join(", ")} / 목록: ${d.items.filter((i) => i.key.includes(RID) && i.scope === "raw-e2e").map((i) => i.title).join(" ; ")}`);
    ok(byKey(d, assetKey("raw-e2e", `${base}/same.txt`))?.status === "same", "same.txt");
    const df = byKey(d, assetKey("raw-e2e", `${base}/diff.txt`));
    ok(df?.status === "different" && df.conflict?.startsWith("기준선 없음"), `diff.txt(기준선 없는 다름 = 충돌): ${JSON.stringify(df)}`);
    ok(byKey(d, assetKey("raw-e2e", `${base}/tgt-only.txt`))?.status === "extra", "tgt-only extra");
    const t0 = Date.now();
    const r = await sync("nexus");
    const syncSecs = (Date.now() - t0) / 1000;
    const failed = r.results.filter((x) => !x.ok && x.key.includes(RID) && x.key.includes("raw-e2e"));
    ok(!failed.length, `실패: ${failed.map((x) => `${x.title}: ${x.message?.slice(0, 120)}`).join(" | ")}`);
    const mismatch = [];
    for (const [p, b] of Object.entries(files)) {
      const got = await nxGet("t", "raw-e2e", p);
      if (!got || sha1(got) !== sha1(b)) mismatch.push(`${p}(${got ? got.length : "없음"}B vs ${b.length}B)`);
    }
    ok(!mismatch.length, `대상 내용 불일치: ${mismatch.join(", ")}`);
    ok((await nxGet("t", "raw-e2e", `${base}/diff.txt`)).toString() === "target", "기준선 없는 diff.txt 를 전체 동기화가 덮어씀");
    const rk = await sync("nexus", 0, "forward", [df.key]);
    ok(rk.ok === 1 && (await nxGet("t", "raw-e2e", `${base}/diff.txt`)).toString() === "source", `diff.txt 선택 동기화 실패: ${JSON.stringify(rk.results)}`);
    ok(await nxGet("t", "raw-e2e", `${base}/tgt-only.txt`), "대상에만 있는 파일 삭제됨");
    const d2 = await diff("nexus");
    const left = d2.items.filter((i) => i.scope === "raw-e2e" && i.key.includes(RID) && !["same", "extra"].includes(i.status));
    ok(!left.length, `재비교 남은 차이: ${left.map((i) => i.title).join(",")}`);
    metrics.bigSyncSecs = syncSecs;
    return { evidence: `${Object.keys(files).length}개 경로 업로드·sha1 일치(${BIG_MB}MB 포함, 동기화 ${syncSecs.toFixed(1)}s)${uploadErr.length ? `; 원본 업로드 불가: ${uploadErr.join(" | ")}` : ""}` };
  });

  await scenario(13, "Nexus 대상 저장소 없음·형식 다름·저장소 필터·필터에 없는 저장소", async () => {
    await nxPut("s", "raw-srconly", `e2e/${RID}/a.txt`, Buffer.from("a"));
    await nxPut("s", "fmt-x", `e2e/${RID}/b.txt`, Buffer.from("b"));
    const d = await diff("nexus");
    const a = byKey(d, assetKey("raw-srconly", `e2e/${RID}/a.txt`));
    const b = byKey(d, assetKey("fmt-x", `e2e/${RID}/b.txt`));
    // 시나리오 12의 전체 동기화가 저장소 정의(설정 항목)로 raw-srconly 를 대상에 만들었으면 파일은 쓸 수 있다
    const created = byKey(d, "config:repo/raw-srconly")?.status === "same";
    ok(a && (created ? a.syncable : !a.syncable && /저장소 없음/.test(a.note ?? "")), `srconly: ${JSON.stringify(a)}`);
    ok(b && !b.syncable && /유형이 다름/.test(b.note ?? ""), `fmt-x: ${JSON.stringify(b)}`);
    const scopes = new Set(d.items.filter((i) => i.scope !== "(설정)").map((i) => i.scope));
    const outside = [...scopes].filter((s) => !NEXUS_REPOS.includes(s));
    ok(!outside.length, `필터 밖 저장소가 나옴: ${outside.join(",")}`);
    const r = await sync("nexus", 0, "forward", [a.key, b.key]);
    ok(r.total === (created ? 1 : 0) && r.skipped === (created ? 1 : 2), `동기화 불가 항목이 쓰임: ${JSON.stringify(r)}`);
    await putTools("nexus", nexusPairs([{ ...nexusPairs()[0], name: "unknown", repositories: ["nope-repo"] }, { ...nexusPairs()[0], name: "proxyonly", repositories: ["maven-central"] }]));
    try {
      const u = await api("GET", "/api/diff?kind=nexus&mapping=1&direction=forward");
      // 원본에 없는 저장소는 비교 전체를 막지 않고 저장소 안내 항목으로 나온다(역방향 비교가 막히지 않게)
      const uItem = u.json?.items?.find((i) => i.key === "repo:nope-repo");
      ok(u.status === 200 && uItem && !uItem.syncable && /원본.*저장소 없음/.test(uItem.note), `없는 저장소 → ${u.status} ${u.text.slice(0, 200)}`);
      const px = await api("GET", "/api/diff?kind=nexus&mapping=2&direction=forward");
      const pItem = px.json?.items?.find((i) => i.key === "repo:maven-central");
      ok(px.status === 200 && pItem && /hosted 저장소가 아님/.test(pItem.note), `proxy 필터 → ${px.status} ${px.text.slice(0, 200)}`);
      return { evidence: `srconly note="${a.note}", fmt-x note="${b.note}", 필터 밖 0건, 없는 저장소 note="${uItem.note}", proxy note="${pItem.note}"` };
    } finally {
      await putTools("nexus", nexusPairs());
    }
  });

  await scenario(14, "Nexus npm 패키지(.tgz) 동기화", async () => {
    const name = `e2e-pkg-${RID}`;
    await npmPublish("s", "npm-e2e", name, "1.0.0");
    const d = await diff("nexus");
    const npm = d.items.filter((i) => i.scope === "npm-e2e" && i.title.includes(name));
    ok(npm.length > 0 && npm.every((i) => i.title.endsWith(".tgz")), `npm 은 .tgz 만 비교해야 함: ${npm.map((i) => i.title).join(", ")}`);
    ok(npm.every((i) => i.syncable), `npm: ${JSON.stringify(npm)}`);
    const r = await sync("nexus", 0, "forward", npm.map((i) => i.key));
    ok(r.ok === npm.length && r.failed === 0, `npm 업로드 실패: ${JSON.stringify(r.results)}`);
    return { evidence: `npm 자산 ${npm.length}건(${npm.map((i) => i.title).join(", ")}) components API로 업로드·체크섬 확인` };
  });

  await scenario("16b", "Nexus 역방향: 저장소 필터에 source 에만 있는 저장소가 있을 때", async () => {
    // 기본 쌍(main)은 source 전용 raw-srconly 를 포함한다. 정방향은 "대상에 저장소 없음"으로 표시되는데 역방향은?
    const r = await api("GET", "/api/diff?kind=nexus&mapping=0&direction=reverse");
    ok(r.status === 200, `역방향 비교 전체가 실패함: ${r.status} ${r.json?.error ?? r.text.slice(0, 150)} (정방향은 같은 설정으로 정상 → 한 저장소 때문에 롤백 비교 전체가 막힘)`);
    return { evidence: `200, raw-srconly 항목 ${r.json.items.filter((i) => i.scope === "raw-srconly").length}건` };
  });

  await scenario(16, "Nexus 역방향(target → source)", async () => {
    // 16b 의 문제를 피하려고 source 전용 저장소를 뺀 필터로 돌린다
    await putTools("nexus", nexusPairs([], NEXUS_REPOS.filter((r) => r !== "raw-srconly")));
    try {
      return await reverseNexus();
    } finally {
      await putTools("nexus", nexusPairs());
    }
  });
  async function reverseNexus() {
    const p = `e2e/${RID}/rev/only-tgt.txt`;
    await nxPut("t", "raw-e2e", p, Buffer.from("from target"));
    const d = await diff("nexus", 0, "reverse");
    const it = byKey(d, assetKey("raw-e2e", p));
    ok(it?.status === "missing" && it.syncable && !it.conflict, `역방향: ${JSON.stringify(it)}`);
    await sync("nexus");
    ok(!(await nxGet("s", "raw-e2e", p)), "정방향 동기화가 source 에 씀");
    const r = await sync("nexus", 0, "reverse", [it.key]);
    ok(r.ok === 1, `역방향 keys: ${JSON.stringify(r.results)}`);
    ok((await nxGet("s", "raw-e2e", p))?.toString() === "from target", "source 에 안 써짐");
    // 대상(3.98)에서만 lastModified 가 있으므로 역방향 different 의 시각 충돌 판정도 확인
    await nxPut("t", "raw-e2e", `e2e/${RID}/same.txt`, Buffer.from("changed on target"));
    const d2 = await diff("nexus", 0, "reverse");
    const s2 = byKey(d2, assetKey("raw-e2e", `e2e/${RID}/same.txt`));
    ok(s2.status === "different" && !s2.conflict, `역방향 원본만 바뀐 항목이 충돌: ${JSON.stringify(s2)}`);
    return { evidence: "reverse missing → keys 동기화로 source 에 기록, forward 는 source 미변경, 역방향 원본(3.98)만 바뀐 항목은 충돌 아님" };
  }

  // ===================== 공통 =====================
  await scenario(18, "구역 격리: Nexus 대용량 쓰기 중 Jenkins 가 기다리지 않고, 같은 대상은 차례로", async () => {
    await setOpts({ syncEnabled: true });
    const base = `e2e/${RID}/conc`;
    // Jenkins 실행(수 초)보다 확실히 길게: 16MB × 8
    await mapLimit([...Array(8).keys()], 4, (i) => nxPut("s", "raw-e2e", `${base}/big${i}.bin`, crypto.randomBytes(16 * 1024 * 1024)));
    for (let i = 0; i < 5; i++) await jCreate("s", `${P}-conc${i}`, freestyle(`conc ${i}`));
    const seen = [];
    let polling = true;
    const poller = (async () => {
      while (polling) {
        const s = (await api("GET", "/api/status")).json;
        seen.push({ lanes: (s.runs ?? []).map((r) => r.lane), nexusQueued: s.lanes?.nexus?.queued ?? 0, phases: (s.runs ?? []).map((r) => r.phase) });
        await sleep(100);
      }
    })();
    const t0 = Date.now();
    const done = {};
    // 같은 Nexus 대상에 두 번(두 번째는 차례 대기), Jenkins 한 번을 한꺼번에 보낸다
    const [a, a2, b] = await Promise.all([
      sync("nexus").then((r) => ((done.nexus = Date.now() - t0), r)),
      sync("nexus").then((r) => ((done.nexus2 = Date.now() - t0), r)),
      sync("jenkins").then((r) => ((done.jenkins = Date.now() - t0), r)),
    ]);
    polling = false;
    await poller;
    const both = seen.some((s) => s.lanes.includes("nexus") && s.lanes.includes("jenkins"));
    const nexusAtOnce = Math.max(...seen.map((s) => s.lanes.filter((l) => l === "nexus").length));
    const maxQueued = Math.max(...seen.map((s) => s.nexusQueued));
    ok(both, `Jenkins·Nexus 가 동시에 관측되지 않음(구역 격리 실패): ${JSON.stringify(seen.slice(0, 5))}`);
    ok(nexusAtOnce === 1 && maxQueued >= 1, `같은 Nexus 대상은 차례로여야 함: 동시 ${nexusAtOnce}, 대기 최대 ${maxQueued}`);
    ok(done.jenkins < done.nexus2, `Jenkins 가 Nexus 뒤에 끝남(기다림 의심): ${JSON.stringify(done)}`);
    const mine = (x) => x.key.includes(`${RID}/conc`) || x.key.includes(`${P}-conc`);
    ok(a.results.filter(mine).length === 8 && b.results.filter(mine).length === 5, `결과 건수: nexus ${a.results.filter(mine).length}, jenkins ${b.results.filter(mine).length}`);
    ok([...a.results, ...b.results].filter(mine).every((x) => x.ok), `실패: ${JSON.stringify([...a.results, ...b.results].filter((x) => mine(x) && !x.ok))}`);
    ok(a2.results.filter(mine).length === 0, `두 번째 Nexus 실행이 이미 쓴 파일을 다시 씀: ${a2.results.filter(mine).length}`);
    metrics.isolation = done;
    const phases = [...new Set(seen.flatMap((s) => s.phases))];
    return { evidence: `완료(ms) jenkins=${done.jenkins} nexus=${done.nexus} nexus2=${done.nexus2}, 동시 관측 O, 같은 대상 동시 ${nexusAtOnce}·대기 최대 ${maxQueued}, 단계 ${phases.join("/")}` };
  });

  await scenario(22, "실행당 상한·도중 중단: 상한만큼 쓰고 나머지는 다음 실행, 비교·쓰기 도중 스위치를 끄면 남은 항목 중단", async () => {
    const cap = Number(process.env.EXPECT_NEXUS_MAX ?? 300);
    const n = cap * 2 + 60;
    const base = `e2e/${RID}/cap`;
    await mapLimit([...Array(n).keys()], 8, (i) => nxPut("s", "raw-e2e", `${base}/f${i}.txt`, Buffer.from(`cap ${i}`)));
    await setOpts({ syncEnabled: true });
    const mine = (x) => x.key.includes(`${RID}/cap/`);
    const r1 = await sync("nexus");
    const w1 = r1.results.filter((x) => mine(x) && x.ok).length;
    ok(w1 <= cap && r1.remaining > 0, `상한 적용 안 됨: 쓴 ${w1}, remaining ${r1.remaining}`);
    // 다음 실행을 시작하고 1초 뒤 끈다(쓰기 단계 도중)
    const p2 = sync("nexus");
    await sleep(1000);
    await setOpts({ syncEnabled: false });
    const r2 = await p2;
    const stopped = r2.results.filter((x) => mine(x) && x.action === "중단").length;
    const w2 = r2.results.filter((x) => mine(x) && x.ok).length;
    // 쓰기 전(비교 도중)에 끊겼으면 항목 없이 "비교" 한 건이 중단으로 남는다
    const inCompare = r2.results.length === 1 && r2.results[0].key === "compare" && r2.results[0].action === "중단";
    ok((inCompare || (stopped > 0 && (r2.stopped ?? 0) === stopped)) && r2.failed === r2.results.filter((x) => !x.ok && x.action !== "중단").length, `스위치를 꺼도 멈추지 않음(비교 중 중단 ${inCompare}): 쓴 ${w2}, 중단 ${stopped}, stopped=${r2.stopped}, failed=${r2.failed}`);
    await setOpts({ syncEnabled: true });
    // 남은 것을 이어 쓴다(실행당 상한 때문에 여러 번)
    let runs = 0;
    let wRest = 0;
    for (; runs < 5; runs++) {
      const r = await sync("nexus");
      wRest += r.results.filter((x) => mine(x) && x.ok).length;
      if (!r.remaining) break;
    }
    const d = await diff("nexus");
    const left = d.items.filter((i) => i.key.includes(`${RID}/cap/`) && i.status !== "same");
    ok(!left.length, `이어 쓴 뒤에도 남은 차이: ${left.length}`);
    ok(w1 + w2 + wRest === n, `쓴 건수 합계 ${w1}+${w2}+${wRest} ≠ ${n}`);
    return { evidence: `1차 ${w1}건(남음 ${r1.remaining}), 2차 1초 뒤 끔 → 쓴 ${w2}·중단 ${stopped}, 이어서 ${runs + 1}회 ${wRest}건 → 차이 0` };
  });

  await scenario(17, "자동 동기화(1분) Jenkins·Nexus, 충돌 제외(스케줄러 첫 실행 뒤 생긴 기준선 포함), 끄면 멈춤", async () => {
    await setOpts({ syncEnabled: true });
    const waitAuto = async (since, kinds, maxMs) => {
      const t = Date.now();
      let autos = [];
      while (Date.now() - t < maxMs) {
        await sleep(10_000);
        autos = (await apiOk("GET", "/api/history")).filter((x) => x.trigger === "auto" && Date.parse(x.at) > since);
        if (kinds.every((k) => autos.some((x) => x.kind === k))) break;
      }
      return autos;
    };
    try {
      // 1회차: 기존 기준선이 있는 충돌(desc) + 새 job·파일
      await jSetConfig("t", names.desc, freestyle("target edit before auto"));
      await jCreate("s", `${P}-auto`, freestyle("auto"));
      await nxPut("s", "raw-e2e", `e2e/${RID}/auto.txt`, Buffer.from("auto"));
      const pre = await diff("jenkins");
      ok(/대상에서 수정됨/.test(byKey(pre, K(names.desc)).conflict ?? ""), "자동 동기화 전 desc 가 충돌이 아님");
      const t0 = Date.now();
      await setOpts({ intervalMinutes: 1, autoTools: ["jenkins", "nexus"] });
      const first = await waitAuto(t0, ["jenkins", "nexus"], 200_000);
      const secs = ((Date.now() - t0) / 1000).toFixed(0);
      ok(first.some((x) => x.kind === "jenkins") && first.some((x) => x.kind === "nexus"), `자동 이력 없음(${secs}s): ${JSON.stringify(first.map((x) => x.kind))}`);
      ok(first.every((x) => x.direction === "forward"), "자동 동기화 방향이 forward 가 아님");
      ok(await jExists("t", `${P}-auto`), "자동 동기화로 job 이 안 만들어짐");
      ok((await nxGet("t", "raw-e2e", `e2e/${RID}/auto.txt`))?.toString() === "auto", "자동 동기화로 파일이 안 올라감");
      ok((await jConfig("t", names.desc)).includes("target edit before auto"), "1회차: 자동 동기화가 충돌 항목(desc)을 덮어씀");
      const rewrites = first.flatMap((x) => x.results).filter((r) => r.ok).map((r) => r.title);

      // 2회차: 스케줄러가 한 번 돈 뒤에 새로 생긴 기준선의 충돌
      await jCreate("s", `${P}-autoc`, freestyle("autoc"));
      await jCreate("t", `${P}-autoc`, freestyle("autoc"));
      await diff("jenkins"); // 기준선 생성(same)
      await jSetConfig("t", `${P}-autoc`, freestyle("target edit after first auto"));
      const pre2 = await diff("jenkins");
      ok(/대상에서 수정됨/.test(byKey(pre2, K(`${P}-autoc`)).conflict ?? ""), "autoc 가 충돌이 아님");
      await jCreate("s", `${P}-auto2`, freestyle("auto2"));
      const t1 = Date.now();
      const second = await waitAuto(t1, ["jenkins"], 150_000);
      ok(second.some((x) => x.kind === "jenkins"), "2회차 자동 실행 없음");
      ok(await jExists("t", `${P}-auto2`), "2회차 job 미생성");
      const kept = (await jConfig("t", `${P}-autoc`)).includes("target edit after first auto");
      ok(
        kept,
        `2회차: 화면 비교로는 "대상에서 수정됨" 인 항목을 자동 동기화가 덮어씀(결과: ${second.flatMap((x) => x.results).map((r) => `${r.title}:${r.action}`).join(", ")}). 스케줄러 쪽 기준선 캐시가 갱신되지 않음`,
      );

      // 끄면 멈춤
      await setOpts({ syncEnabled: false });
      await jCreate("s", `${P}-auto3`, freestyle("auto3"));
      await sleep(100_000);
      ok(!(await jExists("t", `${P}-auto3`)), "스위치를 끈 뒤에도 자동 동기화됨");
      return { evidence: `${secs}s 안에 auto 이력(jenkins·nexus), 1·2회차 충돌 유지, 끈 뒤 100s 미실행; 1회차 쓴 항목: ${rewrites.join(", ")}` };
    } finally {
      await setOpts({ syncEnabled: false, intervalMinutes: 0, autoTools: [] });
    }
  });

  await scenario(19, "설정 검증(이름 중복·| ·URL/계정 변경 시 토큰 필요·빈 토큰 유지)", async () => {
    const pairs = jenkinsPairs();
    const dup = await putTools("jenkins", [...pairs, { ...pairs[0] }]);
    ok(dup.status === 400 && /겹칩니다/.test(dup.json?.error), `중복 → ${dup.status} ${dup.text}`);
    const pipe = await putTools("jenkins", [{ ...pairs[0], name: "a|b" }]);
    ok(pipe.status === 400, `| → ${pipe.status}`);
    const noTok = (s) => ({ url: s.url, user: s.user, token: "" });
    const urlChange = await putTools("jenkins", [{ name: "dev", source: { ...noTok(J.s), url: J.s.url + "x" }, target: noTok(J.t) }]);
    ok(urlChange.status === 400 && /다시 입력/.test(urlChange.json?.error), `URL 변경 → ${urlChange.status} ${urlChange.text}`);
    const userChange = await putTools("jenkins", [{ name: "dev", source: { ...noTok(J.s), user: "other" }, target: noTok(J.t) }]);
    ok(userChange.status === 400, `계정 변경 → ${userChange.status}`);
    const badUrl = await putTools("jenkins", [{ name: "dev", source: { ...noTok(J.s), url: "ftp://x" }, target: noTok(J.t) }]);
    ok(badUrl.status === 400, `ftp URL → ${badUrl.status}`);
    const newNoTok = await putTools("jenkins", [...pairs, { name: "fresh", source: noTok(J.s), target: noTok(J.t) }]);
    ok(newNoTok.status === 400, `새 쌍 토큰 없음 → ${newNoTok.status}`);
    const keep = await putTools("jenkins", [{ name: "dev", source: noTok(J.s), target: noTok(J.t) }]);
    ok(keep.status === 200, `빈 토큰 유지 저장 → ${keep.status} ${keep.text}`);
    const hint = keep.json.jenkins[0].source.tokenHint;
    // 도구 토큰은 끝자리도 내려주지 않는다
    ok(hint === "" && keep.json.jenkins[0].source.tokenSet, `토큰 힌트 이상: "${hint}"`);
    const t = await apiOk("POST", "/api/tools/test", { tool: "jenkins" });
    ok(t.every((x) => x.ok), "빈 토큰 저장 후 연결 실패(토큰 유실)");
    const badTool = await api("PUT", "/api/tools", { tool: "x", pairs: [] });
    ok(badTool.status === 400, `잘못된 tool → ${badTool.status}`);
    const badMap = await api("GET", "/api/diff?kind=jenkins&mapping=7&direction=forward");
    ok(badMap.status === 400, `없는 연결 번호 → ${badMap.status}`);
    const badOpt = await api("PATCH", "/api/settings", { autoTools: ["gitlab"] });
    ok(badOpt.status === 400, `autoTools 잘못된 값 → ${badOpt.status}`);
    return { evidence: "중복·|·URL/계정 변경·ftp·새 쌍 토큰 없음·잘못된 tool/연결/autoTools 모두 400, 빈 토큰은 유지(연결 OK)" };
  });

  await scenario(20, "보안(Host·Origin·Sec-Fetch-Site·Content-Type, 비밀값 노출)", async () => {
    const host = await rawRequest({ path: "/api/settings", headers: { Host: "evil.example.com:3100" } });
    ok(host.status === 403, `Host → ${host.status}`);
    const origin = await rawRequest({ path: "/api/status", headers: { Host: "127.0.0.1:3100", Origin: "http://evil.example.com" } });
    ok(origin.status === 403, `Origin → ${origin.status}`);
    const site = await rawRequest({ path: "/api/status", headers: { Host: "127.0.0.1:3100", "Sec-Fetch-Site": "cross-site" } });
    ok(site.status === 403, `Sec-Fetch-Site → ${site.status}`);
    const body = JSON.stringify({ kind: "jenkins", mapping: 0, direction: "forward" });
    const ctype = await rawRequest({ method: "POST", path: "/api/sync", headers: { Host: "127.0.0.1:3100", "Content-Type": "text/plain" }, body });
    ok(ctype.status === 403, `text/plain → ${ctype.status}`);
    const toolsPut = await rawRequest({ method: "PUT", path: "/api/tools", headers: { Host: "evil.example.com", "Content-Type": "application/json" }, body: "{}" });
    ok(toolsPut.status === 403, `tools PUT Host → ${toolsPut.status}`);
    // 노출 검사: 이번 실행의 모든 응답 + 설정·이력 + dev 서버 로그
    responses.push((await api("GET", "/api/settings")).text, (await api("GET", "/api/history")).text);
    const leaks = [];
    responses.forEach((t, i) => SECRETS.forEach((s, j) => t.includes(s) && leaks.push(`응답#${i} 비밀#${j}`)));
    let logNote = "DEV_LOG 미지정";
    if (process.env.DEV_LOG && fs.existsSync(process.env.DEV_LOG)) {
      const log = fs.readFileSync(process.env.DEV_LOG, "utf8");
      SECRETS.forEach((s, j) => log.includes(s) && leaks.push(`dev 로그 비밀#${j}`));
      // Basic 헤더 형태로도 확인
      [J.s, J.t, NX.s, NX.t].forEach((e, j) => log.includes(Buffer.from(`${e.user}:${e.token}`).toString("base64")) && leaks.push(`dev 로그 Basic#${j}`));
      logNote = `dev 로그 ${log.length}B 검사`;
    }
    ok(!leaks.length, `비밀값 노출: ${leaks.join(", ")}`);
    return { evidence: `Host/Origin/Sec-Fetch-Site/text-plain 403; 응답 ${responses.length}건·${logNote}에서 비밀값 0건` };
  });

  await scenario(15, `Nexus 규모: raw 저장소 ${SCALE_N}건 비교 시간·sameOmitted·페이지 크기`, async () => {
    const files = [...Array(SCALE_N).keys()].map((i) => `scale/d${i % 50}/f${i}.txt`);
    const t0 = Date.now();
    for (const side of ["s", "t"]) await mapLimit(files, 16, (p) => nxPut(side, "raw-scale", p, Buffer.from(`content ${p}`)));
    const upSecs = (Date.now() - t0) / 1000;
    const pg = {};
    for (const side of ["s", "t"]) {
      const a = await nxAssets(side, "raw-scale", { firstPageOnly: true });
      pg[side] = a.firstPage;
    }
    await putTools("nexus", nexusPairs([{ ...nexusPairs()[0], name: "scale", repositories: ["raw-scale"] }]));
    try {
      const t1 = Date.now();
      const r = await api("GET", "/api/diff?kind=nexus&mapping=1&direction=forward");
      const diffSecs = (Date.now() - t1) / 1000;
      ok(r.status === 200, `diff → ${r.status} ${r.text.slice(0, 200)}`);
      ok(r.json.summary.same >= SCALE_N, `same ${r.json.summary.same} < ${SCALE_N}`);
      ok(r.json.sameOmitted === true, "sameOmitted 아님");
      ok(r.json.items.length < 50, `items ${r.json.items.length}건`);
      const t2 = Date.now();
      const sides = {};
      for (const side of ["s", "t"]) {
        const ts = Date.now();
        const a = await nxAssets(side, "raw-scale");
        sides[side] = { n: a.items.length, pages: a.pages, secs: (Date.now() - ts) / 1000 };
      }
      metrics.scale = { n: SCALE_N, uploadSecs: upSecs, diffSecs, respBytes: r.text.length, pageSize: pg, listing: sides, listSecs: (Date.now() - t2) / 1000 };
      return {
        evidence: `diff ${diffSecs.toFixed(1)}s, same=${r.json.summary.same}, sameOmitted=true, 응답 ${r.text.length}B; 페이지 크기 3.18=${pg.s} 3.98=${pg.t}; 목록 3.18 ${sides.s.pages}p/${sides.s.secs.toFixed(1)}s, 3.98 ${sides.t.pages}p/${sides.t.secs.toFixed(1)}s`,
      };
    } finally {
      await putTools("nexus", nexusPairs());
    }
  });

  // ---------- 선택 동기화·진행 표시·중단 (GitLab 소스에서 겪은 정체 유형) ----------
  await scenario(23, "Nexus 선택 동기화: 저장소 전체 목록 없이 고른 파일만 찾아 씀(raw·maven2), 다시 고르면 건너뜀", async () => {
    await putTools("nexus", nexusPairs([], [...NEXUS_REPOS, "raw-scale"]));
    try {
      await setOpts({ syncEnabled: true });
      const rawPath = `e2e/${RID}/sel/one.txt`;
      const mvnPath = `e2e/${RID}/sel/art/1.0/art-1.0.jar`;
      await nxPut("s", "raw-scale", rawPath, Buffer.from(`sel ${RID}`));
      await nxPut("s", "maven-releases", mvnPath, crypto.randomBytes(2048));
      const keys = [`asset:raw-scale/${rawPath}`, `asset:maven-releases/${mvnPath}`];
      // 검색 색인 반영을 기다린다(3.18은 비동기 색인)
      await sleep(3000);
      const t0 = Date.now();
      const r = await sync("nexus", 0, "forward", keys);
      const ms = Date.now() - t0;
      ok(r.ok === 2 && r.failed === 0, `쓰기 실패: ${JSON.stringify(r.results.map((x) => [x.key, x.action, x.message]))}`);
      ok((await nxGet("t", "raw-scale", rawPath))?.toString() === `sel ${RID}`, "대상 raw 파일 내용 다름");
      ok(!!(await nxGet("t", "maven-releases", mvnPath)), "대상 maven 파일 없음");
      const again = await sync("nexus", 0, "forward", keys);
      ok(again.total === 0 && again.skipped === 2, `다시 고르면 건너뛰어야 함: total=${again.total} skipped=${again.skipped}`);
      const scaleDiff = metrics.scale?.diffSecs;
      if (scaleDiff) ok(ms < scaleDiff * 1000, `선택 동기화 ${ms}ms 가 전체 비교 ${scaleDiff}s 보다 느림`);
      return { evidence: `2건 선택 동기화 ${ms}ms(raw-scale ${SCALE_N}건 전체 비교 ${scaleDiff ?? "?"}s), 재실행 skipped=2` };
    } finally {
      await putTools("nexus", nexusPairs());
    }
  });

  await scenario(24, "Nexus 큰 파일: 전송 진행(MB)·현재 항목이 상태에 보이고, 스위치를 끄면 전송 중인 파일도 바로 끊김", async () => {
    const mb = Number(process.env.STOP_MB ?? 600);
    const p = `e2e/${RID}/stop/huge.bin`;
    await nxPut("s", "raw-e2e", p, crypto.randomBytes(mb * 1024 * 1024));
    await setOpts({ syncEnabled: true });
    const key = `asset:raw-e2e/${p}`;
    const run = sync("nexus", 0, "forward", [key]).then((x) => x, (e) => ({ error: String(e) }));
    let seen;
    const until = Date.now() + 60_000;
    while (Date.now() < until && !seen) {
      const st = (await apiOk("GET", "/api/status")).runs.find((x) => x.kind === "nexus" && x.phase === "write");
      if (st?.transfer && /MB 전송/.test(st.transfer) && st.current === key) seen = st;
      else await sleep(150);
    }
    ok(seen, "전송 진행(transfer·current)이 상태에 보이지 않음");
    const t0 = Date.now();
    await setOpts({ syncEnabled: false });
    const r = await run;
    const stopMs = Date.now() - t0;
    await setOpts({ syncEnabled: true });
    ok(!r.error, `실행 오류: ${r.error}`);
    const res = r.results?.find((x) => x.key === key);
    ok(res?.action === "중단" && r.failed === 0, `중단으로 끝나야 함: ${JSON.stringify(res)} failed=${r.failed}`);
    ok(stopMs < 10_000, `끈 뒤 ${stopMs}ms 만에 끝남(전송을 끝까지 기다림)`);
    // 다시 실행하면 이어서 씀
    const again = await sync("nexus", 0, "forward", [key]);
    ok(again.ok === 1, `다시 실행 실패: ${JSON.stringify(again.results)}`);
    return { evidence: `${mb}MB 전송 중 "${seen.detail} · ${seen.transfer}" 표시, 끈 뒤 ${stopMs}ms 만에 중단, 다시 실행 성공` };
  });

  await scenario(25, "Jenkins 선택 동기화: 없는 폴더 안 job 하나만 → 폴더 함께 생성·기준선 기록(다음 비교에 충돌 없음)", async () => {
    const dir = `e2e${RID}-sel`;
    const job = `${dir}/inner job`;
    await jCreate("s", dir, folder("sel folder"));
    await jCreate("s", job, freestyle("sel job"));
    await setOpts({ syncEnabled: true });
    const t0 = Date.now();
    const r = await sync("jenkins", 0, "forward", [`job:${job}`]);
    const ms = Date.now() - t0;
    ok(r.ok === 1 && r.failed === 0, `쓰기 실패: ${JSON.stringify(r.results)}`);
    ok(await jExists("t", job), "대상에 job 없음");
    const d = await diff("jenkins");
    const f = byKey(d, `job:${dir}`);
    const j = byKey(d, `job:${job}`);
    ok(f && f.status === "same" && !f.conflict, `폴더 항목: ${JSON.stringify(f && { status: f.status, conflict: f.conflict, changes: f.changes })}`);
    ok(j && j.status === "same", `job 항목: ${JSON.stringify(j && { status: j.status, conflict: j.conflict })}`);
    return { evidence: `선택 1건 ${ms}ms, 폴더 자동 생성 후 재비교 폴더·job 모두 same(충돌 없음)` };
  });

  await scenario(26, "기준선 잡기 뒤 /api/status lastWrite 가 올라 화면이 저장된 옛 비교를 다시 비교함", async () => {
    const before = (await apiOk("GET", "/api/status")).lastWrite?.jenkins ?? "";
    await sleep(20);
    await apiOk("POST", "/api/tools/baseline", { kind: "jenkins", mapping: 0, direction: "forward", pair: "dev" });
    const after = (await apiOk("GET", "/api/status")).lastWrite?.jenkins ?? "";
    ok(after > before, `lastWrite.jenkins 그대로: ${before} → ${after}`);
    return { evidence: `lastWrite.jenkins ${before || "(없음)"} → ${after}` };
  });

  // ---------- 정리 ----------
  await setOpts({ syncEnabled: false, intervalMinutes: 0, autoTools: [] });

  console.log("\n================ 결과 ================");
  console.log("| # | 시나리오 | 결과 | 근거 |\n|---|---|---|---|");
  for (const r of results) console.log(`| ${r.id} | ${r.name} | ${r.status} | ${r.evidence.replace(/\|/g, "/").replace(/\n/g, " ")} |`);
  console.log(`\n측정값: ${mask(JSON.stringify(metrics, null, 1))}`);
  const failed = results.filter((r) => r.status === "FAIL").length;
  console.log(`\nPASS ${results.filter((r) => r.status === "PASS").length} / WARN ${results.filter((r) => r.status === "WARN").length} / FAIL ${failed}`);
  process.exit(failed ? 1 : 0);
}

main().catch(async (e) => {
  console.error(`중단: ${mask(e.stack ?? e.message)}`);
  try {
    await setOpts({ syncEnabled: false, intervalMinutes: 0, autoTools: [] });
  } catch {
    /* 대시보드가 죽었으면 무시 */
  }
  process.exit(2);
});
