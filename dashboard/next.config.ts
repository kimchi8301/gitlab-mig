import type { NextConfig } from "next";

// 메모리가 작은 노트북에서도 빌드가 되게 한다(node_modules/next/dist/docs/01-app/02-guides/memory-usage.md)
// - 빌드 작업자 수를 남은 메모리에 맞춰 줄이고, 서버·프리렌더 소스맵을 만들지 않는다
const nextConfig: NextConfig = {
  enablePrerenderSourceMaps: false,
  // 화면이 1~3초마다 부르는 상태 조회는 개발 서버 로그에서 뺀다(동기화·비교 요청 로그가 묻히지 않게)
  logging: { incomingRequests: { ignore: [/\/api\/status/] } },
  experimental: {
    memoryBasedWorkersCount: true,
    serverSourceMaps: false,
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
