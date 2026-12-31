# Ankle Deep Games: Mystic Tavern

A bare-bones, start-to-finish proof of concept for a simultaneous four-player cooperative browser RPG.

This is the tracer-bullet successor to the original Django prototype. It keeps the character art, tone, party roles, branching decisions, HP/MP combat, and cooperative structure while replacing page requests and two-second polling with one authoritative realtime game room.

## The ten-minute vertical slice

1. One player creates a party and shares the four-character room code.
2. Four players join as guests from separate browsers or devices.
3. Each player claims one unique role: Paladin, Black Mage, White Mage, or Archer.
4. The party follows a short shared introduction in Lantern Alley.
5. Everyone chooses and locks a combat action simultaneously.
6. The server resolves the round by character speed, then executes enemy attacks.
7. After defeating the two alley thugs, living heroes vote to rest or rotate the watch.
8. The winning choice changes both recovery and the composition of the final encounter.
9. The party fights the Arachnid Sovereign.
10. The run ends with a shared victory or defeat summary and can be reset by the party leader.

There are deliberately no accounts, game browser, inventory, equipment progression, campaign save, content management system, matchmaking queue, microservices, or database.

## Architecture

```text
React browser client                 Node.js server
┌────────────────────┐              ┌───────────────────────────┐
│ Existing game art  │              │ Colyseus party room       │
│ Lobby and story UI │  WebSocket   │ - exactly four seats      │
│ Action selection   │◄────────────►│ - validates every command │
│ State rendering    │              │ - owns all game state     │
└────────────────────┘              │ - performs random rolls   │
                                    │ - resolves combat rounds  │
                                    └─────────────┬─────────────┘
                                                  │
                                    ┌─────────────▼─────────────┐
                                    │ Pure TypeScript game core │
                                    │ Content, rules, tests      │
                                    └───────────────────────────┘
```

The client never sends damage values, state patches, phase transitions, or random results. It sends commands such as `choose-character`, `cast-vote`, and `combat-action`. The server validates the command, changes its private game state, and broadcasts a fresh snapshot to the party.

Each party is one in-memory Colyseus room. Temporary disconnects receive a thirty-second reconnection window. Matches intentionally do not survive a server restart; persistence is a follow-up decision, not tracer-bullet infrastructure.

## Project layout

```text
apps/
  web/                 React 19, Vite, responsive game UI, retained artwork
  server/              Node.js, Colyseus, WebSocket room, command validation
packages/
  game-core/           Framework-free game state, rules, content, unit tests
e2e/                   Four-browser journeys, validation and reconnection
```

## Run locally

Requirements:

- Node.js 24 or newer
- pnpm 10.12.1 (Corepack can provide it)

```bash
corepack enable
pnpm install
pnpm dev
```

Open `http://127.0.0.1:5173`. Create a party and join with the displayed code from three other devices or isolated browser profiles. Tabs and private windows can share a reconnection token, so use one seat per profile.

The Vite client runs on port `5173` during development. The Colyseus HTTP and WebSocket server runs on port `2567`.

## Verification

```bash
pnpm typecheck
pnpm test
pnpm build
pnpm exec playwright install chromium
pnpm test:e2e
```

The tests cover deterministic game rules, Colyseus room lifecycles with a controlled clock, and Chromium playthroughs. The four-browser journey exercises both camp choices, shared victories, reloading and replay on phone, tablet and desktop layouts.

## Production container

The production server serves both the compiled React files and Colyseus from one process and one port:

```bash
docker build -t ankle-deep-games .
docker run --rm -p 2567:2567 ankle-deep-games
```

Then open `http://localhost:2567`.

Any production host must support long-lived WebSocket connections. Because active matches are in memory, run one server instance for this proof of concept. Horizontal scaling and durable match snapshots should be designed together if the game grows beyond the prototype.

## Game rules

- All four players must be connected, have distinct roles and be ready. The leader starts the game, advances dialogue and resets the room at the ending.
- Living heroes can revise their action until everyone locks or the twenty-second window closes. The server fills missing actions with free basic attacks, including for disconnected players.
- Heroes act from highest to lowest speed, then living enemies do the same. A defeated target cancels the attack without spending MP or switching targets. The last enemy falling ends the battle immediately.
- The Paladin can guard for one round, the Black Mage can spend MP for burst damage, the White Mage can heal any living ally, and the Archer can damage the whole enemy line.
- Living heroes vote at camp. Votes can change until the last ballot arrives. A tie follows the leader’s vote, defaulting to `Rotate the watch` if the leader has no vote.
- `All rest` fully restores living heroes and adds a minion to the final battle. `Rotate the watch` adds 45% of maximum HP and MP, rounded and capped, and leaves the Sovereign alone. Neither choice revives fallen heroes.

### Losing a connection

A temporary drop reserves the seat, leadership and any pending vote for thirty seconds. Reopen the game in the same browser profile to resume. Selecting **Leave** or letting the reservation expire passes leadership to the next connected player. If everyone is offline, the first to return takes over when leadership is vacant.

In the lobby a departure frees the role. During a run the character stays in combat, submitted actions and votes stand, and the party stops waiting for an uncast ballot. Replay releases departed seats and retains the other players’ characters and portraits. Everyone must ready up again.

## What happened to Django?

The Django implementation was intentionally removed from the active feature branch instead of being incrementally converted. Its request handlers, templates, polling loops, database models, seed script, and deployment notes remain available in Git history on `main` before this rewrite.

An additional preservation branch, `archive/django-prototype-as-found-2024`, captures the two uncommitted lines that were present in the working tree when the rewrite began. The ignored local `db.sqlite3` was left untouched and was not committed because it contains local account and session data. All artwork used by this vertical slice was copied into `apps/web/public/assets` before the legacy tree was removed.

## Deliberate next decisions

Do not add these automatically. Validate the game first.

- Whether simultaneous planning is actually more fun than individual speed turns
- Whether the party vote should show selections before everyone locks
- Whether reconnecting players need durable sessions across server restarts
- Whether the battle presentation needs Phaser/PixiJS or should remain DOM-based
- Whether story content should move from TypeScript into Ink
- Whether accounts, matchmaking, progression, and saved campaigns are worth the operational cost
