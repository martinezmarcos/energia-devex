import type { BuiltTx, ISubmitter } from "@meshsdk/core";

import { markSpent } from "./freshPayer";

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
  markSpent(built.inputs);
  return built.txHash;
}

/**
 * Send a transaction that already holds every signature it needs, byte for
 * byte, through the provider that `BuiltTx.submit` uses. For one signed among
 * several people (./multisigReview.ts), which is no longer a `BuiltTx`.
 */
export async function submitSigned(submitter: Pick<ISubmitter, "submitTx">, tx: string): Promise<void> {
  await submitter.submitTx(tx);
}
