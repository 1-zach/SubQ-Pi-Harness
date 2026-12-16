// ---------------------------------------------------------------------------
// Cross-process Savant token lease.
//
// SubQ caps concurrent Savant input per organisation (5M tokens). Several Pi
// processes (CLI sessions, RPC workers, subagents) can each send
// multi-million-token prompts, so every large Savant request takes a lease in
// a shared file before it is sent, and waits (with jitter) while the total
// in-flight tokens would exceed the cap (4.5M, a buffer below 5M).
//
// The file is guarded by a lock file created with the exclusive `wx` flag and
// rewritten atomically (temp file + rename). Leases of dead processes
// (process.kill(pid, 0) fails) and leases older than 15 minutes are pruned.
// A request that waits longer than maxWaitMs proceeds anyway (never deadlock).
// ---------------------------------------------------------------------------

import * as fs from "node:fs";
import * as path from "node:path";

export const LEASE_CAP_TOKENS = 4_500_000;
const STALE_LEASE_MS = 15 * 60_000;
const STALE_LOCK_MS = 10_000;

interface Lease {
  pid: number;
  tokens: number;
  at: number;
}

/** A lease is trusted only if every field pruning and summing read is there. */
function isLease(value: unknown): value is Lease {
  if (!value || typeof value !== "object") return false;
  const l = value as Record<string, unknown>;
  return (
    typeof l.pid === "number" && Number.isInteger(l.pid) &&
    typeof l.tokens === "number" && Number.isFinite(l.tokens) &&
    typeof l.at === "number" && Number.isFinite(l.at)
  );
}

export interface LeaseFileOptions {
  file: string;
  cap?: number;
  now?: () => number;
  isAlive?: (pid: number) => boolean;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

const defaultAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

export class SavantLeases {
  private readonly file: string;
  private readonly lock: string;
  private readonly cap: number;
  private readonly now: () => number;
  private readonly isAlive: (pid: number) => boolean;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;

  constructor(opts: LeaseFileOptions) {
    this.file = opts.file;
    this.lock = `${opts.file}.lock`;
    this.cap = opts.cap ?? LEASE_CAP_TOKENS;
    this.now = opts.now ?? (() => Date.now());
    this.isAlive = opts.isAlive ?? defaultAlive;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.random = opts.random ?? Math.random;
  }

  private async withLock<T>(fn: () => T): Promise<T> {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    for (let i = 0; i < 200; i++) {
      try {
        const fd = fs.openSync(this.lock, "wx");
        fs.closeSync(fd);
        try {
          return fn();
        } finally {
          fs.rmSync(this.lock, { force: true });
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        try {
          if (this.now() - fs.statSync(this.lock).mtimeMs > STALE_LOCK_MS) fs.rmSync(this.lock, { force: true });
        } catch {
          // lock vanished meanwhile
        }
        await this.sleep(10 + Math.floor(this.random() * 20));
      }
    }
    // Could not lock for ~4s: act without the lock rather than block a request.
    return fn();
  }

  private read(): Record<string, Lease> {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (!raw || typeof raw !== "object" || !raw.leases || typeof raw.leases !== "object") return {};
      // A half-written or hand-edited file may hold a null or a string. One bad
      // entry must not throw away every live lease (prune reads .at and .pid).
      const leases: Record<string, Lease> = {};
      for (const [id, value] of Object.entries(raw.leases)) if (isLease(value)) leases[id] = value;
      return leases;
    } catch {
      return {};
    }
  }

  private write(leases: Record<string, Lease>): void {
    const tmp = `${this.file}.${process.pid}.${Math.floor(this.random() * 1e9)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ leases }));
    fs.renameSync(tmp, this.file);
  }

  private prune(leases: Record<string, Lease>): Record<string, Lease> {
    const t = this.now();
    const out: Record<string, Lease> = {};
    for (const [id, lease] of Object.entries(leases)) {
      if (t - lease.at < STALE_LEASE_MS && this.isAlive(lease.pid)) out[id] = lease;
    }
    return out;
  }

  /** Tokens currently in flight across all live processes. */
  async inFlight(): Promise<number> {
    return this.withLock(() => Object.values(this.prune(this.read())).reduce((sum, l) => sum + l.tokens, 0));
  }

  /**
   * Take a lease for `tokens`. Waits while it would push the total over the
   * cap (a lone request is always admitted). Returns true when the lease was
   * granted within maxWaitMs, false when it gave up waiting (and took the
   * lease anyway so the total stays honest).
   */
  async acquire(id: string, tokens: number, maxWaitMs = 10 * 60_000): Promise<boolean> {
    const deadline = this.now() + maxWaitMs;
    for (;;) {
      const granted = await this.withLock(() => {
        const leases = this.prune(this.read());
        delete leases[id];
        const total = Object.values(leases).reduce((sum, l) => sum + l.tokens, 0);
        if (total === 0 || total + tokens <= this.cap || this.now() >= deadline) {
          leases[id] = { pid: process.pid, tokens, at: this.now() };
          this.write(leases);
          return total === 0 || total + tokens <= this.cap ? "granted" : "forced";
        }
        return "wait";
      });
      if (granted === "granted") return true;
      if (granted === "forced") return false;
      await this.sleep(1_000 + Math.floor(this.random() * 2_000));
    }
  }

  async release(id: string): Promise<void> {
    await this.withLock(() => {
      const leases = this.prune(this.read());
      if (!(id in leases)) return;
      delete leases[id];
      this.write(leases);
    });
  }
}
