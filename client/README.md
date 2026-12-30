# client/

**Vite + TypeScript, two pages.** The game rules are in `CLAUDE.md` in the project root.

| File | Contents |
|---|---|
| `index.html` + `src/phone.ts` + `src/styles/phone.css` | phone (landscape 844×390, follows the Figma screens) |
| `host.html` + `src/host.ts` + `src/styles/host.css` | laptop: all lobbies, one lobby, the game, the winner, the leaderboard |
| `src/ui.ts` + `src/styles/base.css` | shared: potato and heat stages, explosion, deadline bars, leaderboard, messages |
| `src/sound.ts` | laptop sounds, generated in the browser (no audio files) |
| `src/net.ts` | socket.io connection, clock correction, safe localStorage |

```bash
npm run dev           # server on :3000
npm run dev:client    # Vite on :5173 → phone http://<ip>:5173/   laptop http://localhost:5173/host.html?key=<HOST_KEY>
npm run build         # server + client/dist
```

## Server address

- In production the server serves the build from the same address, so the client connects without a URL.
- In development Vite forwards `/socket.io` to `localhost:3000`.
- To work against a deployed server, create `client/.env.local` with `VITE_SERVER_URL=https://YOUR-APP.onrender.com`.

The server accepts connections from `localhost` and the local network (`192.168.x.x`, `10.x.x.x`) on any port,
so a phone on the same Wi-Fi can open the Vite dev server.

## Events

The server sends the **whole state** (`game:state`) after every change. The client only displays it.
Import the types from `shared/events.ts` instead of copying them.

| Event | Who gets it | What it is for |
|---|---|---|
| `leaderboard` | everyone | the leaderboard |
| `host:lobbies` | laptop | list of all lobbies |
| `game:state` | lobby | everything: lobby, who holds the potato, heat (`heat`, `cracking`), step deadline, who is out, winner |
| `player:question` | only the phone holding the potato | question + 4 buttons (also after a miss, always a different question) |
| `player:missed` | only the holder | "Wrong!" / "Time's up!" (`reason`), `wrongStreak` |
| `game:thrown` | lobby | flight animation (`fromId` → `toId`); `auto: true` = the server threw because the holder was too slow |
| `game:eliminated` | lobby | explosion (`reason: 'boom'`) or out after 3 misses in a row (`reason: 'wrong'`) |
| `player:removed` | a phone that is no longer in a lobby | delete the token, back to the join screen |

"Lobby" means the players of that lobby and the laptop watching it.

| Who | Action | When |
|---|---|---|
| phone | `player:join { code, name }` | enters a lobby |
| phone | `player:leave` | before the start or after the end of a game |
| phone | `player:answer { questionId, choice }` → `{ correct }` | `holderStep === 'answering'` and you are the holder |
| phone | `player:throw { targetId }` | `holderStep === 'throwing'` and you are the holder |
| laptop | `host:create` → `{ code }` | new lobby |
| laptop | `host:watch { code }` | start receiving that lobby's `game:*` events |
| laptop | `host:start { code }` | lobby with 2–4 players |
| laptop | `host:reset { code }` | empties the lobby for a new game |
| laptop | `host:close { code }` | closes the lobby |
| laptop | `host:kick { code, playerId }` | only before the start (e.g. an inappropriate name) |
| laptop | `host:clear-leaderboard` | deletes all results |

Every action returns `{ ok: true, ... }` or `{ ok: false, error }`.

## Good to know

- **Token:** if the phone has a valid token on load, the server puts it back into the game. Do not call `player:join` again.
- **Targets:** use `state.validTargets`. The server has already worked them out.
- **No countdown to the explosion:** the fuse is hidden. Show `heat` and `cracking`. The ticking sound follows them too.
- **Clocks differ:** use `ServerClock` from `net.ts` to turn `stepEndsAt` into local time.
- **Phases:** `lobby` → `playing` → `exploded` (3 s pause) → `playing` … → `finished`.
- **Sound** starts only after the first click on the page, because browsers block it before that.
