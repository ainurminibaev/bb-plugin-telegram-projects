import type {Store} from "./model";

/** С180: whose bot this is, is said before a code exists. A code is good only for that person; after the binding the
 *  bridge alone keeps the owner, and what is said here later changes nothing. */
export type ExpectedOwner = {mode: "id"; id: number; name?: string} | {mode: "first"};
export type OwnerPairing = "bound" | "ready" | "owner_not_set" | "profile_differs";
/** The owner an employee's profile names; null: there is a profile, and it cannot be read. */
export type ProfileOwner = number | null | undefined;
export type Refused = {count: number; lastAt: number};

const OWNER = "owner:id", CODE = "pair:code", EXPECTED = "owner:expected", REFUSED = "owner:refused:", HAD = "owner:had";

export function expectedOwner(store: Store, profile?: ProfileOwner): ExpectedOwner | undefined {
  return store.get<ExpectedOwner>(EXPECTED) ?? (typeof profile === "number" ? {mode: "id", id: profile} : undefined);
}
export function ownerPairing(store: Store, profile?: ProfileOwner): OwnerPairing {
  if (store.get(OWNER)) return "bound";
  const expected = expectedOwner(store, profile);
  if (profile !== undefined && !(expected?.mode === "id" && expected.id === profile)) return "profile_differs";
  return expected ? "ready" : "owner_not_set";
}
/** Everybody who sent the right code and is not the owner, together. Kept by person: the owner may have been one of them,
 *  when their own ID was first written with a mistake. */
export function refusedOwners(store: Store): Refused | undefined {
  const tries = store.list<Refused>(REFUSED).map(row => row.value);
  return tries.length ? {count: tries.reduce((n, t) => n + t.count, 0), lastAt: Math.max(...tries.map(t => t.lastAt))} : undefined;
}
/** The owner has been told. */
export const forgetRefused = (store: Store) => store.atomic(() => { for (const {key} of store.list(REFUSED)) store.del(key); });

/** The bridge has had an owner: also one bound by a version that kept no mark of it. */
const hadOwner = (store: Store) => Boolean(store.get(OWNER) || store.get(HAD) ||
  store.list("chat:binding:").length || store.list("group:policy:").length);

export type Said = {state: "set" | "same" | "bound" | "bound_other" | "profile_differs" | "not_from_here"; exitCode: 0 | 1 | 3 | 4};
/** `thread`: said from a conversation of BB, by an agent. It may name the first owner of a new bot, never the next one. */
export function expectOwner(store: Store, next: ExpectedOwner, {thread, profile}: {thread: boolean; profile?: ProfileOwner}): Said {
  const owner = store.get<number>(OWNER);
  if (owner) return next.mode === "first" || next.id === owner ? {state: "bound", exitCode: 0} : {state: "bound_other", exitCode: 3};
  if (profile !== undefined && !(next.mode === "id" && next.id === profile)) return {state: "profile_differs", exitCode: 4};
  const now = store.get<ExpectedOwner>(EXPECTED);
  if (now && now.mode === next.mode && (now.mode === "first" || now.id === (next as {id: number}).id)) return {state: "same", exitCode: 0};
  if (thread && hadOwner(store)) return {state: "not_from_here", exitCode: 1};
  store.atomic(() => { store.put(EXPECTED, next); store.del(CODE); });
  return {state: "set", exitCode: 0};
}

/** Somebody sent the right code. Bound: they are the owner now. Otherwise it is kept that another person tried;
 *  `tell`: this person has not been answered yet. */
export function claimOwner(store: Store, person: number, profile?: ProfileOwner, now = Date.now()): {bound: true} | {bound: false; tell: boolean} {
  const expected = ownerPairing(store, profile) === "ready" ? expectedOwner(store, profile) : undefined;
  if (expected && (expected.mode === "first" || expected.id === person)) {
    store.atomic(() => {
      store.put(OWNER, person); store.put(HAD, true); store.del(CODE);
      // «Whoever comes first» was chosen for this binding only.
      if (expected.mode === "first") store.del(EXPECTED);
      store.del(REFUSED + person);
    });
    return {bound: true};
  }
  const before = store.get<Refused>(REFUSED + person);
  store.put(REFUSED + person, {count: (before?.count ?? 0) + 1, lastAt: now} satisfies Refused);
  return {bound: false, tell: !before};
}
/** The owner is taken off in BB's settings. Who is expected stays: a new code is again for that person alone. */
export function releaseOwner(store: Store) {
  store.atomic(() => { store.put(HAD, true); store.del(OWNER); store.del(CODE); });
}

export const NOT_YOURS = "Код верный, но этот бот ждёт другого человека. Если бот ваш, проверьте ID владельца в настройках установки.";
export const othersTried = (refused: Refused) =>
  `До вас верный код присылал другой человек (раз: ${refused.count}). Доступа он не получил.`;

/** expect-owner --id N [--name "…"] | --first-to-send */
export function readExpected(argv: string[]): ExpectedOwner | undefined {
  const [flag, value, ...rest] = argv;
  if (flag === "--first-to-send") return argv.length === 1 ? {mode: "first"} : undefined;
  if (flag !== "--id" || !/^[1-9]\d{0,15}$/.test(value ?? "") || !Number.isSafeInteger(Number(value))) return;
  if (rest.length && (rest.length !== 2 || rest[0] !== "--name" || !rest[1].trim())) return;
  return {mode: "id", id: Number(value), ...(rest.length && {name: rest[1].trim().slice(0, 120)})};
}
