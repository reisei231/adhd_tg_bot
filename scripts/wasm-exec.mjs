// Берёт wasm_exec.js из установленного TinyGo и добавляет то, что нужно workers-go:
// передачу контекста вызова (env, ctx) в Go через globalThis.context.
// Копия, которую кладёт workers-assets-gen, снята со старого TinyGo, и с новыми версиями
// падает с ошибкой «Import "gojs" "runtime.walltime": function import requires a callable».
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = execFileSync("tinygo", ["env", "TINYGOROOT"], { encoding: "utf8" }).trim();
let src = readFileSync(join(root, "targets", "wasm_exec.js"), "utf8");

const patches = [
  [
    "async run(instance) {",
    `async run(instance, context) {
			const globalProxy = new Proxy(globalThis, {
				get(target, prop) {
					if (prop === 'context') {
						return context;
					}
					return Reflect.get(target, prop, target);
				}
			});`,
  ],
  ["\t\t\t\tfalse,\n\t\t\t\tglobalThis,\n", "\t\t\t\tfalse,\n\t\t\t\tglobalProxy,\n"],
];
for (const [from, to] of patches) {
  if (!src.includes(from)) {
    console.error(`wasm-exec: не нашёл место для правки: ${JSON.stringify(from.slice(0, 40))}`);
    process.exit(1);
  }
  src = src.replace(from, to);
}
writeFileSync(join("build", "wasm_exec.js"), src);
console.log(`wasm-exec: build/wasm_exec.js из ${root}`);
