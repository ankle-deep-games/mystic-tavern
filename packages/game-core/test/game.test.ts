import { describe, expect, it } from "vitest";
import {
  addPlayer,
  advanceStory,
  canStart,
  castVote,
  chooseCharacter,
  continueAfterChoice,
  createGame,
  INTRO_LINES,
  removePlayer,
  resetGame,
  setConnected,
  ROLES,
  resolveRound,
  setReady,
  startGame,
  submitAction
} from "../src/index.js";

function readyParty() {
  const state = createGame("ROOM123");
  const roles = ["paladin", "black-mage", "white-mage", "archer"] as const;
  roles.forEach((role, index) => {
    const id = `p${index + 1}`;
    addPlayer(state, id, `Player ${index + 1}`);
    chooseCharacter(state, id, role, index % 2 ? "male" : "female");
    setReady(state, id, true);
  });
  return state;
}

function lockBasicActions(state: ReturnType<typeof readyParty>) {
  const enemyId = state.battle!.enemies.find((enemy) => enemy.hp > 0)!.id;
  submitAction(state, "p1", { abilityId: "paladin-strike", targetId: enemyId });
  submitAction(state, "p2", { abilityId: "arcane-bolt", targetId: enemyId });
  submitAction(state, "p3", { abilityId: "light-burst", targetId: enemyId });
  return submitAction(state, "p4", { abilityId: "quick-shot", targetId: enemyId });
}

describe("tracer-bullet game", () => {
  it("requires exactly four unique ready characters", () => {
    const state = readyParty();
    expect(canStart(state)).toBe(true);
    expect(() => chooseCharacter(state, "p2", "paladin", "male")).toThrow(/already claimed/);
  });

  it("runs from lobby through choice and final victory", () => {
    const state = readyParty();
    startGame(state, "p1");
    for (let index = 0; index < INTRO_LINES.length; index += 1) advanceStory(state, "p1", 1_000);
    expect(state.phase).toBe("tutorial-battle");

    while (state.phase === "tutorial-battle") {
      expect(lockBasicActions(state)).toBe(true);
      resolveRound(state, () => 0.99, 2_000);
    }
    expect(state.phase).toBe("party-choice");

    castVote(state, "p1", "rotate-watch");
    castVote(state, "p2", "rotate-watch");
    castVote(state, "p3", "all-rest");
    expect(castVote(state, "p4", "all-rest")).toBe(true);
    expect(state.resolvedChoice).toBe("rotate-watch");

    continueAfterChoice(state, "p1", 3_000);
    expect(state.battle?.enemies).toHaveLength(1);
    while (state.phase === "final-battle") {
      expect(lockBasicActions(state)).toBe(true);
      resolveRound(state, () => 0.99, 4_000);
    }
    expect(state.phase).toBe("ending");
    expect(state.victory).toBe(true);
  });

  it("makes the full-rest vote restore the party and add the ambush minion", () => {
    const state = readyParty();
    state.phase = "party-choice";
    for (const player of Object.values(state.players)) {
      player.hp = 1;
      player.mp = 0;
    }

    for (const id of Object.keys(state.players)) castVote(state, id, "all-rest");
    expect(state.resolvedChoice).toBe("all-rest");
    for (const player of Object.values(state.players)) {
      const role = ROLES[player.roleId!];
      expect(player.hp).toBe(role.maxHp);
      expect(player.mp).toBe(role.maxMp);
    }

    continueAfterChoice(state, "p1", 3_000);
    expect(state.battle?.enemies.map((enemy) => enemy.kind)).toEqual([
      "arachnid-sovereign",
      "arachnid-minion"
    ]);
  });
});

function battle() {
  const state = readyParty();
  startGame(state, "p1");
  for (const _ of INTRO_LINES) advanceStory(state, "p1", 1_000);
  return state;
}

