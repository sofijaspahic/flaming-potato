# Flaming Potato

A multiplayer hot potato quiz about JetBrains IDEs. A host runs games from a laptop, and players join from their phones.
Whoever holds the potato must answer a question correctly to throw it on.
When the fuse burns out, the player holding it is out. The last one left wins.

## Game rules

The numbers live in `GAME_RULES` (`shared/events.ts`). If you change a rule, update this section and the README too.

- **2–4 players per lobby**, at most `MAX_LOBBIES` lobbies at the same time. Lobbies and games are kept in memory.
- **Lobbies:** the host creates them on the laptop (`host:create`). The QR code of a lobby opens `/?code=ABCD`, so the player only types
  a nickname. The QR code on the home screen opens `/`, where the code is typed by hand.
  The laptop watches one lobby (`host:watch`) while the others keep playing. `host:reset` empties a lobby and keeps its code, `host:close` deletes it.
- **Hidden fuse:** a round lasts a random **25–35 s**, and that duration is **never sent** to clients.
  Instead of a timer, the potato shows how hot it is: `heat` 0–3 (thresholds at about 40/70/88% of the fuse, ±6%), and `cracking` for the last second.
  When the fuse burns out, the holder is out (`game:eliminated`, reason `boom`).
- At the start of a round a **random** living player gets the potato.
- A question has **4 choices** and a **9 s** deadline (a timeout is a wrong answer).
  A wrong answer → **a new, different question right away** (the fuse keeps burning). Questions are not repeated in a game while new ones are left.
- **3 misses in a row** (with the same potato) → the player is out (reason `wrong`). A correct answer and every new potato reset the counter.
  The fuse keeps burning, and after 1.2 s a random living player gets the potato.
- After a correct answer the holder has **3 s to throw to any living player**, including the one it came from.
  If they do not throw, the server throws to a random valid target (`game:thrown` with `auto: true`).
- On the phone the potato is thrown with a **flick** toward a player, not a tap. Deadlines are thin bars, not numbers.
- **The potato cannot be thrown to a disconnected player.** The holder must never be left without a target: if nobody else is connected, any living player is allowed.
- The server computes the allowed targets and sends them as `validTargets`. The client only displays them.
- Lost connection: a player comes back with a token (localStorage). The fuse and the deadlines keep running.
- **In the lobby,** a player who is disconnected for more than 20 s loses their place. Players who are disconnected at the start are removed.
- **Points:** `POINTS_CORRECT` for a correct answer, `POINTS_WIN` for winning. Only finished games count toward the leaderboard.
- Winner: a short `winCode` is shown on both the phone and the laptop, so the host can compare them.

## Structure

| Folder | Contents |
|---|---|
| `server/` | Node + TypeScript + Socket.IO: game logic, lobbies, leaderboard, tests |
| `client/` | Laptop screen (`/host`) and phone screen (`/`), animations, sound. See `client/README.md` |
| `content/` | `questions.json` |
| `shared/events.ts` | The **contract**: socket events and types used by the server, the client and the bots |
| `scripts/` | Bots for testing |

## Contract (shared/events.ts)

The single source of truth for socket events and types. The client imports it directly.

- Connection: `io(url, { auth: { role: 'host', hostKey } })` or `{ role: 'player', token }`.
- The server **sends the whole state** (`game:state`) after every change. The client displays it and computes no logic.
- `game:*` events reach only the players of that lobby and the laptop watching it.
- The correct answer is **never** sent to a client (`QuestionDTO` has no `answer`).
- Deadline of the holder's step: `stepEndsAt` + `stepMs` + `serverNow` (corrects the difference between the clocks).
  The end of the fuse is not sent, only `heat` and `cracking`.
- Every client action returns an `Ack`: `{ ok: true, ... }` or `{ ok: false, error: ErrorCode }`.

## Leaderboard

- `server/src/leaderboard.ts` keeps the list in memory and adds up points by nickname (case-insensitive).
- With `DATABASE_URL` set, `server/src/postgres-store.ts` also saves it to Postgres. The table is created automatically.
  Saving runs in the background and is retried, so a game never waits for the database.
- Without `DATABASE_URL` the list is cleared on restart. The host can clear it at any time (`host:clear-leaderboard`).

## Question format (content/questions.json)

```json
{ "id": "q048", "ide": "CLion", "text": "Which build system comes bundled with CLion?",
  "choices": ["CMake", "Maven", "npm", "Webpack"], "answer": 0, "difficulty": 2, "source": "https://…" }
```
- Exactly 4 different choices, `answer` = index 0–3, `difficulty` 1–3, unique `id`.
- Topic: **JetBrains IDEs only**, in English.
- `ide` = the IDE or topic shown on the card. `(Win)` = default Windows keymap. It must not give away the answer.
- `source` = link to the official page that confirms the answer (not sent to clients).
- A question must be answerable in **9 s**: short text, no long code.
- Code goes between backticks; the phone shows it in monospace.
- **Choices are NOT shuffled in the game.** Spread the correct answers evenly over positions 0–3.
- **Check every answer in the official JetBrains documentation.**
- `npm test` checks the format. Run it after every change.

## Commands

```bash
npm install
cp .env.example .env         # set HOST_KEY
npm run dev                  # server on http://localhost:3000 (restarts on changes)
npm run dev:client           # Vite on http://localhost:5173 (phone /, laptop /host.html?key=...), socket goes to :3000
npm test                     # tests (vitest)
npm run typecheck            # server + client
npm run build && npm start   # production: server + client/dist
```

## Bots (testing only)

`scripts/bots.ts` are fake phones that connect like real players, answer (sometimes wrong) and throw the potato.
Their results are recorded on the leaderboard, so do not point them at a server with real results.

```bash
npm run bots -- --code ABCD                     # 3 bots join lobby ABCD on localhost:3000
npm run bots -- --code ABCD --count 2           # 2 bots, you are the third on your phone
npm run bots -- --code ABCD --url https://YOUR-APP.onrender.com
npm run bots -- --start --key <HOST_KEY>        # bots create a lobby and start the game
npm run bots -- --start --loop --key <HOST_KEY> # game after game (for working on the laptop screen)
npm run bots -- --code ABCD --speed 2 --accuracy 0.5   # faster / worse bots
```
After `host:reset` the bots join the lobby again on their own.

## Deployment (Render)

`render.yaml` describes one web service in the Frankfurt region. `HOST_KEY` and the optional `DATABASE_URL` are set in the dashboard.
The server also serves the client from `client/dist` (`/` = phone, `/host` = laptop → `host.html`).
The free plan goes to sleep after about 15 minutes without visitors. Lobbies are then lost; the leaderboard is kept if there is a database.

## Conventions

- Strict TypeScript, ESM (`import ... from './x.js'`, with the `.js` extension).
- `Game.ts` is pure logic without socket.io. Time (`Clock`) and randomness (`random`) are injected, so tests use a fake clock.
- The server is assembled in `server/src/app.ts` (`createGameServer`) and only started in `index.ts`, so tests can run a real server.
- Socket handlers are wrapped in `safe()`: an error must not crash the server in the middle of a game.
- Tests: `game.test.ts` (logic, fake clock), `socket.test.ts` (real server + socket.io clients), `leaderboard.test.ts`, `questions.test.ts`.
- Comments, docs and commit messages are in English.
