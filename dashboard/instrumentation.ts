export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { startScheduler } = await import("./lib/scheduler");
    // 원격 디버깅용: 서버를 띄운 환경(버전·메모리·git)을 로그 첫머리에 남긴다
    const { serverStartLog } = await import("./lib/debug-log");
    void serverStartLog();
    startScheduler();
  }
}
