# Worka

Worka is a visual workspace for AI-assisted work. Organize conversations, interactive notes, and ongoing agent tasks on a persistent canvas. Connections let notes hand off work or react to changes without losing the original context.

This repository is a standalone source snapshot, not the project's development or release repository. It includes the Web workbench, SDK, templates, and desktop and mobile client sources. It does not include the original Git history, internal distribution settings, or release and deployment workflows.

- [Product downloads and release notes](https://github.com/kllilizxc/worka-releases/releases)
- [Published package and usage examples](https://www.npmjs.com/package/@realiz3r/worka)
- [Architecture](docs/architecture.md)
- [Writing interactive notes](AUTHORING.md)
- [License](LICENSE)

## Build the workbench

The build requires Node.js 24+ and Bun 1.4.4+. It uses DeepSeek Harness as its host.

```sh
bun install --frozen-lockfile
bun run build
```

See the [installation guide](docs/installation.md) for host setup. Use the public release page for signed application downloads.
