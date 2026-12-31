import { EventEmitter } from "node:events";
import { randomInt } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { connectClientToRoom, createAuthContext, getMessageBytes, matchMaker, Protocol } from "colyseus";
import { WebSocketClient } from "@colyseus/ws-transport";
import { INTRO_LINES, ROLE_ORDER, type ClientCommand, type GameState } from "@adg/game-core";
import { GameRoom } from "../src/GameRoom.js";

vi.mock("node:crypto", { spy: true });

beforeEach(async () => {
  vi.useFakeTimers();
  await matchMaker.setup();
  await matchMaker.accept(true);
  matchMaker.defineRoomType("party", GameRoom);
});

afterEach(async () => {
  await matchMaker.gracefullyShutdown();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// Exercise Colyseus reservations, JOIN acknowledgements, message decoding and
// close events with a local socket stand-in so we can advance the room clock.
async function connect(seat: { roomId: string; sessionId: string }, token?: string) {
  const room = matchMaker.getLocalRoomById(seat.roomId)!;
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1, send() {}, close: (code: number) => { socket.emit("close", code); }
  });
  const client = new WebSocketClient(seat.sessionId, socket as unknown as WebSocketClient["ref"]);
  const send = vi.spyOn(client, "send");
  await connectClientToRoom(room, client, createAuthContext({ headers: {} }), token ? { reconnectionToken: token } : {});
  socket.emit("message", Buffer.from([Protocol.JOIN_ROOM]));
  function message(type: string, body?: unknown) {
    socket.emit("message", getMessageBytes.raw(Protocol.ROOM_DATA, type, body));
  }
  return {
    id: seat.sessionId, code: seat.roomId, token: client.reconnectionToken, send,
    command: (body: ClientCommand) => message("command", body),
    state() {
      message("request-state");
      return send.mock.lastCall![1] as GameState;
    },
    drop: () => socket.emit("close", 1006),
    leave: () => socket.emit("message", Buffer.from([Protocol.LEAVE_ROOM]))
  };
}

async function party() {
  const leader = await connect(await matchMaker.create("party", { name: "Leader" }));
  const team = [leader];
  for (const name of ["Mage", "Healer", "Scout"]) {
    team.push(await connect(await matchMaker.joinById(leader.code, { name })));
  }
  team.forEach((p, i) => {
    p.command({ type: "choose-character", roleId: ROLE_ORDER[i]!, portrait: "male" });
    p.command({ type: "set-ready", ready: true });
  });
  return team;
}

function begin(team: Awaited<ReturnType<typeof party>>) {
  team[0]!.command({ type: "start-game" });
  INTRO_LINES.forEach((_, introIndex) => team[0]!.command({ type: "advance-story", introIndex }));
}

it("rerolls a colliding code and releases it on disposal", async () => {
  function forceCode(index: number) {
    const roll: (max: number) => number = randomInt;
    for (let i = 0; i < 4; i++) vi.mocked(roll).mockReturnValueOnce(index);
  }
  forceCode(0);
  const one = await connect(await matchMaker.create("party", { name: "First" }));
  expect(one.code).toBe("AAAA");
  forceCode(0);
  forceCode(1);
  const two = await connect(await matchMaker.create("party", { name: "Second" }));
  expect(two.code).toBe("BBBB");
  expect(Object.keys(one.state().players)).toEqual([one.id]);
  one.leave();
  await vi.advanceTimersByTimeAsync(1_100);
  expect(matchMaker.getLocalRoomById(one.code)).toBeUndefined();
  forceCode(0);
  const three = await connect(await matchMaker.create("party", { name: "Third" }));
  expect(three.code).toBe(one.code);
});

it("rejects invalid names and serializes conflicting claims without changing the winner", async () => {
  const one = await connect(await matchMaker.create("party", { name: "  Host  " }));
  for (const name of ["  ", "A".repeat(19)]) {
    await expect(connect(await matchMaker.joinById(one.code, { name }))).rejects.toThrow(/traveler name/);
  }
  const two = await connect(await matchMaker.joinById(one.code, { name: "Two" }));
  const claim = { type: "choose-character", roleId: "archer", portrait: "male" } as const;
  one.command(claim);
  two.command(claim);
  expect(two.send).toHaveBeenCalledWith("game-error", { message: expect.stringMatching(/claimed/) });
  expect(one.state().players[one.id]).toMatchObject({ name: "Host", roleId: "archer" });
  expect(two.state().players[two.id]!.roleId).toBeNull();
});

it("holds four seats through a drop, restores identity and frees an expired role", async () => {
  const [leader, guest] = await party();
  await expect(matchMaker.joinById(leader!.code, { name: "Extra" })).rejects.toThrow();
  guest!.drop();
  await vi.advanceTimersByTimeAsync(29_999);
  leader!.command({ type: "start-game" });
  expect(leader!.state().phase).toBe("lobby");
  const seat = await matchMaker.reconnect(leader!.code, { reconnectionToken: guest!.token });
  const back = await connect(seat, guest!.token);
  expect(back.id).toBe(guest!.id);
  expect(back.token).not.toBe(guest!.token);
  expect(back.state().players[back.id]).toMatchObject({ connected: true, roleId: "black-mage", ready: true });
  back.drop();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(leader!.state().players[back.id]).toBeUndefined();
  const replacement = await connect(await matchMaker.joinById(leader!.code, { name: "New" }));
  replacement.command({ type: "choose-character", roleId: "black-mage", portrait: "female" });
  expect(replacement.state().players[replacement.id]!.roleId).toBe("black-mage");
});

