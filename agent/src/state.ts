import fs from "node:fs";

export type ItemStatus = "NEW" | "HOLD" | "PAID" | "REJECTED" | "SKIPPED";

export interface Item {
  key: `0x${string}`;
  uri: string;
  status: ItemStatus;
  attempts: number;
  /** Consecutive failures to download the envelope, and when to try again (backoff). */
  fetchFailures?: number;
  nextTryAt?: string;
  /** Set when paid: micro-units and ISO time, for the rolling daily cap. */
  amount?: string;
  paidAt?: string;
  /** Signature of the last logged outcome, so unchanged HOLDs are not logged every poll. */
  lastLogged?: string;
}

export interface AgentState {
  /** Highest block fully scanned for events. */
  lastBlock: string;
  /** Highest height fully searched for post-quantum-lane (cross-VM) anchor calls, which emit no EVM logs. */
  lastCosmosHeight?: string;
  items: Record<string, Item>;
}

export interface StateStore {
  load(): AgentState;
  save(s: AgentState): void;
}

export class FileState implements StateStore {
  constructor(private file: string) {}
  load(): AgentState {
    try {
      return JSON.parse(fs.readFileSync(this.file, "utf8")) as AgentState;
    } catch {
      return { lastBlock: "-1", items: {} };
    }
  }
  save(s: AgentState): void {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
    fs.renameSync(tmp, this.file);
  }
}

export class MemoryState implements StateStore {
  private s: AgentState = { lastBlock: "-1", items: {} };
  load() { return this.s; }
  save(s: AgentState) { this.s = s; }
}
