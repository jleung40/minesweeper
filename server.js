import express from "express";
import { createServer } from "http";
import { Server } from "socket.io";
import { fileURLToPath, pathToFileURL } from "url";
import path from "path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---- Board config ----
const WIDTH = 30;
const HEIGHT = 16;
const MINES = 99;

// No-guess generation: how many random boards to try before giving up and
// falling back to a best-effort board, and how large a frontier component the
// solver will brute-force during that check.
const MAX_GEN_ATTEMPTS = 3000;
const ENUM_CAP = 20; // max cells in a constraint component to enumerate
const ENUM_NODE_BUDGET = 200000; // backtracking nodes per component before bailing

// ---- Server-authoritative game state ----
// The server owns the mine layout. Clients never receive mine positions for
// cells that are still hidden, so a player cannot cheat by inspecting traffic.
let game;

function createGame() {
  return {
    mineMap: null, // boolean[] — placed on first reveal
    adjacent: null, // number[]  — neighbouring mine counts
    revealed: new Array(WIDTH * HEIGHT).fill(false),
    flagged: new Array(WIDTH * HEIGHT).fill(false),
    started: false,
    over: false,
    won: false,
    startedAt: null, // ms epoch when the board was generated (first click)
    endedAt: null, // ms epoch when the game ended
  };
}

const idx = (x, y) => y * WIDTH + x;
const inBounds = (x, y) => x >= 0 && x < WIDTH && y >= 0 && y < HEIGHT;

function neighbors(x, y) {
  const out = [];
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      if (dx === 0 && dy === 0) continue;
      if (inBounds(x + dx, y + dy)) out.push([x + dx, y + dy]);
    }
  }
  return out;
}

// Build one random candidate board. The first-clicked cell and its neighbours
// are kept mine-free so the opening click always cascades.
export function buildBoard(safeX, safeY) {
  const mineMap = new Array(WIDTH * HEIGHT).fill(false);
  const forbidden = new Set([
    idx(safeX, safeY),
    ...neighbors(safeX, safeY).map(([x, y]) => idx(x, y)),
  ]);

  let placed = 0;
  while (placed < MINES) {
    const i = Math.floor(Math.random() * WIDTH * HEIGHT);
    if (mineMap[i] || forbidden.has(i)) continue;
    mineMap[i] = true;
    placed++;
  }

  const adjacent = new Array(WIDTH * HEIGHT).fill(0);
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      if (mineMap[idx(x, y)]) continue;
      adjacent[idx(x, y)] = neighbors(x, y).filter(
        ([nx, ny]) => mineMap[idx(nx, ny)]
      ).length;
    }
  }
  return { mineMap, adjacent };
}

// ---- No-guess solver ----
// Simulates a player who only ever makes forced (logically certain) moves,
// starting from the opening click. Returns true iff the whole board can be
// cleared with no guessing. Every deduction is sound: it only reveals a cell
// when that cell is safe in every mine layout consistent with what's visible,
// so it never gives a false "solvable".
const UNKNOWN = 0;
const REVEALED = 1;
const KNOWN_MINE = 2;

