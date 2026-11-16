# 블루그린 배포 전체 흐름 (HTML)

아래 코드를 `bluegreen-flow.html`로 저장하면 브라우저에서 흐름도로 보입니다.

```html
<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>블루그린 배포 전체 흐름</title>
<style>
body{font-family:-apple-system,"Apple SD Gothic Neo","Malgun Gothic",sans-serif;background:#f6f7f9;color:#1f2933;margin:0;padding:32px}
h1{font-size:24px;margin:0 0 6px}.sub{color:#616e7c;margin-bottom:28px}
.lane{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:28px}
.box{background:#fff;border-radius:10px;padding:14px 16px;min-width:150px;flex:1;box-shadow:0 1px 3px rgba(0,0,0,.08);border-top:4px solid #9aa5b1}
.box h3{margin:0 0 6px;font-size:15px}.box p{margin:0;font-size:13px;color:#52606d;line-height:1.5}
.arrow{align-self:center;font-size:22px;color:#9aa5b1}
.src{border-color:#7b61ff}.ci{border-color:#f0b429}.store{border-color:#3ebd93}.cd{border-color:#2186eb}
.section{font-weight:700;margin:24px 0 10px;font-size:16px}
.bg{display:grid;grid-template-columns:1fr 1fr;gap:16px}
.env{background:#fff;border-radius:10px;padding:16px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
.blue{border-left:6px solid #2186eb}.green{border-left:6px solid #3ebd93}
.env h3{margin:0 0 8px}.env ul{margin:0;padding-left:18px;font-size:13px;color:#52606d;line-height:1.7}
.alb{text-align:center;background:#1f2933;color:#fff;border-radius:10px;padding:12px;margin:0 0 16px;font-weight:600}
table{width:100%;border-collapse:collapse;background:#fff;font-size:13px}
th,td{padding:10px 12px;text-align:left;border-bottom:1px solid #e4e7eb}th{background:#eef1f4}
.tag{display:inline-block;padding:2px 8px;border-radius:10px;font-size:12px;color:#fff}
.t-j{background:#f0b429}.t-c{background:#2186eb}.t-e{background:#e12d39}.t-u{background:#7b61ff}
.note{font-size:12px;color:#7b8794;margin-top:18px}
</style>
</head>
<body>
<h1>블루그린 배포 전체 흐름</h1>
<div class="sub">Jenkins · Nexus · S3 · CodeDeploy · 골든 AMI + EFS</div>
<div class="section">① 빌드 → 배포 파이프라인</div>
<div class="lane">
<div class="box src"><h3>GitLab</h3><p>앱 소스<br>appspec.yml · 배포 스크립트<br>JEUS 설정 이력</p></div><div class="arrow">→</div>
<div class="box ci"><h3>Jenkins</h3><p>마스터: 지시만<br>빌드 에이전트(EC2·스팟)에서 빌드</p></div><div class="arrow">→</div>
<div class="box store"><h3>Nexus</h3><p>WAR / JAR<br>버전별 보관</p></div><div class="arrow">+</div>
<div class="box store"><h3>S3</h3><p>배포 묶음 zip<br>(appspec + 스크립트)</p></div><div class="arrow">→</div>
<div class="box cd"><h3>CodeDeploy</h3><p>그린 생성 · 전환 · 롤백</p></div>
</div>
<div class="section">② 블루그린 전환</div>
<div class="alb">ALB — 헬스체크 통과 후 대상 그룹 전환</div>
<div class="bg">
<div class="env blue"><h3>블루 (현재 운영)</h3><ul><li>기존 버전 서비스 중</li><li>전환 후 30분~1시간 보존</li><li>보존 중 문제 시 즉시 롤백</li><li>보존 시간 후 자동 종료</li></ul></div>
<div class="env green"><h3>그린 (신규 버전)</h3><ul><li>오토스케일링 그룹 복제로 생성</li><li>골든 AMI로 기동 (A·C존 어디든)</li><li>부팅 시 EFS 자동 마운트 → JEUS 설정·라이선스</li><li>Nexus에서 WAR 받아 기동 · 헬스체크</li></ul></div>
</div>
<div class="section">③ 단계별 담당</div>
<table>
<tr><th>#</th><th>담당</th><th>작업</th></tr>
<tr><td>1</td><td><span class="tag t-j">Jenkins</span></td><td>빌드 → Nexus 업로드</td></tr>
<tr><td>2</td><td><span class="tag t-j">Jenkins</span></td><td>배포 묶음 S3 업로드 → CodeDeploy 요청 → 완료 대기</td></tr>
<tr><td>3</td><td><span class="tag t-c">CodeDeploy</span></td><td>그린 EC2 생성 (골든 AMI)</td></tr>
<tr><td>4</td><td><span class="tag t-e">그린 EC2</span></td><td>EFS 마운트 → JEUS 기동 → 헬스체크</td></tr>
<tr><td>5</td><td><span class="tag t-u">배포 담당자</span></td><td>Jenkins에서 전환 승인</td></tr>
<tr><td>6</td><td><span class="tag t-c">CodeDeploy</span></td><td>ALB 전환 → 블루 보존 후 종료</td></tr>
</table>
<div class="section">④ 롤백</div>
<table>
<tr><th>상황</th><th>방법</th><th>소요</th></tr>
<tr><td>블루 보존 시간 내</td><td>즉시 롤백 잡 → 트래픽 블루 복귀</td><td>수 초</td></tr>
<tr><td>블루 삭제 후</td><td>이전 버전 재배포 잡</td><td>일반 배포와 동일</td></tr>
<tr><td>헬스체크 실패</td><td>CodeDeploy 자동 롤백</td><td>자동</td></tr>
</table>
<div class="note">※ CodeDeploy 블루그린 세부 옵션은 구현 전 공식 문서 확인 필요</div>
</body>
</html>
```
