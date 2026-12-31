import { useCallback, useEffect, useRef, useState } from "react";
import { Client, ErrorCode, MatchMakeError, type Room } from "@colyseus/sdk";
import {
  CAMP_PROMPT,
  CHOICE_RESULTS,
  DEFEAT,
  INTRO_LINES,
  VICTORY,
  canStart,
  voters,
  ROLE_ORDER,
  ROLES,
  type AbilityDefinition,
  type ClientCommand,
  type GameSnapshot,
  type GameState,
  type PlayerState,
  type RoleId
} from "@adg/game-core";

const TOKEN_KEY = "adg-reconnection-token";
const endpoint = import.meta.env.VITE_SERVER_URL
  ?? (window.location.port === "5173" ? "http://localhost:2567" : window.location.origin);

export function App() {
  const roomRef = useRef<Room | null>(null);
  const [game, setGame] = useState<GameSnapshot | null>(null);
  const [status, setStatus] = useState<"connecting" | "connected" | "disconnected">("disconnected");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!error) return;
    const timer = window.setTimeout(() => setError(""), 4200);
    return () => window.clearTimeout(timer);
  }, [error]);

  const attachRoom = useCallback((room: Room) => {
    roomRef.current = room;
    room.reconnection.minUptime = 0;
    room.reconnection.maxEnqueuedMessages = 0;
    function sync() {
      if (roomRef.current !== room) return;
      try {
        localStorage.setItem(TOKEN_KEY, room.reconnectionToken);
      } catch {
        setError("Browser storage is unavailable. Refreshing may lose your seat.");
      }
      room.send("request-state");
    }
    room.onMessage("game-state", (next: GameSnapshot) => {
      if (roomRef.current !== room) return;
      setGame(structuredClone(next));
      setStatus("connected");
    });
    room.onMessage("game-error", (payload: { message: string }) => {
      if (roomRef.current === room) setError(payload.message);
    });
    room.onDrop(() => {
      if (roomRef.current === room) setStatus("connecting");
    });
    // SDK 0.18 rotates the token and acknowledges the join after onReconnect.
    room.onReconnect(() => queueMicrotask(sync));
    room.onLeave(() => {
      if (roomRef.current !== room) return;
      forgetToken(room.reconnectionToken);
      setStatus("disconnected");
      setGame(null);
      setError("Connection to the party ended.");
      roomRef.current = null;
    });
    sync();
  }, []);

  useEffect(() => {
    const token = savedToken();
    let cancelled = false;
    if (token !== null && !/^[A-Z0-9]{4}:[^:\s]+$/.test(token)) {
      forgetToken(token);
      setError("The saved party token is invalid.");
    } else if (token) {
      setStatus("connecting");
      new Client(endpoint).reconnect(token).then((room) => {
        if (cancelled) void room.leave();
        else attachRoom(room);
      }).catch((reason: unknown) => {
        if (cancelled) return;
        setStatus("disconnected");
        if (reconnectRejected(reason)) {
          forgetToken(token);
          setError("Your previous party seat is no longer available.");
        } else {
          setError("Could not reconnect. Reload to retry within the 30-second window.");
        }
      });
    }
    return () => {
      cancelled = true;
      const room = roomRef.current;
      roomRef.current = null;
      if (room) void room.leave();
    };
  }, [attachRoom]);

  async function connect(mode: "create" | "join", name: string, roomCode?: string) {
    if (status === "connecting" || roomRef.current) return;
    setError("");
    setStatus("connecting");
    try {
      const client = new Client(endpoint);
      const room = mode === "create"
        ? await client.create("party", { name })
        : await client.joinById(roomCode!.trim(), { name });
      attachRoom(room);
    } catch (connectionError) {
      setStatus("disconnected");
      const message = connectionError instanceof Error ? connectionError.message : "";
      if (message.includes("not found")) setError("Party not found. Check the four-character code.");
      else if (message.includes("is locked")) setError("This party is full or already adventuring.");
      else setError(message || "Could not reach that party.");
    }
  }

  function send(command: ClientCommand) {
    if (status === "connected") roomRef.current?.send("command", command);
  }

  function leave() {
    const room = roomRef.current;
    if (!room) return;
    roomRef.current = null;
    forgetToken(room.reconnectionToken);
    void room.leave();
    setError("");
    setGame(null);
    setStatus("disconnected");
  }

  const selfId = roomRef.current?.sessionId ?? "";

  return (
    <main className="app-shell">
      <Header key={game?.roomId} game={game} status={status} onLeave={leave} />
      {error && <div className="toast" role="alert">{error}</div>}
      {game && status === "connecting" && <div className="toast" role="status">Reconnecting to your party…</div>}
      <div inert={Boolean(game && status !== "connected")}>
        {!game ? (
          <Landing onConnect={connect} connecting={status === "connecting"} />
        ) : game.phase === "lobby" ? (
          <Lobby game={game} selfId={selfId} send={send} />
        ) : game.phase === "intro" ? (
          <Story game={game} selfId={selfId} send={send} />
        ) : game.phase === "party-choice" || game.phase === "choice-result" ? (
          <PartyChoice game={game} selfId={selfId} send={send} />
        ) : game.phase === "tutorial-battle" || game.phase === "final-battle" ? (
          <Battle key={game.battle!.deadline} game={game} selfId={selfId} send={send} />
        ) : (
          <Ending game={game} selfId={selfId} send={send} />
        )}
      </div>
    </main>
  );
}