it("ignores duplicate story beats and transfers leadership exactly once on expiry", async () => {
  const [leader, next] = await party();
  leader!.command({ type: "start-game" });
  leader!.command({ type: "advance-story", introIndex: 0 });
  leader!.command({ type: "advance-story", introIndex: 0 });
  expect(next!.state().introIndex).toBe(1);
  leader!.drop();
  await vi.advanceTimersByTimeAsync(29_999);
  expect(next!.state().hostId).toBe(leader!.id);
  await vi.advanceTimersByTimeAsync(1);
  next!.command({ type: "advance-story", introIndex: 1 });
  expect(next!.state()).toMatchObject({ hostId: next!.id, introIndex: 2 });
  expect(next!.state().events.filter(e => e.message.includes("left the party"))).toHaveLength(1);
  await expect(connect(await matchMaker.joinById(leader!.code, { name: "Late" }))).rejects.toThrow(/begun/);
});

it("resolves once per window and rejects malformed, stale and expired submissions", async () => {
  const team = await party();
  const leader = team[0]!;
  begin(team);
  const { round, deadline } = leader.state().battle!;
  expect(deadline - Date.now()).toBe(20_000);
  leader.command({ type: "unknown" } as unknown as ClientCommand);
  expect(leader.send).toHaveBeenCalledWith("game-error", { message: expect.stringMatching(/malformed/) });
  await vi.advanceTimersByTimeAsync(1_000);
  const lock = { type: "combat-action", round, deadline, action: { abilityId: "paladin-guard" } } as const;
  for (const [index, p] of team.entries()) {
    p.command({ ...lock, action: { abilityId: ["paladin-guard", "arcane-bolt", "light-burst", "quick-shot"][index]!,
      targetId: index === 0 ? p.id : "drunk-1" } });
  }
  leader.command(lock);
  expect(leader.state().players[leader.id]!.action).toBeNull();
  await vi.advanceTimersByTimeAsync(19_000);
  const second = leader.state().battle!;
  expect(second.round).toBe(2);
  expect(second.deadline - Date.now()).toBe(1_000);
  // Advance the wall clock before the queued timeout gets CPU time.
  vi.setSystemTime(second.deadline);
  leader.command({ ...lock, round: 2, deadline: second.deadline });
  expect(leader.state().players[leader.id]!.action).toBeNull();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(leader.state().battle!.round).toBe(3);
});

it("continues after missing actions, a mid-round reconnect and a voter leaving", async () => {
  const team = await party();
  begin(team);
  const [leader, next] = team;
  leader!.drop();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(next!.state().battle!.round).toBe(2);
  const back = await connect(await matchMaker.reconnect(leader!.code, { reconnectionToken: leader!.token }), leader!.token);
  expect(back.state().battle).toEqual(next!.state().battle);
  for (let i = 0; i < 6 && back.state().battle; i++) await vi.advanceTimersByTimeAsync(20_000);
  expect(back.state().phase).toBe("party-choice");
  for (const p of team.slice(1)) p.command({ type: "cast-vote", choiceId: "rotate-watch" });
  back.leave();
  await vi.advanceTimersByTimeAsync(0);
  expect(next!.state()).toMatchObject({ phase: "choice-result", hostId: next!.id, resolvedChoice: "rotate-watch" });
  await vi.advanceTimersByTimeAsync(21_000);
  expect(next!.state().battle).toBeNull();
});

it("survives a missing voter, leader departures at both results, and replay with replacements", async () => {
  const team = await party();
  const [leader, mage, healer, scout] = team;
  begin(team);
  for (let i = 0; i < 6 && leader!.state().battle; i++) await vi.advanceTimersByTimeAsync(20_000);
  mage!.drop();
  for (const p of [leader!, healer!, scout!]) p.command({ type: "cast-vote", choiceId: "all-rest" });
  await vi.advanceTimersByTimeAsync(29_999);
  expect(leader!.state().phase).toBe("party-choice");
  await vi.advanceTimersByTimeAsync(1);
  expect(leader!.state().phase).toBe("choice-result");
  leader!.drop();
  await vi.advanceTimersByTimeAsync(30_000);
  healer!.command({ type: "continue-after-choice" });
  expect(scout!.state().battle!.enemies).toHaveLength(2);
  for (let i = 0; i < 12 && scout!.state().battle; i++) await vi.advanceTimersByTimeAsync(20_000);
  expect(scout!.state().phase).toBe("ending");
  healer!.drop();
  await vi.advanceTimersByTimeAsync(30_000);
  scout!.command({ type: "play-again" });
  expect(scout!.state()).toMatchObject({ phase: "lobby", hostId: scout!.id, battle: null, victory: null });
  expect(Object.keys(scout!.state().players)).toEqual([scout!.id]);
  const guest = await connect(await matchMaker.joinById(scout!.code, { name: "Back" }));
  expect(guest.state().phase).toBe("lobby");
});
