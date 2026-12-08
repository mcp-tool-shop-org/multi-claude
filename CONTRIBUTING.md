# Contributing to Multi-Claude

Thank you for contributing to `@mcptoolshop/multi-claude`.

## Prerequisites

- **Node.js:** `>=20` (CI validates on Node 20 and Node 22)
- **npm:** use `npm ci` for reproducible installs from `package-lock.json`

## Development Setup

```bash
git clone https://github.com/mcp-tool-shop-org/multi-claude.git
cd multi-claude
npm ci
```

## Verification Checks

Before opening a pull request, run the full check suite:

```bash
npm run typecheck   # TypeScript strict mode (tsc --noEmit)
npm run lint        # ESLint with zero warnings allowed
npm test            # Vitest unit, contract, and property-based fuzz tests
npm run build       # Compile TypeScript to dist/
```

If you add, remove, or reorganize source, test, or site files, also check the repository boundary map:

```bash
npx --yes @dogfood-lab/atlas@1.28.0 map
npx --yes @dogfood-lab/atlas@1.28.0 check
```

## Coding & Testing Conventions

- **TypeScript strictness:** `strict`, `noUncheckedIndexedAccess`, `noUnusedLocals`, and `noUnusedParameters` are enabled in `tsconfig.json`.
- **Zero-warning lint:** `npm run lint` runs ESLint with `--max-warnings 0`.
- **Tests:** Place tests in `test/**/*.test.ts`. Property-based fuzz tests use `fast-check` to verify parser, schema, state-transition, and boundary invariants against arbitrary inputs.
- **No unpinned CI dependencies:** Workflow actions are pinned to full 40-character commit SHAs and installs use `npm ci`.

## Pull Requests

1. Create a focused branch off `main`.
2. Keep changes scoped and include tests covering new behavior or bug fixes.
3. Ensure `typecheck`, `lint`, `test`, `build`, and `atlas check` pass before requesting review.

## Security

Please do not report security vulnerabilities in public issues. See [SECURITY.md](SECURITY.md) for private disclosure instructions and response timelines.

## License

Contributions are licensed under the [MIT License](LICENSE).