function reconnectRejected(reason: unknown): boolean {
  if (!(reason instanceof MatchMakeError)) return false;
  // SDK 0.18 also forwards HTTP status codes as matchmaking codes. Gateways
  // can return 522 or 524, so require a matching Colyseus rejection message.
  if (reason.code === ErrorCode.MATCHMAKE_INVALID_ROOM_ID) {
    return reason.message.endsWith(" has been disposed.");
  }
  return reason.code === ErrorCode.MATCHMAKE_EXPIRED && [
    "reconnection token invalid or expired.",
    "seat reservation expired.",
    "bad reconnection token",
    "already consumed",
    "failed to reconnect"
  ].includes(reason.message);
}

function savedToken() {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

function forgetToken(token: string) {
  try {
    if (savedToken() === token) localStorage.removeItem(TOKEN_KEY);
  } catch {
    // Leaving the room still works with storage disabled.
  }
}

function Header({ game, status, onLeave }: { game: GameState | null; status: string; onLeave: () => void }) {
  const [copyStatus, setCopyStatus] = useState("");
  useEffect(() => {
    if (!copyStatus) return;
    const timer = window.setTimeout(() => setCopyStatus(""), 3000);
    return () => window.clearTimeout(timer);
  }, [copyStatus]);

  async function copyCode() {
    if (!game) return;
    try {
      await navigator.clipboard.writeText(game.roomId);
      setCopyStatus("Party code copied.");
    } catch {
      setCopyStatus(`Share this party code manually — ${game.roomId}`);
    }
  }

  return (
    <header className="topbar">
      <div className="brand-lockup">
        <img src="/assets/logo.png" alt="" />
        <div><span>Ankle Deep Games</span><strong>MYSTIC TAVERN</strong></div>
      </div>
      {game && (
        <div className="room-meta">
          <span className={`connection-dot ${status}`} />
          <span>Party code <button className="code" aria-label={`Copy party code ${game.roomId}`} onClick={copyCode}>{game.roomId}</button></span>
          {copyStatus && <span className="toast" role="status">{copyStatus}</span>}
          <button className="text-button" disabled={status !== "connected"} onClick={onLeave}>Leave</button>
        </div>
      )}
    </header>
  );
}

function Landing({ onConnect, connecting }: { onConnect: (mode: "create" | "join", name: string, code?: string) => void; connecting: boolean }) {
  const [name, setName] = useState("");
  const [code, setCode] = useState("");
  const [joinError, setJoinError] = useState("");

  function handleJoin() {
    if (!name.trim()) {
      setJoinError("Please enter your traveler name.");
      return;
    }

    if (!code.trim()) {
      setJoinError("Please enter a party code.");
      return;
    }

    if (!/^[A-Z0-9]{4}$/.test(code)) {
      setJoinError("Enter a four-character party code using letters and numbers.");
      return;
    }

    setJoinError("");
    onConnect("join", name.trim(), code.trim());
  }

  return (
    <section className="landing panel">
      <div className="landing-copy">
        <p className="eyebrow">A four-player cooperative RPG</p>
        <h1>One night.<br />Four strangers.<br /><em>No polling.</em></h1>
        <p>Choose a hero, decide together, and lock in each combat round at the same time. One party code gets everyone into the same living game.</p>
        <div className="feature-row"><span>4 players</span><span>10 minutes</span><span>1 shared fate</span></div>
      </div>
      <div className="join-card">
        <label htmlFor="traveler-name">Traveler name</label>
        <input id="traveler-name" autoFocus maxLength={18} value={name} onChange={(event) => { setName(event.target.value); setJoinError(""); }} placeholder="Dobby" />
        <button className="primary" disabled={connecting || !name.trim()} onClick={() => onConnect("create", name)}>
          {connecting ? "Opening the door…" : "Create a party"}
        </button>
        <div className="divider"><span>or join friends</span></div>
        <label htmlFor="party-code">Party code</label>
        <div className="join-row">
          <input
            id="party-code"
            value={code}
            autoComplete="off"
            placeholder="ABCD"
            onChange={(event) => {
              setCode(event.target.value.trim().toUpperCase());
              setJoinError("");
            }}
          />
          <button disabled={connecting} onClick={handleJoin}>Join</button>
        </div>
        {joinError && (
          <p className="join-error" role="alert">
            {joinError}
          </p>
        )}
      </div>
    </section>
  );
}

function Lobby({ game, selfId, send }: GameScreenProps) {
  const self = game.players[selfId];
  const players = Object.values(game.players);
  const isHost = game.hostId === selfId;
  const available = (roleId: RoleId) => !players.some((player) => player.id !== selfId && player.roleId === roleId);
  const ready = canStart(game);
  return (
    <section className="game-page">
      <div className="section-heading">
        <div><p className="eyebrow">Party assembly</p><h1>Choose who answers the crystal.</h1></div>
        <span className="seat-count">{players.length} / 4 seats</span>
      </div>
      <div className="role-grid">
        {ROLE_ORDER.map((roleId) => {
          const role = ROLES[roleId];
          const selected = self?.roleId === roleId;
          const claimedBy = players.find((player) => player.id !== selfId && player.roleId === roleId);
          return (
            <button key={roleId} className={`role-card ${selected ? "selected" : ""}`} disabled={!available(roleId) || self?.ready} onClick={() => send({ type: "choose-character", roleId, portrait: self?.portrait ?? "female" })}>
              <img src={portraitPath(roleId, claimedBy?.portrait ?? self?.portrait ?? "female")} alt={`${role.name} character`} />
              <div><span className="role-name">{role.name}</span><p>{role.tagline}</p><small>{role.maxHp} HP · {role.maxMp} MP · {role.speed} SPD</small></div>
              {claimedBy && <span className="claimed">Claimed by {claimedBy.name}</span>}
            </button>
          );
        })}
      </div>
      <div className="lobby-footer panel">
        <div className="party-seats">
          {[0, 1, 2, 3].map((index) => <Seat key={index} player={players[index]} hostId={game.hostId} />)}
        </div>
        <div className="ready-controls">
          {self?.roleId && (
            <div className="portrait-toggle" aria-label="Portrait selection">
              {(["female", "male"] as const).map((portrait) => (
                <button key={portrait} className={self.portrait === portrait ? "active" : ""} disabled={self.ready} onClick={() => send({ type: "choose-character", roleId: self.roleId!, portrait })}>{portrait === "female" ? "Portrait A" : "Portrait B"}</button>
              ))}
            </div>
          )}
          <button className="primary" disabled={!self?.roleId} onClick={() => send({ type: "set-ready", ready: !self?.ready })}>{self?.ready ? "Not ready" : "Ready up"}</button>
          {isHost && <button className="gold" disabled={!ready} onClick={() => send({ type: "start-game" })}>{ready ? "Begin the adventure" : "Waiting for four ready heroes"}</button>}
          {!isHost && <span className="hint">The party leader will begin when everyone is ready.</span>}
        </div>
      </div>
    </section>
  );
}

function Seat({ player, hostId }: { player: PlayerState | undefined; hostId: string | null }) {
  if (!player) return <div className="seat empty"><span>Open seat</span></div>;
  return <div className={`seat ${player.ready ? "ready" : ""}`}><span>{player.name}{player.id === hostId ? " ★" : ""}</span><small>{player.roleId ? ROLES[player.roleId].name : "Choosing…"} · {!player.connected ? "Reconnecting…" : player.ready ? "Ready" : "Not ready"}</small></div>;
}

function Story({ game, selfId, send }: GameScreenProps) {
  const line = INTRO_LINES[Math.min(game.introIndex, INTRO_LINES.length - 1)]!;
  const isHost = game.hostId === selfId;
  return (
    <section className="story-stage">
      <img className="scene-background" src="/assets/setting-alley.png" alt="A rain-darkened fantasy alley" />
      <div className="story-party">{Object.values(game.players).map((player) => <MiniPortrait key={player.id} player={player} />)}</div>
      <div className="dialogue-box">
        <img src={line.speaker === "Old Man" ? "/assets/old-man.png" : line.speaker === "Drunk Man" ? "/assets/drunk-man-1.png" : "/assets/logo.png"} alt="" />
        <div><p className="eyebrow">{line.speaker}</p><p className="dialogue-line">{line.text}</p></div>
        {isHost ? <button className="gold" onClick={() => send({ type: "advance-story", introIndex: game.introIndex })}>{game.introIndex === INTRO_LINES.length - 1 ? "Stand together" : "Continue"}</button> : <span className="hint">Following the party leader…</span>}
      </div>
    </section>
  );
}

function PartyChoice({ game, selfId, send }: GameScreenProps) {
  const resolved = game.phase === "choice-result";
  const eligible = voters(game);
  const voteCount = eligible.filter(player => game.votes[player.id]).length;
  const canVote = eligible.some(player => player.id === selfId);
  const selfVote = game.votes[selfId];
  return (
    <section className="choice-page panel">
      <div className="choice-copy">
        <p className="eyebrow">The party decides</p>
        <h1>{resolved ? (game.resolvedChoice === "all-rest" ? "The party sleeps." : "The watch rotates.") : "How will you meet the night?"}</h1>
        <p>{resolved
          ? CHOICE_RESULTS[game.resolvedChoice!]
          : `${CAMP_PROMPT} Every living hero votes. Ties follow the leader’s vote, or rotate the watch if the leader cannot vote.`}</p>
      </div>
      {!resolved ? (
        <div className="choice-grid">
          <button disabled={!canVote} className={selfVote === "all-rest" ? "selected" : ""} onClick={() => send({ type: "cast-vote", choiceId: "all-rest" })}><strong>All rest</strong><span>Fully restore living heroes’ HP and MP. The Sovereign gains a minion.</span></button>
          <button disabled={!canVote} className={selfVote === "rotate-watch" ? "selected" : ""} onClick={() => send({ type: "cast-vote", choiceId: "rotate-watch" })}><strong>Rotate the watch</strong><span>Living heroes regain 45% of maximum HP and MP and face the Sovereign alone.</span></button>
          <p className="vote-status">{!canVote && "You have fallen. "}{voteCount} / {eligible.length} votes cast</p>
        </div>
      ) : game.hostId === selfId ? (
        <button className="gold final-continue" onClick={() => send({ type: "continue-after-choice" })}>Face the Sovereign</button>
      ) : <span className="hint">The party leader is advancing the story…</span>}
    </section>
  );
}

function Battle({ game, selfId, send }: GameScreenProps) {
  const self = game.players[selfId];
  const role = self?.roleId ? ROLES[self.roleId] : null;
  const [abilityId, setAbilityId] = useState(self?.action?.abilityId ?? "");
  const [targetId, setTargetId] = useState(self?.action?.targetId ?? "");
  const { round, deadline } = game.battle!;
  const remaining = useRoundSeconds(deadline - game.serverTime);
  const ability = role?.abilities.find((candidate) => candidate.id === abilityId);
  const defaultTarget = ability?.target === "self" ? selfId
    : ability?.target === "ally" ? selfId
    : ability?.target === "enemy" ? game.battle?.enemies.find((enemy) => enemy.hp > 0)?.id ?? ""
    : "";
  const chosenTarget = targetId || defaultTarget;
  const locked = Boolean(self?.action);
  const lockedCount = Object.values(game.players).filter((player) => player.hp > 0 && player.action).length;
  const aliveCount = Object.values(game.players).filter((player) => player.hp > 0).length;

  function lockAction() {
    if (!ability) return;
    send({ type: "combat-action", round, deadline, action: { abilityId: ability.id, ...(chosenTarget ? { targetId: chosenTarget } : {}) } });
  }

  return (
    <section className="battle-page">
      <div className="battle-topline"><div><p className="eyebrow">{game.battle?.id === "alley-brawl" ? "Lantern Alley" : "The ruined watch-house"}</p><h1>Round {round}</h1></div><span className="round-timer"><b>{remaining}</b> seconds to lock</span><span className="lock-count">{lockedCount}/{aliveCount} locked</span></div>
      <div className="battlefield panel">
        <div className="unit-line enemies">
          {game.battle?.enemies.map((enemy) => <UnitCard key={enemy.id} name={enemy.name} image={`/assets/${enemy.kind}.png`} hp={enemy.hp} maxHp={enemy.maxHp} defeated={enemy.hp <= 0} />)}
        </div>
        <div className="versus-mark">VS</div>
        <div className="unit-line party">
          {Object.values(game.players).map((player) => <PlayerUnit key={player.id} player={player} active={player.id === selfId} />)}
        </div>
      </div>
      <div className="battle-console">
        <div className="action-picker panel">
          <div className="console-title"><div><p className="eyebrow">Your action</p><h2>{self?.hp ? (locked ? "Action locked" : "Choose together") : "You have fallen"}</h2></div>{locked && <span className="locked-badge">Ready</span>}</div>
          {self && self.hp > 0 && role && (
            <>
              <div className="ability-grid">{role.abilities.map((candidate) => <button key={candidate.id} className={abilityId === candidate.id ? "selected" : ""} disabled={candidate.mpCost > self.mp} onClick={() => { setAbilityId(candidate.id); setTargetId(""); }}><strong>{candidate.name}</strong><span>{candidate.description}</span><small>{candidate.mpCost ? `${candidate.mpCost} MP` : "Free"}</small></button>)}</div>
              {ability && <TargetPicker ability={ability} game={game} selfId={selfId} targetId={chosenTarget} setTargetId={setTargetId} />}
              <button className="gold lock-button" disabled={remaining === 0 || !ability || (ability.target !== "all-enemies" && !chosenTarget)} onClick={lockAction}>{locked ? "Change locked action" : "Lock action"}</button>
            </>
          )}
        </div>
        <EventLog game={game} />
      </div>
    </section>
  );
}

function TargetPicker({ ability, game, selfId, targetId, setTargetId }: { ability: AbilityDefinition; game: GameState; selfId: string; targetId: string; setTargetId: (id: string) => void }) {
  if (ability.target === "all-enemies") return <p className="target-note">Targets every living enemy.</p>;
  if (ability.target === "self") return <p className="target-note">Targets you.</p>;
  const targets = ability.target === "ally"
    ? Object.values(game.players).filter((player) => player.hp > 0)
    : game.battle!.enemies.filter((enemy) => enemy.hp > 0);
  return <div className="target-row"><span>Target</span>{targets.map((target) => <button key={target.id} className={targetId === target.id ? "selected" : ""} onClick={() => setTargetId(target.id)}>{"roleId" in target ? (target.id === selfId ? "Yourself" : target.name) : target.name}</button>)}</div>;
}

function UnitCard({ name, image, hp, maxHp, defeated }: { name: string; image: string; hp: number; maxHp: number; defeated?: boolean }) {
  return <div className={`unit-card ${defeated ? "defeated" : ""}`}><img src={image} alt={name} /><strong>{name}</strong><Meter value={hp} max={maxHp} kind="hp" /><small>{hp} / {maxHp} HP</small></div>;
}

function PlayerUnit({ player, active }: { player: PlayerState; active: boolean }) {
  const role = player.roleId ? ROLES[player.roleId] : null;
  return (
    <div className={`unit-card player-unit ${active ? "active" : ""} ${player.hp <= 0 ? "defeated" : ""}`}>
      <img src={player.roleId ? portraitPath(player.roleId, player.portrait) : "/assets/logo.png"} alt="" />
      <strong>{player.name}</strong>
      <small>{role?.name}</small>
      {!player.connected && <small>{player.departed ? "Left" : "Reconnecting…"}</small>}
      {role && <>
        <Meter value={player.hp} max={role.maxHp} kind="hp" />
        <small>{player.hp} / {role.maxHp} HP</small>
        <Meter value={player.mp} max={role.maxMp} kind="mp" />
        <small>{player.mp} / {role.maxMp} MP</small>
      </>}
    </div>
  );
}

function Meter({ value, max, kind }: { value: number; max: number; kind: "hp" | "mp" }) {
  const width = Math.max(0, Math.min(100, (value / max) * 100));
  return <span className={`meter ${kind}`} role="meter" aria-valuemin={0} aria-valuemax={max} aria-valuenow={value} aria-label={`${value} of ${max} ${kind.toUpperCase()}`}><i style={{ width: `${width}%` }} /></span>;
}

function EventLog({ game }: { game: GameState }) {
  return <aside className="event-log panel"><p className="eyebrow">The round unfolds</p><div>{game.events.slice(-7).reverse().map((entry) => <p key={entry.id} className={entry.tone}>{entry.message}</p>)}</div></aside>;
}

// Battle remounts at each new deadline. Anchor once to the server's remaining
// time so clock skew and subsequent state broadcasts cannot extend the round.
function useRoundSeconds(milliseconds: number) {
  const [end] = useState(() => performance.now() + milliseconds);
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(performance.now()), 250);
    return () => window.clearInterval(timer);
  }, []);
  return Math.max(0, Math.ceil((end - now) / 1000));
}

