// Cumulative charging energy, integrated from the displayed power (ADR 0003). Pure, no I/O.
//
// - Each reading's power is held until the next reading (left Riemann sum): E += P(previous) x dt.
// - No integration over a gap longer than `maxGapMs` (3 polling intervals): an outage or a stale cache adds
//   nothing; under-counting is preferred to inventing energy.
// - A missing or aberrant power value adds nothing and breaks the chain like a gap.
// - The total never decreases.

export interface IntegratorOptions {
  /** Largest interval integrated between two readings, in ms */
  maxGapMs: number;
  /** Starting total, in Wh (restored) */
  initialWh?: number;
}

export class EnergyIntegrator {
  readonly #maxGapMs: number;
  #totalWh: number;
  #previous: { at: number; powerW: number } | undefined;

  constructor(options: IntegratorOptions) {
    this.#maxGapMs = options.maxGapMs;
    const initial = options.initialWh ?? 0;
    this.#totalWh = Number.isFinite(initial) && initial > 0 ? initial : 0;
  }

  get totalWh(): number {
    return this.#totalWh;
  }

  /**
   * Adds a reading taken at `at` (ms, monotonic) with the displayed power (W), or undefined when no
   * usable power is known. Returns the energy added, in Wh.
   */
  add(at: number, powerW: number | undefined): number {
    let added = 0;
    const previous = this.#previous;
    if (previous !== undefined) {
      const dt = at - previous.at;
      if (dt > 0 && dt <= this.#maxGapMs) {
        added = (previous.powerW * dt) / 3_600_000;
        this.#totalWh += added;
      }
    }
    this.#previous = powerW === undefined || !Number.isFinite(powerW) || powerW < 0 || at < (previous?.at ?? Number.NEGATIVE_INFINITY)
      ? undefined
      : { at, powerW };
    return added;
  }

  /** Breaks the chain: the next reading starts a new interval (outage, stale cache). */
  interrupt(): void {
    this.#previous = undefined;
  }

  /** Raises the total to at least `wh` (never lowers it). */
  raiseTo(wh: number): void {
    if (Number.isFinite(wh) && wh > this.#totalWh) {
      this.#totalWh = wh;
    }
  }
}
