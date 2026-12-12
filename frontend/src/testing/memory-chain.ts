import {
  type Asset,
  type BuiltTx,
  DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
  type IFetcher,
  type ISubmitter,
  toMeshUtxo,
  type UTxO,
} from "@meshsdk/core";

// An in-memory ledger for tests that build real transactions offline: the
// cofi builders' tests (protocol/cofi.test.ts) and the multi-signature ones
// (multisig.test.ts).

/** An in-memory ledger: enough of IFetcher for TxBuilder and the contracts. */
export class MemoryChain implements IFetcher, ISubmitter {
  private readonly utxos = new Map<string, UTxO>();
  private seq = 0;

  /** A UTxO out of thin air: funds, a Settings instance, a Smart Wallet. */
  put(address: string, amount: Asset[], plutusData?: string): UTxO {
    const txHash = (++this.seq).toString(16).padStart(64, "f");
    const utxo: UTxO = { input: { txHash, outputIndex: 0 }, output: { address, amount, plutusData } };
    this.utxos.set(`${txHash}#0`, utxo);
    return utxo;
  }

  /** Apply a built transaction: spend its inputs, add its outputs. */
  apply(built: BuiltTx): void {
    for (const input of built.inputs) {
      const ref = `${input.txHash}#${input.outputIndex}`;
      if (!this.utxos.delete(ref)) throw new Error(`Input ${ref} is not unspent`);
    }
    for (const out of built.outputs) {
      const utxo = toMeshUtxo(out);
      this.utxos.set(`${utxo.input.txHash}#${utxo.input.outputIndex}`, utxo);
    }
  }

  at(address: string): UTxO[] {
    return [...this.utxos.values()].filter((u) => u.output.address === address);
  }

  async fetchAddressUTxOs(address: string, asset?: string): Promise<UTxO[]> {
    return this.at(address).filter(
      (u) => asset === undefined || u.output.amount.some((a) => a.unit === asset),
    );
  }
  async fetchUTxOs(hash: string, index?: number): Promise<UTxO[]> {
    return [...this.utxos.values()].filter(
      (u) => u.input.txHash === hash && (index === undefined || u.input.outputIndex === index),
    );
  }
  async fetchProtocolParameters() {
    return DEFAULT_PROTOCOL_PARAMETERS;
  }
  async fetchCostModels() {
    return [DEFAULT_V1_COST_MODEL_LIST, DEFAULT_V2_COST_MODEL_LIST, DEFAULT_V3_COST_MODEL_LIST];
  }
  async get(url: string): Promise<unknown> {
    throw new Error(`MemoryChain has no ${url}: pass \`now\``);
  }
  async submitTx(): Promise<string> {
    throw new Error("MemoryChain does not submit: apply the BuiltTx");
  }
  private unused(): never {
    throw new Error("not used by the cofi builders");
  }
  fetchAccountInfo = () => this.unused();
  fetchAddressTxs = () => this.unused();
  fetchAssetAddresses = () => this.unused();
  fetchAssetMetadata = () => this.unused();
  fetchBlockInfo = () => this.unused();
  fetchCollectionAssets = () => this.unused();
  fetchTxInfo = () => this.unused();
  fetchGovernanceProposal = () => this.unused();
}