function camp() {
  const state = readyParty();
  startGame(state, "p1");
  state.phase = "party-choice";
  return state;
}

describe("party membership", () => {
  it("requires a full connected roster, unique claims, readiness and the leader", () => {
    const state = readyParty();
    expect(() => addPlayer(state, "p5", "Extra")).toThrow(/full/);
    expect(() => startGame(state, "p2")).toThrow(/leader/);
    setConnected(state, "p2", false);
    expect(canStart(state)).toBe(false);
    expect(() => startGame(state, "p1")).toThrow();
    setConnected(state, "p2", true);
    setReady(state, "p2", false);
    expect(canStart(state)).toBe(false);
    removePlayer(state, "p1");
    expect(state.hostId).toBe("p2");
    expect(canStart(state)).toBe(false);
    addPlayer(state, "p5", "Replacement");
    expect(() => setReady(state, "p5", true)).toThrow(/Choose/);
    chooseCharacter(state, "p5", "paladin", "male");
    setReady(state, "p5", true);
    setReady(state, "p2", true);
    chooseCharacter(state, "p5", "paladin", "female");
    expect(canStart(state)).toBe(false);
    setReady(state, "p5", true);
    startGame(state, "p2");
    expect(() => addPlayer(state, "p6", "Late")).toThrow(/already begun/);
    expect(() => advanceStory(state, "p3")).toThrow(/leader/);
  });

  it("keeps a dropped leader's seat, then transfers control on departure", () => {
    const state = readyParty();
    startGame(state, "p1");
    setConnected(state, "p1", false);
    expect(state.hostId).toBe("p1");
    setConnected(state, "p2", false);
    removePlayer(state, "p1");
    expect(state.hostId).toBe("p3");
    advanceStory(state, "p3");
    expect(state.introIndex).toBe(1);
  });

  it("can recover leadership if everyone else was reconnecting", () => {
    const state = battle();
    for (const id of ["p2", "p3", "p4"]) setConnected(state, id, false);
    removePlayer(state, "p1");
    setConnected(state, "p4", true);
    expect(state.hostId).toBe("p4");
  });
});

