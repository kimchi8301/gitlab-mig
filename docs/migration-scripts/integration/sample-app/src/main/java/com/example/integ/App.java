package com.example.integ;

import com.sun.net.httpserver.HttpServer;
import org.apache.commons.lang3.StringUtils;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;

/**
 * 통합 시험용 앱. commons-lang3(외부, Nexus proxy)와 demo-lib(이관된 컴포넌트)를 함께 쓴다.
 * demo-lib 1.1.0은 시험 데이터라 클래스 없이 info.txt만 들어 있어 클래스패스 리소스로 읽는다.
 *   java -jar sample-app.jar --print   → 한 줄 출력
 *   java -jar sample-app.jar [port]    → HTTP 서버 (기본 8080)
 */
public final class App {
    private App() {
    }

    static String demoLibInfo() {
        InputStream in = App.class.getResourceAsStream("/info.txt");
        if (in == null) {
            return "demo-lib-missing";
        }
        try (BufferedReader r = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8))) {
            return StringUtils.trimToEmpty(r.readLine());
        } catch (java.io.IOException e) {
            return "demo-lib-unreadable";
        }
    }

    static String message() {
        String version = StringUtils.defaultIfBlank(App.class.getPackage().getImplementationVersion(), "dev");
        return StringUtils.joinWith(" | ", "sample-app " + version,
                "java=" + System.getProperty("java.version"),
                "lib=" + demoLibInfo(),
                "upper=" + StringUtils.upperCase("ok"));
    }

    public static void main(String[] args) throws Exception {
        if (args.length > 0 && "--print".equals(args[0])) {
            System.out.println(message());
            return;
        }
        int port = args.length > 0 ? Integer.parseInt(args[0]) : 8080;
        HttpServer server = HttpServer.create(new InetSocketAddress(port), 0);
        server.createContext("/", exchange -> {
            byte[] body = (message() + "\n").getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, body.length);
            try (OutputStream os = exchange.getResponseBody()) {
                os.write(body);
            }
        });
        server.start();
        System.out.println("listening on " + port + ": " + message());
    }
}
