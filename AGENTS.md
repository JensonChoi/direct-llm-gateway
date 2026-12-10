# Repository Guidelines

## Project structure

Follow a request from `src/main.ts`, which reads configuration and starts the listener, into `src/server.ts`, which handles HTTP responses, timeouts, and cancellation. Put request validation and server-sent event (SSE) decoding in `src/protocol.ts`. Keep provider authentication, model routing, and Gemini message translation visible in `src/providers.ts`. See `docs/prompts/001-mvp.md` for the endpoint contract and `README.md` for runnable examples.

The browser UI lives in `public/` and calls the same-origin `/api/conversations` routes in `src/server.ts`. Keep SQLite transactions, transcript ordering, and provider context assembly in `src/history.ts`. Direct calls to `POST /v1/chat/completions` must work without opening the history database. See `docs/architecture.md` for the request flows.

## Development commands

Use Node.js 24 or newer. Node runs the TypeScript source directly.

- `npm ci` installs the dependencies pinned in the lockfile.
- `npm start` starts the gateway on `127.0.0.1:3000` by default. Copy `.env.example` to `.env` to configure a cloud route.
- `npx playwright install chromium` installs the browser used by the UI tests.
- `npm test` runs the offline HTTP and Chromium suites.
- `npm run typecheck` checks source and tests with strict TypeScript settings.

## Coding conventions

Follow the existing two-space indentation, double quotes, and semicolons. Use camelCase for functions and variables and PascalCase for types and classes. Use `import type` for type-only imports and include `.ts` on relative imports. Match surrounding formatting by hand. The project has no configured formatter or linter.

## Testing guidelines

Place tests in `test/*.test.ts` and name each case after observable behavior. As in `test/gateway.test.ts`, use `node:test` and `node:assert/strict` and point providers at loopback HTTP mocks. Exercise direct completions through `POST /v1/chat/completions`. Check that each route sends only its own credentials and that Ollama works with both cloud keys unset.

For history changes, give the gateway a temporary SQLite file. The fixtures pass `historyPath` to `createGateway`. Use Playwright for browser workflows and assert the exact messages received by the mock when testing context isolation or recovery.

For streaming changes, make the mock wait until the client reads the first event before sending the next. Verify that disconnecting the client cancels upstream work and that a failed stream closes without `[DONE]`.

## Commits and pull requests

Use a short imperative subject such as `Handle blocked Gemini responses`. In a pull request, describe the observable change, link a related issue when applicable, and report test and type-check results. Identify any live-provider checks separately from mock coverage.
