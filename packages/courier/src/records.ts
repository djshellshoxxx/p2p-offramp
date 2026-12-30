import {
  data,
  list,
  text,
  hex,
  integer,
  bool,
  choice,
  optional,
  units,
  unique,
  bytesOf,
  decode,
  result,
  stop,
  type CourierResult,
} from "./shared.ts";

const ObjectCreate = Object.create;
const ObjectDefineProperty = Object.defineProperty;
const ObjectFreeze = Object.freeze;
const ObjectHasOwn = Object.hasOwn;
const ReflectApply = Reflect.apply;
const regexpExecFn = RegExp.prototype.exec;
const regexpExec = (re: RegExp, value: string): RegExpExecArray | null =>
  ReflectApply(regexpExecFn, re, [value]);
const regexpTest = (re: RegExp, value: string): boolean =>
  regexpExec(re, value) !== null;

const SEAL_ID_RE = /^[\x20-\x7e]{1,128}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const PROFILE_FIELDS = ObjectFreeze(["id", "parseKey", "parseSignature"]);

function dataDescriptor(value: unknown): PropertyDescriptor {
  const desc = ObjectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  return desc;
}

function defineElement<T>(arr: T[], index: number, value: T): void {
  ObjectDefineProperty(arr, index, dataDescriptor(value));
}

/** Key and signature encodings belong to the selected reviewed terms profile, not to this package. */
export interface CourierProfile {
  readonly id: string;
  readonly parseKey: (value: unknown) => string;
  readonly parseSignature: (value: unknown) => string;
}
export type RecordKind =
  | "capability"
  | "handshake"
  | "assignment"
  | "disclosure"
  | "leg"
  | "commitment"
  | "opening"
  | "secret-record"
  | "inspection"
  | "locker-command"
  | "locker-observation"
  | "window"
  | "locker-incident"
  | "stake"
  | "reservation"
  | "deduction"
  | "challenge"
  | "receipt"
  | "signed-receipt"
  | "recovery"
  | "fee-schedule"
  | "fee-allocation";
type FieldParser = (value: unknown, p: CourierProfile) => unknown;
type SchemaDef = Readonly<{
  fields: readonly string[];
  parsers: readonly FieldParser[];
}>;
export type CourierRecord = Readonly<Record<string, unknown>>;

export function profileOf(input: CourierProfile): CourierProfile {
  const raw = data(input, PROFILE_FIELDS);
  if (
    typeof raw.parseKey !== "function" ||
    typeof raw.parseSignature !== "function"
  ) {
    return stop("UNSUPPORTED_PROFILE");
  }
  return ObjectFreeze({
    id: text(raw.id, 64),
    parseKey: raw.parseKey as CourierProfile["parseKey"],
    parseSignature: raw.parseSignature as CourierProfile["parseSignature"],
  });
}

const keyField: FieldParser = (v, p) =>
  text(ReflectApply(p.parseKey, undefined, [v]), 512);
const signatureField: FieldParser = (v, p) =>
  text(ReflectApply(p.parseSignature, undefined, [v]), 2048);
const hexField: FieldParser = (v) => hex(v);
const integerField: FieldParser = (v) => integer(v);
const boolField: FieldParser = (v) => bool(v);
const textField: FieldParser = (v) => text(v);
const unitsField: FieldParser = (v) => units(v);
const optionalHexField: FieldParser = optional(hex);
const optionalTextField: FieldParser = optional(text);
const optionalUnitsField: FieldParser = optional(units);
const optionalKeyField: FieldParser = (v, p) =>
  v === null ? null : keyField(v, p);
const versionOneField: FieldParser = (v) =>
  v === 1 ? 1 : stop("UNSUPPORTED_PROFILE");
const sealIdField: FieldParser = (v) => {
  const s = text(v);
  return regexpTest(SEAL_ID_RE, s) ? s : stop();
};
const currencyField: FieldParser = optional((v) => {
  const s = text(v, 3);
  return regexpTest(CURRENCY_RE, s) ? s : stop();
});
const maxClockErrorField: FieldParser = (v) => integer(v, 30);
const maxUsesOneField: FieldParser = (v) => (v === 1 ? 1 : stop());
const offlineFalseField: FieldParser = (v) =>
  v === false ? false : stop("UNSUPPORTED_PROFILE");

function parseUniqueList<T>(
  v: unknown,
  max: number,
  itemParser: (item: unknown) => T,
): readonly T[] {
  const items = list(v, max);
  const mapped: T[] = [];
  for (let i = 0; i < items.length; i++) {
    defineElement(mapped, i, itemParser(items[i]));
  }
  return unique(mapped);
}

