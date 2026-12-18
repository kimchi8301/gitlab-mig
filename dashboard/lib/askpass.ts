import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./config";

const SCRIPT = `#!/bin/sh
# 대시보드가 만든 파일. git이 사용자·비밀번호를 물으면 환경변수 값을 답한다(토큰은 파일에 없음)
# 프롬프트("Password for 'https://oauth2@host:port': ")의 호스트가 연결 설정 호스트(DX_GIT_HOST)와 다르면 답하지 않는다
url=\${1#*://}
url=\${url%%\\'*}
url=\${url##*@}
host=\${url%%[:/]*}
[ -n "$DX_GIT_HOST" ] && [ "$host" = "$DX_GIT_HOST" ] || exit 1
case "$1" in
  Username*|username*) printf '%s\\n' "$DX_GIT_USERNAME" ;;
  *) printf '%s\\n' "$DX_GIT_PASSWORD" ;;
esac
`;

let cached: string | undefined;

/**
 * GIT_ASKPASS로 쓸 스크립트 경로.
 * 인증은 GIT_CONFIG_* 헤더로 넘기지만 git 2.31 미만은 이 환경변수를 모르고, 다른 주소(http→https 등)로 리다이렉트되면 git(curl)이 헤더를 빼서
 * 401 뒤에 사용자 이름을 묻다가 "terminal prompts disabled"로 실패한다. 그때 이 스크립트가 답한다.
 * 다른 호스트로 리다이렉트된 경우에는 토큰을 답하지 않는다(같은 호스트의 http→https·포트 변경만 허용).
 */
export function askpassPath(): string {
  if (cached && fs.existsSync(cached)) return cached;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const file = path.join(DATA_DIR, "git-askpass.sh");
  if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== SCRIPT) fs.writeFileSync(file, SCRIPT, { mode: 0o700 });
  fs.chmodSync(file, 0o700);
  return (cached = file);
}
