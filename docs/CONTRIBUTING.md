# Contributing

Use strict TypeScript and preserve the core package's independence from VS Code APIs.

Run the following before submitting changes:

```powershell
pnpm build
pnpm typecheck
pnpm test
pnpm package
pnpm test:extension
```

Add fixture-based tests for scanner, planner, validation, recovery, and operation behavior.
Use isolated temporary directories. Never modify real projects.
Extension Host tests require VS Code download access; unavailable environments must report the test as skipped or blocked.
