import express from "express";
import { createServer } from "http";
import { Server } from "socket.io";
import { fileURLToPath } from "url";
import path from "path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---- Board config ----
const WIDTH = 16;
const HEIGHT = 16;
const MINES = 40;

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

// Place mines after the first click so the first reveal is always safe
// (the clicked cell and its neighbours are kept mine-free).
function placeMines(safeX, safeY) {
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

  game.mineMap = mineMap;
  game.adjacent = adjacent;
  game.started = true;
}

function reveal(x, y) {
  if (game.over) return;
  if (!game.started) placeMines(x, y);

  const start = idx(x, y);
  if (game.revealed[start] || game.flagged[start]) return;

  if (game.mineMap[start]) {
    // Boom. Reveal every mine and end the game.
    game.over = true;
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
  return {
    width: WIDTH,
    height: HEIGHT,
    mines: MINES,
    cells,
    over: game.over,
    won: game.won,
    flagsUsed: game.flagged.filter(Boolean).length,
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

  socket.on("reset", () => {
    game = createGame();
    io.emit("state", viewState());
  });

  socket.on("disconnect", () => {
    io.emit("players", io.engine.clientsCount);
  });
});

const PORT = process.env.PORT || 3000;
httpServer.listen(PORT, () => {
  console.log(`Minesweeper running on http://localhost:${PORT}`);
});