describe("simultaneous rounds", () => {
  it("rejects fallen actors, invalid targets, foreign abilities and insufficient mana", () => {
    const state = battle();
    state.players.p4!.hp = 0;
    state.players.p2!.mp = 6;
    state.battle!.enemies[1]!.hp = 0;
    expect(() => submitAction(state, "p4", { abilityId: "volley" })).toThrow(/fallen/);
    expect(() => submitAction(state, "p1", { abilityId: "volley" })).toThrow(/belong/);
    expect(() => submitAction(state, "p1", { abilityId: "paladin-guard", targetId: "p2" })).toThrow(/caster/);
    expect(() => submitAction(state, "p2", { abilityId: "cinder-lance", targetId: "drunk-1" })).toThrow(/MP/);
    expect(() => submitAction(state, "p2", { abilityId: "arcane-bolt", targetId: "drunk-2" })).toThrow(/living enemy/);
    expect(() => submitAction(state, "p3", { abilityId: "mend", targetId: "p4" })).toThrow(/living ally/);
    expect(Object.values(state.players).every(p => !p.action)).toBe(true);
  });

  it("resolves the last valid plan by speed, charges Volley once and fills only missing actions", () => {
    const state = battle();
    expect(state.battle!.deadline).toBe(21_000);
    submitAction(state, "p4", { abilityId: "quick-shot", targetId: "drunk-1" });
    submitAction(state, "p4", { abilityId: "volley" });
    setConnected(state, "p4", false);
    setConnected(state, "p2", false);
    resolveRound(state, () => 0, 21_000);
    expect(state.battle!.enemies.map(e => e.hp)).toEqual([16, 56]);
    expect(state.players.p4!.mp).toBe(19);
    expect(state.players.p2!.mp).toBe(32);
    expect(state.events.filter(e => e.tone === "damage").map(e => e.message.split(" for ")[0])).toEqual([
      "Player 4 uses Volley on Drunk Man One", "Player 4 uses Volley on Drunk Man Two",
      "Player 2 uses Arcane Bolt on Drunk Man One", "Player 3 uses Light Burst on Drunk Man One",
      "Player 1 uses Radiant Strike on Drunk Man One", "Drunk Man One strikes Player 1", "Drunk Man Two strikes Player 1"
    ]);
    expect(state.battle).toMatchObject({ round: 2, deadline: 41_000 });
    expect(Object.values(state.players).every(p => !p.action)).toBe(true);
  });

  it("does not spend MP or redirect a spell when a faster hero kills its target", () => {
    const state = battle();
    state.battle!.enemies[0]!.hp = 15;
    submitAction(state, "p2", { abilityId: "cinder-lance", targetId: "drunk-1" });
    resolveRound(state, () => 0);
    expect(state.players.p2!.mp).toBe(32);
    expect(state.battle!.enemies[1]!.hp).toBe(66);
    expect(state.events.some(e => e.message.includes("Cinder Lance") && e.message.includes("defeated"))).toBe(true);
  });

  it("spends the exact remaining MP once and permits Mend on a healthy living ally", () => {
    const state = battle();
    state.players.p2!.mp = 7;
    state.players.p3!.mp = 6;
    submitAction(state, "p2", { abilityId: "cinder-lance", targetId: "drunk-2" });
    submitAction(state, "p3", { abilityId: "mend", targetId: "p1" });
    resolveRound(state, () => 0.999);
    expect(state.battle!.enemies[1]!.hp).toBe(36);
    expect(state.players.p2!.mp).toBe(0);
    expect(state.players.p3!.mp).toBe(0);
    expect(state.events.some(e => e.message.includes("recovers 0 HP"))).toBe(true);
    expect(() => submitAction(state, "p3", { abilityId: "mend", targetId: "p1" })).toThrow(/MP/);
  });

  it("lets faster enemies strike first and keeps encounter order on equal speeds", () => {
    const state = camp();
    for (const id of Object.keys(state.players)) castVote(state, id, "all-rest");
    continueAfterChoice(state, "p1");
    resolveRound(state, () => 0);
    expect(state.events.at(-2)!.message).toMatch(/^Brood Minion strikes/);
    expect(state.events.at(-1)!.message).toMatch(/^Arachnid Sovereign strikes/);
    state.battle!.enemies[1]!.speed = state.battle!.enemies[0]!.speed;
    resolveRound(state, () => 0);
    expect(state.events.at(-2)!.message).toMatch(/^Arachnid Sovereign strikes/);
    expect(state.events.at(-1)!.message).toMatch(/^Brood Minion strikes/);
  });

  it("stops at the last enemy, before slower damage, healing and guard", () => {
    const state = battle();
    state.battle!.enemies[0]!.hp = 0;
    state.battle!.enemies[1]!.hp = 20;
    state.players.p1!.hp = 1;
    submitAction(state, "p1", { abilityId: "paladin-guard" });
    submitAction(state, "p2", { abilityId: "cinder-lance", targetId: "drunk-2" });
    submitAction(state, "p3", { abilityId: "mend", targetId: "p1" });
    resolveRound(state, () => 0.999);
    expect(state.phase).toBe("party-choice");
    expect(state.players.p1!.hp).toBe(1);
    for (const p of Object.values(state.players)) {
      expect(p.mp).toBe(ROLES[p.roleId!].maxMp);
      expect(p.guarding).toBe(false);
      expect(p.action).toBeNull();
    }
  });

  it("caps healing and halves each incoming hit, rounding up for just this round", () => {
    const state = battle();
    state.players.p1!.hp = 90;
    submitAction(state, "p1", { abilityId: "paladin-guard" });
    submitAction(state, "p3", { abilityId: "mend", targetId: "p1" });
    // Odd damage rounds up per hit. The first enemy dies in round two.
    for (const enemy of state.battle!.enemies) enemy.minDamage = 13;
    resolveRound(state, () => 0);
    expect(state.events.some(e => e.message.includes("recovers 2 HP"))).toBe(true);
    expect(state.players.p1!).toMatchObject({ hp: 78, mp: 16, guarding: false });
    expect(state.players.p3!.mp).toBe(30);
    resolveRound(state, () => 0);
    expect(state.players.p1!.hp).toBe(65);
  });

  it("removes defeated targets between enemy turns and clears plans after a wipe", () => {
    const state = battle();
    for (const p of Object.values(state.players)) p.hp = 0;
    state.players.p1!.hp = 1;
    state.players.p2!.hp = 1;
    submitAction(state, "p1", { abilityId: "paladin-guard" });
    resolveRound(state, () => 0);
    expect(state).toMatchObject({ phase: "ending", victory: false, resolvedChoice: null, battle: null });
    for (const p of Object.values(state.players)) expect(p).toMatchObject({ hp: 0, guarding: false, action: null });
    resetGame(state, "p1");
    expect(canStart(state)).toBe(false);
  });
});

