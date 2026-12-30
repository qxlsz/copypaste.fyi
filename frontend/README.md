# copypaste.fyi frontend

Use Node 22.22.2 or later on the 22 line, Node 24.15 or later on the
24 line, or Node 26+. These are the versions supported by jsdom.
Run the following commands from this directory.

```sh
npm ci
npm run dev
```

Open the HTTPS address printed by Vite. The development server uses mkcert
and proxies /api and /raw to the local backend on port 8000. Production
builds default to /api and require VITE_API_BASE on Vercel. Only public
configuration belongs in client environment variables.

## Server-rendered share links

On Vercel, `middleware.ts` answers `/p/{id}` with the paste already in the
HTML. `src/server/sharePage.ts` reads the non-consuming
`/api/pastes/{id}/preview` route without forwarding keys or credentials, and
the React app then takes over the page. If the backend is slow, rate limited,
or unavailable, the request falls through to the static app shell.
`npm run build` bundles the renderer with the built `index.html` into
`ssr/share-page.generated.js`. `npm run dev` and `npm run preview` serve only
the static shell.

## Checks

```sh
npm run lint
npm test -- --run
npm audit --audit-level=high
npm audit --omit=dev --audit-level=high
npm run build
npm run test:health
```

The build runs TypeScript before Vite. The browser tests start a local
preview of the built files on port 44173 and mock API calls. Use the
default /api base for this build. If the install skipped downloading
browsers in CI, run `npx playwright install chromium` before the browser tests.

## Dependency maintenance

- TypeScript 6.0 is the newest line supported by typescript-eslint 8.79.
- Monaco 0.58.0 pins DOMPurify 3.4.17. The scoped npm override selects
  3.5.2 to resolve the high-severity audit finding. Recheck this override
  when upgrading Monaco and remove it once upstream ships a patched version.
- Vite 8 uses Rolldown for chunking. Keep the editor and its language
  workers lazy, and verify both phone textarea and desktop Monaco behavior.
