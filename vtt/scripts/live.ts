/**
 * Live tests: drive a real Foundry v14 client in headless Chrome against a running Painted Lands world.
 *
 * Usage: node scripts/live.ts [filter]
 */
import fs from "node:fs";
import path from "node:path";
import { launch } from "./live/cdp.ts";

const url = process.env.FOUNDRY_URL ?? "http://localhost:30000";
const userName = process.env.FOUNDRY_USER ?? "Gamemaster";
const filter = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "";

const status = await fetch(`${url}/api/status`).then((r) => r.json()).catch(() => null);
if (!status?.active || status.system !== "painted-lands") {
    console.error(`No Painted Lands world running at ${url} (status: ${JSON.stringify(status)}).`);
    process.exit(2);
}

const page = await launch();
let failed = 0;
try {
    await page.navigate(`${url}/join`);
    await page.evaluate(`new Promise((resolve, reject) => {
        const start = Date.now();
        const tick = () => {
            if (document.querySelector("#join-username")) return resolve(true);
            if (Date.now() - start > 15000) return reject(new Error("join form didn't appear"));
            setTimeout(tick, 100);
        };
        tick();
    })`);
    const joined = await page.evaluate<boolean>(`(() => {
        const select = document.querySelector("#join-username");
        const option = [...select.options].find((o) => o.textContent.trim() === ${JSON.stringify(userName)});
        if (!option) return false;
        select.value = option.value;
        document.querySelector("#join-password").value = ${JSON.stringify(process.env.FOUNDRY_PASSWORD ?? "")};
        document.querySelector('#join-game-form button[name="join"]').click();
        return true;
    })()`);
    if (!joined) throw new Error(`No user named ${userName}.`);

    const start = Date.now();
    for (;;) {
        const state = await page
            .evaluate<string>(`location.pathname + "|" + !!window.game?.ready`, 5000)
            .catch(() => "navigating|false");
        if (state === "/game|true") break;
        if (Date.now() - start > 90000) throw new Error(`Foundry didn't become ready (${state})`);
        await new Promise((r) => setTimeout(r, 500));
    }

    const who = await page.evaluate<string>(
        `game.user.name + " (" + (game.user.isGM ? "GM" : "player") + "), world " + game.world.id + ", painted-lands " + game.system.version`,
    );
    console.log(`Logged in as ${who}.`);

    const testsCode = fs.readFileSync(path.join(import.meta.dirname, "live", "tests.js"), "utf8");
    const results = await page.evaluate<{ name: string; ok: boolean; error?: string; ms: number }[]>(
        `(async () => { ${testsCode}\n return await runTests(${JSON.stringify(filter)}); })()`,
        5 * 60000,
    );

    const shots = await page.evaluate<{ file: string; selector?: string }[]>(`window.SCREENSHOTS ?? []`);
    for (const shot of shots) {
        await page.screenshot(shot.file, shot.selector).catch((err) => console.log(`screenshot ${shot.file}: ${err}`));
    }

    for (const r of results) {
        console.log(`${r.ok ? "ok  " : "FAIL"} ${r.name} (${r.ms} ms)${r.error ? `\n     ${r.error}` : ""}`);
        if (!r.ok) failed++;
    }

    const logs = page.drainLogs().filter((l) => !/deprecat|compatibility|hardware acceleration/i.test(l));
    if (logs.length) console.log(`\nPage errors/warnings:\n${logs.map((l) => `  ${l}`).join("\n")}`);
    console.log(`\n${results.length - failed} passed, ${failed} failed.`);
} finally {
    await page.close();
}
process.exit(failed ? 1 : 0);
