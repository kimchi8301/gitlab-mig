# sample-app (통합 시험용)
- Java 8 문법, `maven.compiler.source/target=1.8`, Jenkins Tool `jdk8`로 빌드
- 의존성: `commons-lang3`(외부, Nexus maven-public → proxy) + `com.example:demo-lib:1.1.0`(소스 Nexus에서 이관된 컴포넌트)
- `Jenkinsfile`: 빌드·Nexus 배포·sha1 비교 → `Jenkinsfile.deploy`(배포 job) 호출
- `settings.xml`: Jenkins Secret file 자격증명으로 등록되는 파일(비밀값 없음, 환경변수로 채움). 저장소에 두는 것은 참고용
