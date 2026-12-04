import { getFnNamePrefix, getServiceNamePrefix } from "sails-js";
import { HexString } from ".";

/**
 * The wVARA events worth an alert (H-04): wVARA's pauser can freeze every graduation and unwind,
 * and its admin, minter and burner are bridge accounts, not Tokenator. Everything else wVARA
 * emits (Vft Transfer and Approval, BurnerTookPlace, MinterTookPlace, ExpiryPeriodChanged,
 * MinimumBalanceChanged, FailedMint, ...) is ignored after reading its route, so following
 * wVARA costs almost nothing.
 *
 * Two builds are known, and their events differ:
 * - Mainnet wVARA (0x29c42c66…cb9d17, an older awesome-sails build with one address per role).
 *   There is no IDL for it; its wasm names the VftAdmin events AdminChanged, MinterChanged,
 *   BurnerChanged, PauserChanged, Exited, Paused and Resumed. The body of the *Changed events
 *   and of Exited is believed to be one actor_id (32 bytes); that is not verified.
 * - The dev-chain stand-in (devnet/idl/wvara.idl, awesome-sails 0.2): AccessControl RoleGranted
 *   and RoleRevoked { role_id: [u8; 32], target_account, sender }, RoleAdminChanged { role_id,
 *   previous_admin_role_id, new_admin_role_id, sender }, and VftAdmin Exited(actor_id), Paused,
 *   Resumed.
 *
 * Every field is fixed-width, so a body is read by its size: a body of an unexpected size is
 * still reported (kind and raw hex), never a reason to stop indexing.
 */
export enum BridgeEventKind {
  Paused = "Paused",
  Resumed = "Resumed",
  Exited = "Exited",
  AdminChanged = "AdminChanged",
  MinterChanged = "MinterChanged",
  BurnerChanged = "BurnerChanged",
  PauserChanged = "PauserChanged",
  RoleGranted = "RoleGranted",
  RoleRevoked = "RoleRevoked",
  RoleAdminChanged = "RoleAdminChanged",
}

/** Service of each kind, so a same-named event of another service is not taken for it. */
const SERVICE_OF: Record<BridgeEventKind, string> = {
  [BridgeEventKind.Paused]: "VftAdmin",
  [BridgeEventKind.Resumed]: "VftAdmin",
  [BridgeEventKind.Exited]: "VftAdmin",
  [BridgeEventKind.AdminChanged]: "VftAdmin",
  [BridgeEventKind.MinterChanged]: "VftAdmin",
  [BridgeEventKind.BurnerChanged]: "VftAdmin",
  [BridgeEventKind.PauserChanged]: "VftAdmin",
  [BridgeEventKind.RoleGranted]: "AccessControl",
  [BridgeEventKind.RoleRevoked]: "AccessControl",
  [BridgeEventKind.RoleAdminChanged]: "AccessControl",
};

/** Mainnet: the role a *Changed event moves. */
const ROLE_OF_CHANGE: Partial<Record<BridgeEventKind, string>> = {
  [BridgeEventKind.AdminChanged]: "admin",
  [BridgeEventKind.MinterChanged]: "minter",
  [BridgeEventKind.BurnerChanged]: "burner",
  [BridgeEventKind.PauserChanged]: "pauser",
};

/**
 * awesome-sails 0.2 role ids: DEFAULT_ADMIN_ROLE is 32 zero bytes, the others are
 * keccak256 of their names (vft-admin/src/lib.rs, access-control/src/lib.rs).
 */
export const ROLE_IDS: Record<string, string> = {
  ["0x" + "00".repeat(32)]: "admin",
  "0x9f2df0fed2c77648de5860a4cc508cd0818c85b8b8a1ab4ceeef8d981c8956a6": "minter", // keccak256("MINTER_ROLE")
  "0x3c11d16cbaffd01df69ce1c404f6340ee057498f5f00246190ea54220576a848": "burner", // keccak256("BURNER_ROLE")
  "0x65d7a28e3265b37a6474929f336521b332c1681b933f6cb9f3376673440d862a": "pauser", // keccak256("PAUSER_ROLE")
};