describe("the night watch", () => {
  it("excludes fallen heroes from voting, counting and recovery, including the leader", () => {
    const state = camp();
    state.players.p1!.hp = 0;
    state.players.p4!.hp = 0;
    expect(() => castVote(state, "p1", "all-rest")).toThrow(/fallen/);
    state.votes.p1 = "all-rest";
    castVote(state, "p2", "all-rest");
    expect(castVote(state, "p3", "rotate-watch")).toBe(true);
    expect(state.resolvedChoice).toBe("rotate-watch");
    expect(state.players.p1!.hp).toBe(0);
    expect(() => continueAfterChoice(state, "p2")).toThrow(/leader/);
    continueAfterChoice(state, "p1");
    expect(state.battle!.enemies.map(e => e.id)).toEqual(["sovereign"]);
  });

  it("waits for a returning voter, permits revisions and rounds capped 45% recovery", () => {
    const state = camp();
    Object.assign(state.players.p1!, { hp: 1, mp: 0 });
    castVote(state, "p1", "all-rest");
    castVote(state, "p2", "all-rest");
    castVote(state, "p2", "rotate-watch");
    setConnected(state, "p3", false);
    expect(castVote(state, "p4", "rotate-watch")).toBe(false);
    setConnected(state, "p3", true);
    expect(castVote(state, "p3", "rotate-watch")).toBe(true);
    expect(state.players.p1!).toMatchObject({ hp: 42, mp: 8 });
    expect(state.players.p2!).toMatchObject({ hp: 58, mp: 32 });
  });

  it("resolves on the final missing voter's departure and keeps votes already cast", () => {
    const state = camp();
    castVote(state, "p1", "rotate-watch");
    castVote(state, "p2", "all-rest");
    removePlayer(state, "p2");
    castVote(state, "p3", "all-rest");
    expect(state.phase).toBe("party-choice");
    removePlayer(state, "p4");
    expect(state.resolvedChoice).toBe("all-rest");
    removePlayer(state, "p1");
    continueAfterChoice(state, "p3");
    expect(state.battle!.enemies.map(e => e.id)).toEqual(["sovereign", "minion"]);
  });

  it("cannot stall at camp if only fallen players remain connected", () => {
    const state = battle();
    state.players.p1!.hp = 0;
    for (const id of ["p2", "p3", "p4"]) removePlayer(state, id);
    while (state.battle) resolveRound(state, () => 0);
    expect(state.phase).toBe("choice-result");
    expect(state.resolvedChoice).toBe("rotate-watch");
    continueAfterChoice(state, "p1");
  });
});

