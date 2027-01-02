import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rules = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const promtool = process.env.PROMTOOL ?? "promtool";

function command(binary, args, options = {}) {
  return execFileSync(binary, args, {
    encoding: "utf8",
    timeout: 120_000,
    ...options,
  });
}

function withDirectory(use) {
  const directory = mkdtempSync(join(tmpdir(), "shipped-promql-"));
  try {
    return use(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// Every two-space-indented `name = value` of the stack, value text included.
function allLocals() {
  const found = new Map();
  for (const file of readdirSync(rules).filter((name) => name.endsWith(".tf")))
    for (const [, body] of readFileSync(join(rules, file), "utf8").matchAll(
      /^locals \{\n([\s\S]*?)^\}$/gm,
    ))
      for (const [, name, value] of body.matchAll(
        /^ {2}(\w+)\s*=([\s\S]*?)(?=^ {2}[\w#]|(?![\s\S]))/gm,
      ))
        found.set(name, value.trim());
  return found;
}

// The `expr` of one query of a named rule, as HCL text.
export function ruleExpression(file, rule, refId) {
  const source = readFileSync(join(rules, file), "utf8");
  const ruleStart = source.search(new RegExp(`\\bname\\s*=\\s*"${rule}"`));
  const query = source.indexOf(`refId = "${refId}"`, ruleStart);
  const start = source.indexOf("expr = ", query) + "expr = ".length;
  const end = source.indexOf("\n        instant", start);
  if (ruleStart < 0 || query < 0 || end < 0)
    throw new Error(`${rule} should have a query ${refId}`);
  return source.slice(start, end);
}

// Renders HCL expressions as shipped, in a locals-only module that holds just
// the locals they need: no providers, backend, resources or production inputs.
// Never plan the live root.
export function renderShipped(expressions) {
  const locals = allLocals();
  const needed = new Map();
  const collect = (text) => {
    for (const [, name] of text.matchAll(/\blocal\.(\w+)/g)) {
      if (needed.has(name)) continue;
      if (!locals.has(name)) throw new Error(`local.${name} should exist`);
      needed.set(name, locals.get(name));
      collect(locals.get(name));
    }
  };
  for (const text of Object.values(expressions)) collect(text);
  const body = [
    ...needed,
    ...Object.entries(expressions).map(([key, text]) => [`test_${key}`, text]),
  ].map(([name, text]) => `  ${name} = ${text}\n`);

  return withDirectory((directory) => {
    writeFileSync(join(directory, "main.tf"), `locals {\n${body.join("")}}\n`);
    const env = { ...process.env, TF_DATA_DIR: join(directory, ".terraform") };
    for (const key of Object.keys(env))
      if (key.startsWith("TF_CLI_ARGS")) delete env[key];
    const chdir = `-chdir=${directory}`;
    command("terraform", [chdir, "init", "-backend=false", "-input=false"], {
      env,
    });
    const fields = Object.keys(expressions).map(
      (key) => `${key} = local.test_${key}`,
    );
    return JSON.parse(
      JSON.parse(
        command("terraform", [chdir, "console"], {
          env,
          input: `jsonencode({ ${fields.join(", ")} })\n`,
        }),
      ),
    );
  });
}

export function runPromtool(suite) {
  withDirectory((directory) => {
    const fixture = join(directory, "rules.test.json");
    writeFileSync(fixture, JSON.stringify(suite));
    command(promtool, ["test", "rules", fixture]);
  });
}