const keysField =
  (max: number): FieldParser =>
  (v, p) =>
    parseUniqueList(v, max, (item) => keyField(item, p) as string);
const hashesField =
  (max: number): FieldParser =>
  (v) =>
    parseUniqueList(v, max, hex);
const namesField = <T extends string>(allowed: readonly T[]): FieldParser => {
  const frozen = ObjectFreeze([...allowed]);
  return (v) => choice(v, frozen);
};
const arrayNamesField = <T extends string>(
  allowed: readonly T[],
  max: number,
): FieldParser => {
  const frozen = ObjectFreeze([...allowed]);
  return (v) => parseUniqueList(v, max, (item) => choice(item, frozen));
};

function defineSchema(
  entries: readonly (readonly [string, FieldParser])[],
): SchemaDef {
  const fields: string[] = [];
  const parsers: FieldParser[] = [];
  for (let i = 0; i < entries.length; i++) {
    const pair = entries[i]!;
    defineElement(fields, i, pair[0]);
    defineElement(parsers, i, pair[1]);
  }
  return ObjectFreeze({
    fields: ObjectFreeze(fields),
    parsers: ObjectFreeze(parsers),
  });
}

const SCHEMAS = ObjectCreate(null) as Record<RecordKind, SchemaDef>;

function registerSchema(
  kind: RecordKind,
  entries: readonly (readonly [string, FieldParser])[],
): void {
  ObjectDefineProperty(SCHEMAS, kind, dataDescriptor(defineSchema(entries)));
}

