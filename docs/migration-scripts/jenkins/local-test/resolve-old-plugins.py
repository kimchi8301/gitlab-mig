# 로컬 검증 전용: 소스(2.346.3)에 넣을 "구버전" 플러그인 세트를 고른다.
# 업데이트 센터가 2.346.3용 계층(tier)을 더 이상 제공하지 않아(최소 2.516.3),
# plugin-versions.json에서 requiredCore <= 2.346.3, 릴리스일 <= CUTOFF 인 최신판을 의존성까지 골라
# name version url sha256 목록을 출력함.
import json, re, sys

CORE = "2.346.3"
CUTOFF = "2022-08-31"
WANTED = sys.argv[2].split(",")

def key(v):
    out = []
    for t in re.split(r"[.\-_]", v):
        out.append((1, int(t), "") if t.isdigit() else (0, 0, t))
    return out

def ver_le(a, b):
    return key(a) <= key(b)

data = json.load(open(sys.argv[1], encoding="utf-8"))["plugins"]

# 업데이트 센터에서 내려간 플러그인(get.jenkins.io 아카이브에는 남아 있음)
REMOVED = {"ace-editor": "1.1"}

def pick(name):
    if name not in data:
        v = REMOVED[name]
        return {"version": v, "dependencies": [], "sha256": "-",
                "url": f"https://get.jenkins.io/plugins/{name}/{v}/{name}.hpi"}
    cands = [m for m in data[name].values()
             if ver_le(m.get("requiredCore", "0"), CORE) and m.get("releaseTimestamp", "9")[:10] <= CUTOFF]
    if not cands:
        sys.exit(f"no candidate for {name}")
    return max(cands, key=lambda m: key(m["version"]))

chosen, todo = {}, list(WANTED)
while todo:
    n = todo.pop()
    if n in chosen:
        continue
    m = pick(n)
    chosen[n] = m
    for d in m.get("dependencies", []):
        if not d.get("optional"):
            todo.append(d["name"])

for n, m in chosen.items():
    for d in m.get("dependencies", []):
        if not d.get("optional") and not ver_le(d["version"], chosen[d["name"]]["version"]):
            print(f"WARN {n} needs {d['name']}>={d['version']} chosen {chosen[d['name']]['version']}", file=sys.stderr)

for n in sorted(chosen):
    m = chosen[n]
    print(n, m["version"], m["url"], m["sha256"])