function Ending({ game, selfId, send }: GameScreenProps) {
  return (
    <section className={`ending panel ${game.victory ? "victory" : "defeat"}`}>
      <p className="eyebrow">The tracer bullet lands</p>
      <h1>{game.victory ? "Dawn reaches the alley." : "The dark wins this run."}</h1>
      <p>{game.victory ? VICTORY : DEFEAT}</p>
      <div className="ending-party">{Object.values(game.players).map((player) => <div key={player.id}><img src={player.roleId ? portraitPath(player.roleId, player.portrait) : "/assets/logo.png"} alt="" /><strong>{player.name}</strong><span>{player.roleId ? ROLES[player.roleId].name : "Traveler"} · {player.hp} HP</span></div>)}</div>
      <div className="run-summary"><span>Party choice <b>{!game.resolvedChoice ? "No vote reached" : game.resolvedChoice === "all-rest" ? "All rest" : "Rotate watch"}</b></span><span>Outcome <b>{game.victory ? "Sovereign defeated" : "Party defeated"}</b></span></div>
      {game.hostId === selfId ? <button className="gold" onClick={() => send({ type: "play-again" })}>Gather the party again</button> : <span className="hint">Waiting for the party leader…</span>}
    </section>
  );
}

function MiniPortrait({ player }: { player: PlayerState }) {
  return <div><img src={player.roleId ? portraitPath(player.roleId, player.portrait) : "/assets/logo.png"} alt="" /><span>{player.name}</span></div>;
}

function portraitPath(roleId: RoleId, portrait: "male" | "female") {
  return `/assets/${roleId.toUpperCase().replace("-", "")}-${portrait.toUpperCase()}.png`;
}

interface GameScreenProps {
  game: GameSnapshot;
  selfId: string;
  send: (command: ClientCommand) => void;
}