registerSchema("capability", [
  ["shipmentId", hexField],
  ["termsHash", hexField],
  ["subject", keyField],
  ["role", namesField(["seller", "buyer", "courier", "handoffPeer"])],
  [
    "actions",
    arrayNamesField(["accept", "pickup", "handoff", "receive", "recover"], 5),
  ],
  ["legId", optionalHexField],
  ["generation", integerField],
  ["notBefore", integerField],
  ["expiresAt", integerField],
  ["issuer", keyField],
]);
registerSchema("handshake", [
  ["shipmentId", hexField],
  ["termsHash", hexField],
  ["revision", integerField],
  ["seller", keyField],
  ["buyer", keyField],
  ["courier", keyField],
  [
    "state",
    namesField([
      "proposed",
      "accepted",
      "pickupPending",
      "inCustody",
      "deliveredClaimed",
      "closed",
      "cancelled",
      "ambiguous",
    ]),
  ],
  ["pickupBy", integerField],
  ["deliveryBy", integerField],
  ["resolveBy", integerField],
  ["receiptHead", optionalHexField],
]);
registerSchema("assignment", [
  ["shipmentAlias", hexField],
  ["legId", hexField],
  ["revision", integerField],
  ["courier", keyField],
  ["pickupPeer", keyField],
  ["dropoffPeer", keyField],
  ["containerCommitment", hexField],
  ["pickupContactRef", hexField],
  ["dropoffContactRef", hexField],
  ["acceptBy", integerField],
  ["pickupBy", integerField],
  ["deliveryBy", integerField],
  ["predecessorReceipt", optionalHexField],
]);
registerSchema("disclosure", [
  ["grantId", hexField],
  ["shipmentAlias", hexField],
  ["legId", hexField],
  ["recipient", keyField],
  [
    "fields",
    arrayNamesField(["pickup", "dropoff", "peerContact", "recoveryContact"], 4),
  ],
  ["purpose", namesField(["assignment", "recovery"])],
  ["expiresAt", integerField],
  ["consentRevision", integerField],
]);
registerSchema("leg", [
  ["legId", hexField],
  ["revision", integerField],
  [
    "state",
    namesField([
      "offered",
      "accepted",
      "arrived",
      "transferring",
      "custodyClaimed",
      "completed",
      "expired",
      "ambiguous",
    ]),
  ],
  ["priorReceipt", optionalHexField],
  ["outgoingReceipt", optionalHexField],
  ["activeCustodian", optionalKeyField],
]);
registerSchema("commitment", [
  ["version", versionOneField],
  ["shipmentId", hexField],
  ["containerId", hexField],
  ["generation", integerField],
  ["commitment", hexField],
  ["creator", keyField],
  ["publishedAt", integerField],
]);
registerSchema("opening", [
  ["shipmentId", hexField],
  ["containerId", hexField],
  ["generation", integerField],
  ["secret", hexField],
]);
registerSchema("secret-record", [
  ["shipmentId", hexField],
  ["containerId", hexField],
  ["generation", integerField],
  ["commitment", hexField],
  [
    "state",
    namesField([
      "provisioned",
      "sealedClaimed",
      "disclosed",
      "compromised",
      "retired",
    ]),
  ],
  ["secretVaultRef", optionalHexField],
  ["authorizedReaders", keysField(4)],
  ["expiresAt", integerField],
]);
registerSchema("inspection", [
  ["shipmentId", hexField],
  ["containerId", hexField],
  ["legId", hexField],
  ["observer", keyField],
  ["sealId", sealIdField],
  ["condition", namesField(["intactClaimed", "damaged", "missing", "unknown"])],
  ["observedAt", integerField],
  ["priorInspection", optionalHexField],
  ["evidenceHashes", hashesField(8)],
  ["source", namesField(["human", "reviewedDevice"])],
  ["deviceProfile", optionalTextField],
]);
registerSchema("locker-command", [
  ["commandId", hexField],
  ["shipmentId", hexField],
  ["lockerId", textField],
  ["profileId", textField],
  ["operation", namesField(["reserve", "unlock", "status", "releaseReservation"])],
  ["reservationId", optionalTextField],
  ["expectedCounter", integerField],
  ["capabilityHash", hexField],
  ["expiresAt", integerField],
]);
registerSchema("locker-observation", [
  ["commandId", hexField],
  ["counter", integerField],
  ["status", namesField(["locked", "unlocked", "jammed", "unknown"])],
  ["authenticated", boolField],
]);
registerSchema("window", [
  ["reservationId", textField],
  ["credentialId", hexField],
  ["subject", keyField],
  ["notBefore", integerField],
  ["expiresAt", integerField],
  ["maxClockError", maxClockErrorField],
  ["maxUses", maxUsesOneField],
  ["issuer", keyField],
  ["revocationEpoch", integerField],
  ["offlineAllowed", offlineFalseField],
]);
registerSchema("locker-incident", [
  ["incidentId", hexField],
  ["reservationId", textField],
  ["shipmentId", hexField],
  [
    "fault",
    namesField([
      "power",
      "network",
      "jam",
      "sensorConflict",
      "identity",
      "unknownOutcome",
    ]),
  ],
  ["lastCommand", optionalHexField],
  ["reportedCustodian", optionalKeyField],
  ["openedAt", integerField],
  ["recoverBy", integerField],
  [
    "state",
    namesField([
      "paused",
      "reconciling",
      "manualRecovery",
      "returnedClaimed",
      "unresolved",
    ]),
  ],
]);
registerSchema("stake", [
  ["vaultId", textField],
  ["courier", keyField],
  ["assetId", textField],
  ["deposited", unitsField],
  ["reserved", unitsField],
  ["unbonding", unitsField],
  ["withdrawable", unitsField],
]);
registerSchema("reservation", [
  ["reservationId", hexField],
  ["shipmentId", hexField],
  ["amount", unitsField],
  ["policyHash", hexField],
  ["resolveBy", integerField],
  ["state", namesField(["active", "released", "deducted"])],
]);
registerSchema("deduction", [
  ["decisionId", hexField],
  ["reservationId", hexField],
  ["policyHash", hexField],
  ["amount", unitsField],
  ["beneficiary", textField],
  ["basis", namesField(["cooperative", "optInTribunal"])],
  ["evidenceRoot", hexField],
  ["issuedAt", integerField],
  ["appealUntil", integerField],
  ["finalAfter", integerField],
]);
registerSchema("challenge", [
  ["challengeId", hexField],
  ["shipmentId", hexField],
  ["legId", hexField],
  ["giver", keyField],
  ["taker", keyField],
  ["receiptHead", optionalHexField],
  ["nonce", hexField],
  ["issuedAt", integerField],
  ["expiresAt", integerField],
]);
registerSchema("receipt", [
  ["version", versionOneField],
  ["shipmentId", hexField],
  ["legId", hexField],
  ["challengeHash", hexField],
  ["predecessor", optionalHexField],
  ["giver", keyField],
  ["taker", keyField],
  ["containerCommitment", hexField],
  ["inspectionHashes", hashesField(8)],
  ["observedAt", integerField],
  ["claim", namesField(["containerTransferred", "returnTransferred"])],
  ["contents", namesField(["notInspected", "countClaimed"])],
  ["declaredCurrency", currencyField],
  ["declaredMinorUnits", optionalUnitsField],
]);
registerSchema("signed-receipt", [
  ["body", (v, p) => parse("receipt", v, p)],
  ["giverSignature", signatureField],
  ["takerSignature", signatureField],
]);
registerSchema("recovery", [
  ["caseId", hexField],
  ["shipmentId", hexField],
  ["termsHash", hexField],
  [
    "cause",
    namesField([
      "noShow",
      "late",
      "missingAck",
      "conflictingCustody",
      "lockerFailure",
      "secretExposure",
    ]),
  ],
  ["openedAt", integerField],
  ["responseBy", integerField],
  ["resolveBy", integerField],
  ["receiptHeads", hashesField(16)],
  [
    "outcome",
    namesField([
      "open",
      "cooperativeReturn",
      "cooperativeDelivery",
      "financialTimeout",
      "unresolvedPhysical",
    ]),
  ],
]);
registerSchema("fee-schedule", [
  ["shipmentId", hexField],
  ["assetId", textField],
  ["payer", keyField],
  ["total", unitsField],
  ["pickupFee", unitsField],
  ["deliveryFee", unitsField],
  ["cancellationFee", unitsField],
  ["refundTo", textField],
  ["payTo", textField],
  ["policyHash", hexField],
]);
registerSchema("fee-allocation", [
  ["allocationId", hexField],
  ["earned", unitsField],
  ["refunded", unitsField],
  ["pending", unitsField],
  ["basis", namesField(["cooperative", "timeoutRefund"])],
]);
ObjectFreeze(SCHEMAS);