it("plays through defeat and another run without retaining expired seats or combat state", () => {
  const state = createGame("PLAY");
  const roles = ["paladin", "white-mage", "archer", "black-mage"] as const;
  roles.forEach((role, i) => {
    addPlayer(state, role, role);
    chooseCharacter(state, role, role, i === 0 ? "male" : "female");
    setReady(state, role, true);
  });
  startGame(state, "paladin");
  for (const _ of INTRO_LINES) advanceStory(state, "paladin");

  function fight() {
    for (let round = 1; state.battle && round <= 20; round++) {
      const targetId = state.phase === "tutorial-battle" && round === 2
        ? "drunk-2" : state.battle.enemies.find(e => e.hp > 0)!.id;
      for (const p of Object.values(state.players)) {
        if (p.hp === 0) continue;
        const [basic, special] = ROLES[p.roleId!].abilities;
        if (special!.guard && p.mp >= special!.mpCost) {
          submitAction(state, p.id, { abilityId: special!.id });
        } else if (special!.heal && p.mp >= special!.mpCost) {
          submitAction(state, p.id, { abilityId: special!.id, targetId: "paladin" });
        } else {
          submitAction(state, p.id, { abilityId: basic!.id, targetId });
        }
      }
      resolveRound(state, () => 0.99);
    }
  }
  fight();
  expect(state.players["black-mage"]!.hp).toBe(0);
  for (const id of roles.slice(0, 3)) castVote(state, id, "all-rest");
  expect(state.players["black-mage"]!.hp).toBe(0);
  continueAfterChoice(state, "paladin");
  fight();
  expect(state.victory).toBe(false);
  expect(() => resetGame(state, "archer")).toThrow(/leader/);
  removePlayer(state, "black-mage");
  setConnected(state, "archer", false);
  resetGame(state, "paladin");
  expect(Object.keys(state.players)).toEqual(roles.slice(0, 3));
  expect(state.players.paladin).toMatchObject({ portrait: "male", roleId: "paladin", ready: false, hp: 0, mp: 0 });
  expect(state.players.archer!.connected).toBe(false);
  expect(state).toMatchObject({ introIndex: 0, resolvedChoice: null, battle: null, victory: null });
  expect(state.votes).toEqual({});
  setConnected(state, "archer", true);
  addPlayer(state, "new", "Replacement");
  chooseCharacter(state, "new", "black-mage", "female");
  for (const id of Object.keys(state.players)) setReady(state, id, true);
  startGame(state, "paladin");
  expect(state.players.new!.hp).toBe(58);
});

it("maintains resource and phase invariants over repeated full runs with missing actions", () => {
  const state = readyParty();
  let seed = 23;
  const random = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  for (let run = 0; run < 100; run++) {
    const players = Object.values(state.players);
    for (const p of players) setReady(state, p.id, true);
    startGame(state, "p1");
    for (const _ of INTRO_LINES) advanceStory(state, "p1");
    for (let turn = 0; turn < 40 && state.phase !== "ending"; turn++) {
      if (state.phase === "party-choice") {
        for (const p of players.filter(p => p.hp > 0)) castVote(state, p.id, run % 2 ? "all-rest" : "rotate-watch");
        continueAfterChoice(state, "p1");
      }
      expect(state.battle!.enemies.some(e => e.hp > 0 && e.hp <= e.maxHp)).toBe(true);
      resolveRound(state, random);
      expect(state.events.length).toBeLessThanOrEqual(12);
      for (const p of players) {
        const role = ROLES[p.roleId!];
        expect(p.hp >= 0 && p.hp <= role.maxHp && p.mp >= 0 && p.mp <= role.maxMp).toBe(true);
        expect(p.action).toBeNull();
      }
    }
    expect(state.phase).toBe("ending");
    expect(state.victory).toBe(players.some(p => p.hp > 0));
    expect(state.battle).toBeNull();
    resetGame(state, "p1");
    expect(state.votes).toEqual({});
  }
});