/** At most 512 bytes of body are kept (1 026 hex characters with the 0x). */
export const MAX_PAYLOAD_BYTES = 512;

export type BridgeEventData = {
  kind: BridgeEventKind;
  role: string | null;
  account: string | null;
  sender: string | null;
  detail: string | null;
  /** The body after the route, hex, cut to MAX_PAYLOAD_BYTES. */
  payload: string;
  /** Size of the whole body in bytes. */
  bodyBytes: number;
  /** False when the body did not have the size this kind should have. */
  wellFormed: boolean;
};

const roleName = (id: string) => ROLE_IDS[id] ?? id;

/**
 * The wVARA event in `payload`, or undefined for anything that is not one of the kinds above
 * (other events, other services, payloads that are not Sails events). Never throws.
 */
export function parseBridgeEvent(payload: HexString): BridgeEventData | undefined {
  let service: { service: string; bytesLength: number };
  let fn: { fn: string; bytesLength: number };
  try {
    service = getServiceNamePrefix(payload, true);
    fn = getFnNamePrefix(payload, true);
  } catch {
    return undefined;
  }
  const kind = fn.fn as BridgeEventKind;
  if (!Object.prototype.hasOwnProperty.call(SERVICE_OF, kind) || SERVICE_OF[kind] !== service.service) {
    return undefined;
  }
  const routeBytes = service.bytesLength + fn.bytesLength;
  const hex = payload.slice(2).toLowerCase();
  if (!/^[0-9a-f]*$/.test(hex) || hex.length % 2 !== 0 || hex.length / 2 < routeBytes) return undefined;
  const body = hex.slice(routeBytes * 2);
  const size = body.length / 2;
  // The i-th 32-byte word of the body.
  const word = (i: number) => "0x" + body.slice(i * 64, (i + 1) * 64);

  const event: BridgeEventData = {
    kind,
    role: ROLE_OF_CHANGE[kind] ?? null,
    account: null,
    sender: null,
    detail: null,
    payload: "0x" + body.slice(0, MAX_PAYLOAD_BYTES * 2),
    bodyBytes: size,
    wellFormed: false,
  };
  switch (kind) {
    case BridgeEventKind.Paused:
    case BridgeEventKind.Resumed:
      event.wellFormed = size === 0;
      break;
    case BridgeEventKind.Exited:
    case BridgeEventKind.AdminChanged:
    case BridgeEventKind.MinterChanged:
    case BridgeEventKind.BurnerChanged:
    case BridgeEventKind.PauserChanged:
      if (size === 32) {
        event.account = word(0);
        event.wellFormed = true;
      }
      break;
    case BridgeEventKind.RoleGranted:
    case BridgeEventKind.RoleRevoked:
      if (size === 96) {
        event.role = roleName(word(0));
        event.account = word(1);
        event.sender = word(2);
        event.wellFormed = true;
      }
      break;
    case BridgeEventKind.RoleAdminChanged:
      if (size === 128) {
        event.role = roleName(word(0));
        event.detail = `admin role ${roleName(word(1))} -> ${roleName(word(2))}`;
        event.sender = word(3);
        event.wellFormed = true;
      }
      break;
  }
  return event;
}

/** The ALERT line for one wVARA event. */
export function describeBridgeEvent(program: string, e: BridgeEventData): string {
  const parts = [`wVARA ${program} ${e.kind}`];
  if (e.role) parts.push(`role ${e.role}`);
  if (e.account) parts.push(`account ${e.account}`);
  if (e.detail) parts.push(e.detail);
  if (e.sender) parts.push(`by ${e.sender}`);
  if (!e.wellFormed) parts.push(`(unexpected body of ${e.bodyBytes} bytes: ${e.payload.slice(0, 200)})`);
  return parts.join(", ");
}