export function isSolvable(mineMap, adjacent, safeX, safeY) {
  const n = WIDTH * HEIGHT;
  const st = new Array(n).fill(UNKNOWN);

  // Reveal a cell known to be safe, cascading through 0s exactly like the game.
  const revealAt = (ci) => {
    const stack = [ci];
    while (stack.length) {
      const cur = stack.pop();
      if (st[cur] !== UNKNOWN) continue;
      st[cur] = REVEALED;
      if (adjacent[cur] === 0) {
        const cx = cur % WIDTH, cy = Math.floor(cur / WIDTH);
        for (const [nx, ny] of neighbors(cx, cy)) {
          const ni = idx(nx, ny);
          if (st[ni] === UNKNOWN) stack.push(ni);
        }
      }
    }
  };

  revealAt(idx(safeX, safeY));

  const solvedFully = () => {
    for (let i = 0; i < n; i++) if (!mineMap[i] && st[i] !== REVEALED) return false;
    return true;
  };

  // Each revealed number becomes a constraint over its still-unknown neighbours:
  // exactly `mines` of `cells` are mines.
  const constraints = () => {
    const list = [];
    for (let i = 0; i < n; i++) {
      if (st[i] !== REVEALED) continue;
      const cx = i % WIDTH, cy = Math.floor(i / WIDTH);
      const cells = [];
      let known = 0;
      for (const [nx, ny] of neighbors(cx, cy)) {
        const ni = idx(nx, ny);
        if (st[ni] === UNKNOWN) cells.push(ni);
        else if (st[ni] === KNOWN_MINE) known++;
      }
      if (cells.length) list.push({ cells, mines: adjacent[i] - known });
    }
    return list;
  };

  // Rule 1: a constraint with 0 mines → all its cells are safe; a constraint
  // whose count equals its size → all its cells are mines.
  const basicPass = () => {
    let changed = false;
    for (const c of constraints()) {
      if (c.mines === 0) {
        for (const ci of c.cells) if (st[ci] === UNKNOWN) { revealAt(ci); changed = true; }
      } else if (c.mines === c.cells.length) {
        for (const ci of c.cells) if (st[ci] === UNKNOWN) { st[ci] = KNOWN_MINE; changed = true; }
      }
    }
    return changed;
  };

  // Rule 2: if constraint A's cells are a subset of B's, the difference holds
  // exactly (B.mines - A.mines) mines — which may force that difference.
  const subsetPass = () => {
    let changed = false;
    const cons = constraints().map((c) => ({ cells: c.cells, set: new Set(c.cells), mines: c.mines }));
    for (let a = 0; a < cons.length; a++) {
      for (let b = 0; b < cons.length; b++) {
        if (a === b) continue;
        const A = cons[a], B = cons[b];
        if (A.cells.length >= B.cells.length) continue;
        if (!A.cells.every((c) => B.set.has(c))) continue;
        const diff = B.cells.filter((c) => !A.set.has(c));
        const diffMines = B.mines - A.mines;
        if (diffMines === 0) {
          for (const ci of diff) if (st[ci] === UNKNOWN) { revealAt(ci); changed = true; }
        } else if (diffMines === diff.length) {
          for (const ci of diff) if (st[ci] === UNKNOWN) { st[ci] = KNOWN_MINE; changed = true; }
        }
      }
    }
    return changed;
  };

  // Rule 3: brute-force each connected group of constraints. A cell that is a
  // mine in every valid layout is a mine; safe in every layout is safe.
  const enumPass = () => {
    const cons = constraints();
    if (!cons.length) return false;

    const adjCell = new Map();
    for (const c of cons)
      for (const ci of c.cells)
        if (!adjCell.has(ci)) adjCell.set(ci, new Set());
    for (const c of cons)
      for (const a of c.cells)
        for (const b of c.cells)
          if (a !== b) adjCell.get(a).add(b);

    const seen = new Set();
    let changed = false;
    for (const start of adjCell.keys()) {
      if (seen.has(start)) continue;
      const comp = [];
      const q = [start];
      seen.add(start);
      while (q.length) {
        const cur = q.pop();
        comp.push(cur);
        for (const nb of adjCell.get(cur)) if (!seen.has(nb)) { seen.add(nb); q.push(nb); }
      }
      if (comp.length > ENUM_CAP) continue;

      const compSet = new Set(comp);
      const index = new Map(comp.map((ci, k) => [ci, k]));
      const cc = cons
        .filter((c) => c.cells.every((ci) => compSet.has(ci)))
        .map((c) => ({ idxs: c.cells.map((ci) => index.get(ci)), mines: c.mines }));

      const assign = new Array(comp.length).fill(-1);
      const mineCounts = new Array(comp.length).fill(0);
      let solutions = 0;
      let nodes = 0;
      let aborted = false;

      const feasible = () => {
        for (const c of cc) {
          let mn = 0, unset = 0;
          for (const k of c.idxs) {
            if (assign[k] === -1) unset++;
            else if (assign[k] === 1) mn++;
          }
          if (mn > c.mines || mn + unset < c.mines) return false;
        }
        return true;
      };

      const bt = (k) => {
        if (aborted) return;
        if (++nodes > ENUM_NODE_BUDGET) { aborted = true; return; }
        if (k === comp.length) {
          solutions++;
          for (let j = 0; j < comp.length; j++) if (assign[j] === 1) mineCounts[j]++;
          return;
        }
        for (const val of [0, 1]) {
          assign[k] = val;
          if (feasible()) bt(k + 1);
        }
        assign[k] = -1;
      };
      bt(0);

      if (aborted || solutions === 0) continue; // couldn't decide this group
      for (let j = 0; j < comp.length; j++) {
        const ci = comp[j];
        if (st[ci] !== UNKNOWN) continue;
        if (mineCounts[j] === 0) { revealAt(ci); changed = true; }
        else if (mineCounts[j] === solutions) { st[ci] = KNOWN_MINE; changed = true; }
      }
    }
    return changed;
  };

  // Rule 4: global mine count endgame — if every remaining mine is accounted
  // for, all other unknowns are safe; if unknowns exactly equal remaining
  // mines, they are all mines.
  const countPass = () => {
    let mines = 0;
    const unknown = [];
    for (let i = 0; i < n; i++) {
      if (st[i] === KNOWN_MINE) mines++;
      else if (st[i] === UNKNOWN) unknown.push(i);
    }
    const remaining = MINES - mines;
    let changed = false;
    if (remaining === 0) {
      for (const ci of unknown) { revealAt(ci); changed = true; }
    } else if (remaining === unknown.length && unknown.length) {
      for (const ci of unknown) { st[ci] = KNOWN_MINE; changed = true; }
    }
    return changed;
  };

  while (true) {
    if (solvedFully()) return true;
    if (basicPass()) continue;
    if (subsetPass()) continue;
    if (enumPass()) continue;
    if (countPass()) continue;
    return false; // stuck — the next move would be a guess
  }
}

