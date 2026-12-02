import { deriveUnifiedAccount, openWindow, readWindow, type NativeNet, type WindowState } from "truebill-native";

/**
 * QoreChain only lets an account send EVM transactions while it has a live "window" (a limited number of blocks and
 * transactions, about five hours). The agent pays from its own account, so when the window runs out it can no longer
 * pay anything. This keeps it open: it checks regularly and opens a fresh one while there is still headroom.
 */

export interface WindowReport {
  /** Whether the keeper is running at all (off for local chains and when AGENT_AUTO_WINDOW=false). */
  auto: boolean;
  live?: boolean;
  remainingTxs?: number;
  remainingBlocks?: number;
  checkedAt?: string;
  lastRenewedAt?: string;
  lastTx?: string;
  /** Plain-English problem the person should know about, cleared once the window is healthy again. */
  problem?: string;
}

export interface WindowKeeperOptions {
  net: NativeNet;
  mnemonic: string;
  /** Renew when fewer blocks than this remain (default 3,600: about an hour of headroom). */
  minBlocks?: number;
  /** Renew when fewer transactions than this remain. */
  minTxs?: number;
  /** Do not read the chain more often than this. */
  checkEveryMs?: number;
  /** After a failed renewal wait this long before trying again, so a broken account is not retried every poll. */
  retryAfterMs?: number;
  now?: () => number;
  log?: (line: string) => void;
  /** Injected in tests. */
  read?: (cosmos: string) => Promise<WindowState>;
  open?: () => Promise<string>;
  cosmos?: () => Promise<string>;
}

export class WindowKeeper {
  private r: WindowReport = { auto: true };
  private lastCheck = 0;
  private nextAttempt = 0;
  private cosmosAddr?: string;
  private busy = false;

  constructor(private o: WindowKeeperOptions) {}

  report(): WindowReport {
    return { ...this.r };
  }

  private now() { return (this.o.now ?? Date.now)(); }
  private say(s: string) { (this.o.log ?? console.log)(`[window] ${s}`); }

  private async cosmos() {
    this.cosmosAddr ??= await (this.o.cosmos ?? (async () => (await deriveUnifiedAccount(this.o.mnemonic, 0)).cosmos))();
    return this.cosmosAddr;
  }

  private healthy(w: WindowState) {
    return w.live && w.remainingBlocks >= BigInt(this.o.minBlocks ?? 3_600) && w.remainingTxs >= BigInt(this.o.minTxs ?? 40);
  }

  private record(w: WindowState) {
    this.r = { ...this.r, live: w.live, remainingTxs: Number(w.remainingTxs), remainingBlocks: Number(w.remainingBlocks), checkedAt: new Date(this.now()).toISOString() };
  }

  /** Checks the window and renews it if it is low. Never throws, and does nothing if called again too soon or while already running. */
  async tick(force = false): Promise<void> {
    if (this.busy || (!force && this.now() - this.lastCheck < (this.o.checkEveryMs ?? 30_000))) return;
    this.busy = true;
    this.lastCheck = this.now();
    try {
      const cosmos = await this.cosmos();
      let w: WindowState;
      try {
        w = await (this.o.read ?? ((c) => readWindow(this.o.net, c)))(cosmos);
      } catch (e) {
        this.r = { ...this.r, problem: `Could not read the EVM window: ${e instanceof Error ? e.message : "unknown error"}` };
        return;
      }
      this.record(w);
      if (this.healthy(w)) { delete this.r.problem; return; }
      if (this.now() < this.nextAttempt) return;
      this.say(`window is low (${w.live ? `${w.remainingBlocks} blocks, ${w.remainingTxs} txs left` : "closed"}); opening a new one`);
      try {
        const tx = await (this.o.open ?? (() => openWindow(this.o.net, this.o.mnemonic)))();
        this.r = { ...this.r, lastRenewedAt: new Date(this.now()).toISOString(), lastTx: tx };
        delete this.r.problem;
        this.say(`opened a new EVM window (${tx})`);
        try { this.record(await (this.o.read ?? ((c) => readWindow(this.o.net, c)))(cosmos)); } catch { /* the next check will refresh the numbers */ }
      } catch (e) {
        this.nextAttempt = this.now() + (this.o.retryAfterMs ?? 5 * 60_000);
        const why = e instanceof Error ? e.message : "unknown error";
        this.r = { ...this.r, problem: `The EVM window is ${w.live ? "running low" : "closed"} and could not be renewed: ${why} The agent cannot pay until this is fixed (check it has QOR for fees).` };
        this.say(`renewal failed: ${why}`);
      }
    } finally {
      this.busy = false;
    }
  }
}

/** For networks or setups where nothing needs keeping open. */
export const noWindowKeeper = { report: (): WindowReport => ({ auto: false }), tick: async () => {} };
export type WindowKeeping = Pick<WindowKeeper, "report" | "tick">;