function parse(
  kind: RecordKind,
  input: unknown,
  p: CourierProfile,
): CourierRecord {
  if (typeof kind !== "string" || !ObjectHasOwn(SCHEMAS, kind)) {
    return stop("UNSUPPORTED_PROFILE");
  }
  const schema = SCHEMAS[kind];
  const raw = data(input, schema.fields);
  const out = ObjectCreate(null) as Record<string, unknown>;
  for (let i = 0; i < schema.fields.length; i++) {
    const field = schema.fields[i]!;
    const read = schema.parsers[i]!;
    ObjectDefineProperty(out, field, dataDescriptor(read(raw[field], p)));
  }
  if (
    ObjectHasOwn(out, "notBefore") &&
    (out.expiresAt as number) <= (out.notBefore as number)
  ) {
    return stop();
  }
  if (
    kind === "window" &&
    (out.expiresAt as number) - (out.notBefore as number) > 3600
  ) {
    return stop();
  }
  if (
    kind === "assignment" &&
    !(
      (out.acceptBy as number) < (out.pickupBy as number) &&
      (out.pickupBy as number) < (out.deliveryBy as number)
    )
  ) {
    return stop();
  }
  if (
    kind === "handshake" &&
    (out.seller === out.buyer ||
      out.seller === out.courier ||
      out.buyer === out.courier ||
      !(
        (out.pickupBy as number) < (out.deliveryBy as number) &&
        (out.deliveryBy as number) < (out.resolveBy as number)
      ))
  ) {
    return stop();
  }
  if (
    kind === "locker-incident" &&
    (out.recoverBy as number) <= (out.openedAt as number)
  ) {
    return stop();
  }
  if (
    kind === "deduction" &&
    ((out.issuedAt as number) > (out.appealUntil as number) ||
      (out.appealUntil as number) > (out.finalAfter as number))
  ) {
    return stop();
  }
  if (
    kind === "recovery" &&
    ((out.responseBy as number) <= (out.openedAt as number) ||
      (out.resolveBy as number) <= (out.responseBy as number))
  ) {
    return stop();
  }
  if (
    kind === "challenge" &&
    (out.giver === out.taker ||
      (out.expiresAt as number) <= (out.issuedAt as number) ||
      (out.expiresAt as number) - (out.issuedAt as number) > 120)
  ) {
    return stop();
  }
  if (
    kind === "receipt" &&
    (out.giver === out.taker ||
      (out.contents === "notInspected" &&
        (out.declaredCurrency !== null || out.declaredMinorUnits !== null)) ||
      (out.declaredCurrency === null) !== (out.declaredMinorUnits === null))
  ) {
    return stop();
  }
  if (
    kind === "inspection" &&
    (out.source === "human") !== (out.deviceProfile === null)
  ) {
    return stop("UNSUPPORTED_PROFILE");
  }
  bytesOf(out);
  return ObjectFreeze(out);
}
export function parseCourierRecord(
  kind: RecordKind,
  input: unknown,
  profile: CourierProfile,
): CourierResult<CourierRecord> {
  return result(() => parse(kind, input, profileOf(profile)));
}
export function decodeCourierRecord(
  kind: RecordKind,
  bytes: Uint8Array,
  profile: CourierProfile,
): CourierResult<CourierRecord> {
  return result(() => parse(kind, decode(bytes), profileOf(profile)));
}
export function encodeCourierRecord(
  kind: RecordKind,
  input: unknown,
  profile: CourierProfile,
): CourierResult<Uint8Array<ArrayBuffer>> {
  return result(() => bytesOf(parse(kind, input, profileOf(profile))));
}

