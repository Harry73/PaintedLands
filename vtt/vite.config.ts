import fs from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";

/**
 * Register files under static/ as watch files so `vite build --watch` recopies templates, CSS, lang, and system.json.
 */
function watchStatic(dir: string): Plugin {
    const walk = (d: string): string[] =>
        fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
            const p = path.join(d, e.name);
            return e.isDirectory() ? walk(p) : [p];
        });
    return {
        name: "painted-lands-watch-static",
        buildStart() {
            for (const file of walk(dir)) this.addWatchFile(file);
        },
    };
}

export default defineConfig({
    publicDir: "static",
    plugins: [watchStatic(path.resolve(import.meta.dirname, "static"))],
    build: {
        outDir: "dist",
        // Compendium packs are built into dist/packs separately; keep them across code rebuilds.
        emptyOutDir: false,
        sourcemap: true,
        minify: false,
        target: "esnext",
        lib: {
            entry: "src/painted-lands.ts",
            formats: ["es"],
            fileName: () => "painted-lands.mjs",
        },
    },
});