// Roll boards until one is fully solvable with no guessing. Falls back to the
// last candidate (rare) so first-click never hangs.
export function generateSolvableBoard(safeX, safeY) {
  let last = null;
  for (let attempt = 1; attempt <= MAX_GEN_ATTEMPTS; attempt++) {
    const cand = buildBoard(safeX, safeY);
    last = cand;
    if (isSolvable(cand.mineMap, cand.adjacent, safeX, safeY)) {
      return { ...cand, attempts: attempt, guaranteed: true };
    }
  }
  return { ...last, attempts: MAX_GEN_ATTEMPTS, guaranteed: false };
}

function startBoard(safeX, safeY) {
  const board = generateSolvableBoard(safeX, safeY);
  game.mineMap = board.mineMap;
  game.adjacent = board.adjacent;
  game.started = true;
  game.startedAt = Date.now();
  if (board.guaranteed) {
    console.log(`No-guess board generated in ${board.attempts} attempt(s).`);
  } else {
    console.warn(
      `Could not prove a no-guess board after ${board.attempts} attempts; using best effort.`
    );
  }
}

function reveal(x, y) {
  if (game.over) return;
  if (!game.started) startBoard(x, y);

  const start = idx(x, y);
  if (game.revealed[start] || game.flagged[start]) return;

  if (game.mineMap[start]) {
    // Boom. Reveal every mine and end the game.
    game.over = true;
    game.endedAt = Date.now();
    for (let i = 0; i < game.mineMap.length; i++) {
      if (game.mineMap[i]) game.revealed[i] = true;
    }
    return;
  }

  // Flood-fill: opening a 0-cell cascades to its neighbours.
  const stack = [[x, y]];
  while (stack.length) {
    const [cx, cy] = stack.pop();
    const ci = idx(cx, cy);
    if (game.revealed[ci] || game.flagged[ci]) continue;
    game.revealed[ci] = true;
    if (game.adjacent[ci] === 0) {
      for (const [nx, ny] of neighbors(cx, cy)) {
        if (!game.revealed[idx(nx, ny)]) stack.push([nx, ny]);
      }
    }
  }

  checkWin();
}

