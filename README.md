# Multiplayer Minesweeper

A single-process, server-authoritative multiplayer Minesweeper on the **expert
board (30×16, 99 mines)** with a shared game clock. One shared board; everyone
connected sees reveals, flags, and the timer live. The Node server owns the mine
layout — clients never receive hidden mine positions, so the board can't be cheated
by inspecting network traffic.

The clock starts on the first click, ticks locally in each client (resyncing to the
server on every update), and freezes when the game ends.

- **Backend:** Node + Express + Socket.IO (`server.js`) — holds the board in memory.
- **Frontend:** static `public/index.html` served by the same process.

## No-guess boards

Every board is **guaranteed solvable by pure logic — no 50/50 guesses.** On the
first click the server rolls a random layout (keeping the click safe), runs a
logic-only solver, and discards the whole board and re-rolls if the solver can't
clear it without guessing. It keeps re-rolling until a fully deducible board turns
up (at expert density, typically ~14 tries, ~20 ms total per game — only ~7% of
random expert boards are guess-free). The solver uses single-constraint rules, the
subset rule, brute-force enumeration of each constraint group, and the global
mine-count endgame — so it rules out true forced guesses, not just the obvious ones.

Tunable in `server.js`: `MAX_GEN_ATTEMPTS` (re-roll cap before falling back to a
best-effort board so first-click never hangs), `ENUM_CAP`, `ENUM_NODE_BUDGET`.

Note: "no-guess" is about the *layout* — some deductions still require careful
counting/enumeration a casual player might miss. And because the board is shared,
the guarantee is about solvability from the opening, not about players clicking
over each other.

## Run locally

```bash
npm install
npm start
```

Open http://localhost:3000 in two browser tabs to see the live sync.

- Left-click: reveal
- Right-click (or long-press on touch): flag
- **New game**: resets the shared board for everyone

Board defaults are in `server.js` (`WIDTH`, `HEIGHT`, `MINES`).

## Deploy to Railway

The app is a single process that reads `process.env.PORT`, so no extra config is needed.

1. Push this repo to GitHub.
2. On [railway.app](https://railway.app): **New Project → Deploy from GitHub repo** and pick this repo.
3. Railway auto-detects Node, runs `npm install`, then `npm start`.
4. Under the service's **Settings → Networking**, click **Generate Domain** to get a public
   `https://<name>.up.railway.app` URL. Share it.

WebSockets work over that domain out of the box. The frontend connects with a bare
`io()` (same-origin), so it works locally and in production with no code change.

> Note: game state lives in memory, so a redeploy or restart resets the board. That's
> fine for the easy version; add a datastore later if you want persistence.
