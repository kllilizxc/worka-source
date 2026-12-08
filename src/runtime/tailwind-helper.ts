import { compile } from "@tailwindcss/node";
import { Scanner } from "@tailwindcss/oxide";
import { basename, dirname, resolve } from "node:path";

type Arguments = {
  input: string;
  output: string;
  cwd: string;
  metafile?: string;
};

function parseArguments(argv: string[]): Arguments {
  let input: string | undefined;
  let output: string | undefined;
  let cwd = process.cwd();
  let metafile: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--metafile") metafile = argv[++index];
    else if (argument === "-i" || argument === "--input") input = argv[++index];
    else if (argument === "-o" || argument === "--output") output = argv[++index];
    else if (argument === "--cwd") cwd = argv[++index] ?? cwd;
  }
  if (!input || !output) throw new Error("Tailwind helper requires -i <input.css> and -o <output.css>");
  const absoluteCwd = resolve(cwd);
  return { input: resolve(absoluteCwd, input), output: resolve(absoluteCwd, output), cwd: absoluteCwd, ...(metafile ? { metafile: resolve(absoluteCwd, metafile) } : {}) };
}

async function run(): Promise<void> {
  const { input, output, cwd, metafile } = parseArguments(process.argv.slice(2));
  const css = await Bun.file(input).text();
  const dependencies = new Set<string>();
  const compiler = await compile(css, {
    base: dirname(input),
    from: input,
    onDependency(path) { dependencies.add(path); },
  });
  const sources = (compiler.root === "none"
    ? []
    : compiler.root === null
      ? [{ base: cwd, pattern: "**/*", negated: false }]
      : [{ ...compiler.root, negated: false }]);
  // Managed dependencies may be symlinks. Oxide's automatic discovery follows
  // them, so relying on node_modules' implicit ignore can scan the whole host
  // dependency tree. Explicit @source directives are scanned separately below.
  sources.push({ base: cwd, pattern: "**/node_modules/**", negated: true });
  sources.push({ base: cwd, pattern: ".dsh-tailwind*.css", negated: true });
  // Match the CLI's input-file source so classes in view.tsx and actions or
  // other author files are included even when the stylesheet has no @source.
  sources.push({ base: dirname(input), pattern: basename(input), negated: false });
  const scanner = new Scanner({ sources });
  const candidates = scanner.scan();
  if (compiler.sources.length) {
    const explicit = new Scanner({ sources: compiler.sources });
    candidates.push(...explicit.scan());
    for (const file of explicit.files) dependencies.add(file);
  }
  await Bun.write(output, compiler.build(candidates));
  if (metafile) await Bun.write(metafile, JSON.stringify({ inputs: Object.fromEntries([...dependencies].map(path => [path, {}])) }));
}

await run();
