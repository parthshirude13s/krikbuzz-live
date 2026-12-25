# Krikbuzz Live Match Centre

Mobile-first React, TypeScript, Vite, and Tailwind client for the `demo` match.

## Run locally

Start the backend from the workspace root:

```sh
cd files/krikbuzz-backend/krikbuzz-backend
npm install
npm start
```

In a second terminal, start the client:

```sh
cd client
npm install
npm run dev
```

Vite proxies `/api` and `/ws` to `http://localhost:3000`. To use another
backend origin, set `VITE_API_URL` in `client/.env` (see `.env.example`).

## Checks

```sh
npm run build
npm run lint
```

The sign-in dialog includes one-click demo fan signup/login and the backend's
demo admin login (`admin@krikbuzz.com` / `admin123`).
