# Contributing to Worka

For bugs, include the Worka version, your platform, the shortest reproduction steps, and what you expected. Remove account details, tokens, and private workspace data from logs or screenshots before sharing them.

For a change, fork this repository and open a pull request against `main`. Keep it focused, describe the user-visible change, and include the check you ran. For a visual change, a screenshot or short clip helps reviewers.

## Local checks

Use Node.js 24+ and Bun 1.4.4+.

```sh
bun install --frozen-lockfile
bun run build
```

See the [installation guide](docs/installation.md) for host setup. This repository does not have access to signing credentials or release machines.
