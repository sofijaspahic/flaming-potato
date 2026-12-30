# Flaming Potato

A real-time multiplayer hot potato quiz about JetBrains IDEs. One host runs the game from a laptop, and players join from their phones by scanning a QR code and typing a lobby code. Each lobby holds 2–4 players, and many lobbies can play at the same time. There is no app to install.

> The original version was built by a team at a hackathon. This repository is my own continuation of that project, with improvements and new features.

## How to play

1. The host creates a lobby on the laptop for each group. Players scan the QR code, then enter the lobby code and a nickname.
2. A random player gets the potato and has to answer a multiple-choice question.
3. After a correct answer, they swipe the potato toward another player.
4. A hidden fuse is burning the whole time. The potato gets visibly hotter, but nobody sees a timer.
5. Whoever holds the potato when it explodes is out. Three wrong answers in a row also knock a player out.
6. The last player standing wins and gets a prize code, shown on both the phone and the laptop.

## Questions

The 48 questions cover JetBrains IDEs: which IDE fits which language, shortcuts, refactoring, debugging, live templates and version control. Shortcuts refer to the default Windows keymap, marked `(Win)` in the game.

This is an independent project and is not affiliated with or endorsed by JetBrains.

## Lobbies and leaderboard

- The host can create up to 30 lobbies, switch between them, and start each one separately. Games in other lobbies keep running.
- "New game" empties a lobby and keeps its code. "Close lobby" removes it.
- A correct answer is worth 10 points, and winning a game adds 50.
- The leaderboard adds up points from every finished game in every lobby. Players are identified by nickname, so the same nickname shares one entry.
- The leaderboard and all lobbies are kept in memory. They are cleared when the server restarts, which includes a free Render service going to sleep.

## Tech stack

- **Server:** Node.js, TypeScript, Express, Socket.IO
- **Client:** TypeScript, Vite
- **Tests:** Vitest

Game state is kept in memory, so no database is needed.

## Project structure

| Path | Contents |
|---|---|
| `server/` | Game logic, Socket.IO server and tests |
| `client/` | Phone screen (`/`) and laptop screen (`/host`) |
| `shared/` | Event types used by both server and client |
| `content/` | Quiz questions, each with a link to its source |
| `scripts/` | Bots for testing without real players |

## Getting started

You need Node.js 20 or newer and npm.

1. Install the dependencies:

   ```sh
   npm install
   ```

2. Copy `.env.example` to `.env` and set your own `HOST_KEY`. Never commit this file.

3. Run the server and the client in two separate terminals:

   ```sh
   npm run dev
   ```

   ```sh
   npm run dev:client
   ```

4. Open the game:
   - Players: `http://localhost:5173/`
   - Host: `http://localhost:5173/host.html?key=<HOST_KEY>`

To test on your own, create a lobby and add bots to it with `npm run bots -- --code ABCD`.

## Tests and build

```sh
npm test
npm run typecheck
npm run build
```

## Deployment

The project includes a `render.yaml` for [Render](https://render.com). Set `HOST_KEY` as an environment variable in the Render dashboard. After deployment, `/` is the player page and `/host?key=<HOST_KEY>` is the host screen.
