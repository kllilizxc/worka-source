# Worka

Worka is a visual workspace for AI-assisted work. Organize conversations, interactive notes, and ongoing agent tasks on a persistent canvas. Connections let notes hand off work or react to changes without losing the original context.

This is the open-source Worka repository. It includes the Web workbench, SDK, templates, and desktop and mobile client sources. Signed downloads are published separately.

Issues and pull requests are welcome. See [Contributing](CONTRIBUTING.md) for local build and review steps.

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
