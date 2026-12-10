import { type Data, deserializeAddress, mConStr0, mConStr1 } from "@meshsdk/core";

// Plutus data shared by the cofi read side (./agreements.ts) and its builders
// (./cofi.ts): strict decoders for the JSON form `deserializeDatum` returns,
// and Mesh `Data` encoders for the same types. Internal: ./index.ts does not
// re-export this module; the types are re-exported from ./agreements.ts.

export type Credential = { type: "key" | "script"; hash: string };

export type StakeCredential =
  | { type: "inline"; credential: Credential }
  | { type: "pointer"; slotNumber: bigint; transactionIndex: bigint; certificateIndex: bigint };

/** A Plutus `Address`, as it sits in a datum. See `addressToBech32`. */
export type PlutusAddress = {
  paymentCredential: Credential;
  stakeCredential: StakeCredential | null;
};

/** An asset. ADA is `{ policy: "", name: "" }`. */
export type Currency = { policy: string; name: string };

export type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
  list?: PlutusJson[];
};

/** A value that does not have the expected shape. `decodeAs` names the type. */
export class ShapeError extends Error {
  constructor(path: string, expected: string) {
    super(`${path} is not ${expected}`);
  }
}

export function invalid(path: string, expected: string): never {
  throw new ShapeError(path, expected);
}

/**
 * Run a decoder and prefix its shape errors with what was being decoded:
 * "Not an AgreementDatum: datum.parties[1].deposited is not a Bool".
 */
export function decodeAs<T>(what: string, decode: () => T): T {
  try {
    return decode();
  } catch (error) {
    if (error instanceof ShapeError) throw new Error(`Not ${what}: ${error.message}`);
    throw error;
  }
}

/**
 * A constructor's index and fields. Every JS object inherits a `constructor`
 * property, so check its type, not its presence.
 */
export function constr(value: PlutusJson | undefined, path: string) {
  const index = value?.constructor;
  if ((typeof index !== "number" && typeof index !== "bigint") || !Array.isArray(value?.fields)) {
    invalid(path, "a constructor");
  }
  return { index: Number(index), fields: value.fields };
}

export function record(value: PlutusJson | undefined, path: string, arity: number): PlutusJson[] {
  const { index, fields } = constr(value, path);
  if (index !== 0 || fields.length !== arity) invalid(path, `a record of ${arity} fields`);
  return fields;
}

export function list(value: PlutusJson | undefined, path: string): PlutusJson[] {
  if (!Array.isArray(value?.list)) invalid(path, "a list");
  return value.list;
}

export function bytes(value: PlutusJson | undefined, path: string): string {
  if (typeof value?.bytes !== "string") invalid(path, "a byte string");
  return value.bytes.toLowerCase();
}

export function int(value: PlutusJson | undefined, path: string): bigint {
  const n = value?.int;
  if (typeof n !== "number" && typeof n !== "bigint") invalid(path, "an integer");
  return BigInt(n);
}

export function safeInt(value: PlutusJson | undefined, path: string): number {
  const n = int(value, path);
  if (n > BigInt(Number.MAX_SAFE_INTEGER) || n < BigInt(Number.MIN_SAFE_INTEGER)) {
    invalid(path, "a safe integer");
  }
  return Number(n);
}

/** `False` is `Constr 0 []`, `True` is `Constr 1 []`. */
export function bool(value: PlutusJson | undefined, path: string): boolean {
  const { index, fields } = constr(value, path);
  if (index > 1 || fields.length !== 0) invalid(path, "a Bool");
  return index === 1;
}

export function credential(value: PlutusJson | undefined, path: string): Credential {
  const { index, fields } = constr(value, path);
  if (index > 1 || fields.length !== 1) invalid(path, "a Credential");
  return { type: index === 0 ? "key" : "script", hash: bytes(fields[0], `${path}.hash`) };
}

export function stakeCredential(value: PlutusJson | undefined, path: string): StakeCredential | null {
  // Option: `Some(x)` is `Constr 0 [x]`, `None` is `Constr 1 []`.
  const option = constr(value, path);
  if (option.index === 1 && option.fields.length === 0) return null;
  if (option.index !== 0 || option.fields.length !== 1) invalid(path, "an Option");
  const { index, fields } = constr(option.fields[0], path);
  if (index === 0 && fields.length === 1) {
    return { type: "inline", credential: credential(fields[0], `${path}.credential`) };
  }
  if (index === 1 && fields.length === 3) {
    return {
      type: "pointer",
      slotNumber: int(fields[0], `${path}.slotNumber`),
      transactionIndex: int(fields[1], `${path}.transactionIndex`),
      certificateIndex: int(fields[2], `${path}.certificateIndex`),
    };
  }
  return invalid(path, "a StakeCredential");
}

export function address(value: PlutusJson | undefined, path: string): PlutusAddress {
  const [payment, stake] = record(value, path, 2);
  return {
    paymentCredential: credential(payment, `${path}.paymentCredential`),
    stakeCredential: stakeCredential(stake, `${path}.stakeCredential`),
  };
}

export function currency(value: PlutusJson | undefined, path: string): Currency {
  const [policy, name] = record(value, path, 2);
  return { policy: bytes(policy, `${path}.policy`), name: bytes(name, `${path}.name`) };
}

// ---------------------------------------------------------------------------
// Encoders: Mesh `Data`, where a string is a byte string in hex.

export function boolToData(value: boolean): Data {
  return value ? mConStr1([]) : mConStr0([]);
}

export function credentialToData(c: Credential): Data {
  return c.type === "key" ? mConStr0([c.hash]) : mConStr1([c.hash]);
}

export function stakeCredentialToData(s: StakeCredential | null): Data {
  if (s === null) return mConStr1([]);
  if (s.type === "inline") return mConStr0([mConStr0([credentialToData(s.credential)])]);
  return mConStr0([mConStr1([s.slotNumber, s.transactionIndex, s.certificateIndex])]);
}

export function plutusAddressToData(a: PlutusAddress): Data {
  return mConStr0([credentialToData(a.paymentCredential), stakeCredentialToData(a.stakeCredential)]);
}

export function currencyToData(c: Currency): Data {
  return mConStr0([c.policy, c.name]);
}

/** The Plutus `Address` of a bech32 Shelley address (base or enterprise). */
export function plutusAddressFromBech32(bech32: string): PlutusAddress {
  const parsed = deserializeAddress(bech32);
  const payment: Credential | null = parsed.scriptHash
    ? { type: "script", hash: parsed.scriptHash }
    : parsed.pubKeyHash
      ? { type: "key", hash: parsed.pubKeyHash }
      : null;
  if (payment === null) throw new Error(`Not a Shelley payment address: ${bech32}`);
  const stake: Credential | null = parsed.stakeScriptCredentialHash
    ? { type: "script", hash: parsed.stakeScriptCredentialHash }
    : parsed.stakeCredentialHash
      ? { type: "key", hash: parsed.stakeCredentialHash }
      : null;
  return {
    paymentCredential: payment,
    stakeCredential: stake === null ? null : { type: "inline", credential: stake },
  };
}
