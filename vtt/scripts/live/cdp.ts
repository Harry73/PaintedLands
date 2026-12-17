/**
 * Minimal Chrome DevTools Protocol client for driving a live Foundry client from scripts/live.ts.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CHROME_PATHS = [
    process.env.CHROME,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "/usr/bin/google-chrome",
].filter((p): p is string => !!p);

export interface Page {
    evaluate<T = unknown>(expression: string, timeoutMs?: number): Promise<T>;
    navigate(url: string): Promise<void>;
    screenshot(file: string, selector?: string): Promise<void>;
    drainLogs(): string[];
    close(): Promise<void>;
}

export async function launch({ port = 9334, headless = true }: { port?: number; headless?: boolean } = {}): Promise<Page> {
    const chrome = CHROME_PATHS.find((p) => fs.existsSync(p));
    if (!chrome) throw new Error("Chrome not found; set CHROME to its path.");
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "pl-chrome-"));
    const proc: ChildProcess = spawn(
        chrome,
        [
            ...(headless ? ["--headless=new"] : []),
            `--remote-debugging-port=${port}`,
            `--user-data-dir=${profile}`,
            "--no-first-run",
            "--no-default-browser-check",
            "--window-size=1600,1000",
            "--use-angle=swiftshader",
            "--enable-unsafe-swiftshader",
            "about:blank",
        ],
        { stdio: "ignore" },
    );

    let version: { webSocketDebuggerUrl: string } | null = null;
    for (let i = 0; i < 50 && !version; i++) {
        await new Promise((r) => setTimeout(r, 200));
        version = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json()).catch(() => null);
    }
    if (!version) throw new Error("Chrome didn't open its debugging port.");
    const targets = (await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json())) as {
        type: string;
        webSocketDebuggerUrl: string;
    }[];
    const target = targets.find((t) => t.type === "page");
    if (!target) throw new Error("No page in Chrome.");

    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
        ws.onopen = resolve;
        ws.onerror = reject;
    });

    let nextId = 1;
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
    const listeners: ((method: string, params: any) => void)[] = [];
    const logs: string[] = [];

    ws.onmessage = (event) => {
        const msg = JSON.parse(String(event.data));
        if (msg.id && pending.has(msg.id)) {
            const p = pending.get(msg.id)!;
            pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message));
            else p.resolve(msg.result);
        } else if (msg.method) {
            for (const l of listeners) l(msg.method, msg.params);
        }
    };

    const send = (method: string, params: object = {}) =>
        new Promise<any>((resolve, reject) => {
            const id = nextId++;
            pending.set(id, { resolve, reject });
            ws.send(JSON.stringify({ id, method, params }));
        });

    await send("Page.enable");
    await send("Runtime.enable");
    listeners.push((method, params) => {
        if (method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(params.type)) {
            logs.push(`[${params.type}] ${params.args.map((a: any) => a.value ?? a.description ?? "").join(" ")}`);
        }
        if (method === "Runtime.exceptionThrown") {
            const d = params.exceptionDetails;
            logs.push(`[exception] ${d.exception?.description ?? d.text}`);
        }
    });

    const page: Page = {
        async evaluate<T>(expression: string, timeoutMs = 60000): Promise<T> {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
                const result = await Promise.race([
                    send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }),
                    new Promise((_, reject) => {
                        timer = setTimeout(() => reject(new Error(`evaluate timed out after ${timeoutMs} ms`)), timeoutMs);
                    }),
                ]);
                const r = result as {
                    result: { value?: T };
                    exceptionDetails?: { exception?: { description?: string }; text: string };
                };
                if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
                return r.result.value as T;
            } finally {
                if (timer) clearTimeout(timer);
            }
        },
        async navigate(url: string) {
            const loaded = new Promise<void>((resolve) => listeners.push((m) => m === "Page.loadEventFired" && resolve()));
            await send("Page.navigate", { url });
            await loaded;
        },
        async screenshot(file: string, selector?: string) {
            let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;
            if (selector) {
                const box = await page.evaluate<{ x: number; y: number; width: number; height: number } | null>(`(() => {
                    const el = document.querySelector(${JSON.stringify(selector)});
                    if (!el) return null;
                    el.scrollIntoView({ block: "center" });
                    const r = el.getBoundingClientRect();
                    return { x: r.x, y: r.y, width: r.width, height: r.height };
                })()`);
                if (box) clip = { ...box, scale: 1 };
            }
            const { data } = await send("Page.captureScreenshot", { format: "png", ...(clip ? { clip } : {}) });
            fs.writeFileSync(file, Buffer.from(data, "base64"));
        },
        drainLogs() {
            return logs.splice(0, logs.length);
        },
        async close() {
            ws.close();
            proc.kill();
            await new Promise((r) => setTimeout(r, 200));
            try {
                fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
            } catch {
                // Best-effort temp profile cleanup
            }
        },
    };
    return page;
}