function checkWin() {
  for (let i = 0; i < WIDTH * HEIGHT; i++) {
    if (!game.mineMap[i] && !game.revealed[i]) return; // still cells to clear
  }
  game.over = true;
  game.won = true;
  game.endedAt = Date.now();
}

// Chording: on an open numbered cell whose adjacent flag count equals its
// number, reveal every un-flagged neighbour. Reuses reveal(), so a cascade,
// a win, or a boom (if the flags were wrong) all fall out naturally.
function chord(x, y) {
  if (game.over || !game.started) return;
  const i = idx(x, y);
  if (!game.revealed[i] || game.adjacent[i] === 0) return;

  const nbrs = neighbors(x, y);
  const flags = nbrs.filter(([nx, ny]) => game.flagged[idx(nx, ny)]).length;
  if (flags !== game.adjacent[i]) return; // not satisfied — do nothing

  for (const [nx, ny] of nbrs) {
    if (game.over) break;
    if (!game.flagged[idx(nx, ny)]) reveal(nx, ny);
  }
}

// Build the client-facing view. Hidden cells reveal nothing about mines.
function viewState() {
  const cells = new Array(WIDTH * HEIGHT);
  for (let i = 0; i < cells.length; i++) {
    if (game.revealed[i]) {
      cells[i] = game.mineMap && game.mineMap[i] ? "M" : String(game.adjacent[i]);
    } else if (game.flagged[i]) {
      cells[i] = "F";
    } else {
      cells[i] = ".";
    }
  }
  // Clock: seconds since the first click, frozen when the game ends. The client
  // ticks locally between broadcasts and resyncs to `elapsed` on each state.
  const elapsed = game.startedAt
    ? Math.floor(((game.endedAt || Date.now()) - game.startedAt) / 1000)
    : 0;

  return {
    width: WIDTH,
    height: HEIGHT,
    mines: MINES,
    cells,
    over: game.over,
    won: game.won,
    flagsUsed: game.flagged.filter(Boolean).length,
    elapsed,
    running: game.started && !game.over,
  };
}

// ---- Wiring ----
game = createGame();

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer);

app.use(express.static(path.join(__dirname, "public")));

io.on("connection", (socket) => {
  socket.emit("state", viewState());
  io.emit("players", io.engine.clientsCount);

  socket.on("reveal", ({ x, y } = {}) => {
    if (!inBounds(x, y)) return;
    reveal(x, y);
    io.emit("state", viewState());
  });

  socket.on("flag", ({ x, y } = {}) => {
    if (!inBounds(x, y) || game.over) return;
    const i = idx(x, y);
    if (game.revealed[i]) return;
    game.flagged[i] = !game.flagged[i];
    io.emit("state", viewState());
  });

  socket.on("chord", ({ x, y } = {}) => {
    if (!inBounds(x, y)) return;
    chord(x, y);
    io.emit("state", viewState());
  });

  socket.on("reset", () => {
    game = createGame();
    io.emit("state", viewState());
  });

  socket.on("disconnect", () => {
    io.emit("players", io.engine.clientsCount);
  });
});

// Only start listening when run directly (`node server.js`), not when imported
// by tests.
const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const PORT = process.env.PORT || 3000;
  httpServer.listen(PORT, () => {
    console.log(`Minesweeper running on http://localhost:${PORT}`);
  });
}
