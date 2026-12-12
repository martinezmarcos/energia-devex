import type { BuiltTx } from "@meshsdk/core";

// Sending a built transaction with the connected wallet: the last part of every
// action the screens take. Apart from ./cofiActions.ts so that the treasury
// steps (./treasuryActions.ts) use it without the cofi blueprint.

/** Phases the screen shows while a transaction goes out. */
export type Phase = "building" | "signing" | "sending";

/** Sign with the connected wallet and send. Returns the transaction hash. */
export async function signAndSend(built: BuiltTx, onPhase: (phase: Phase) => void): Promise<string> {
  onPhase("signing");
  await built.sign();
  onPhase("sending");
  await built.submit();
  return built.txHash;
}
