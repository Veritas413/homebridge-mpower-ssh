import { Logger } from '../logger';
import { SSHClient } from '../ssh/client';
import type { SSHConnectionConfig } from '../ssh/types';
import { parseMultiFieldOutput, parseRelayState } from './parser';

export interface ElectricalMeasurements {
  readonly activePower?: number;
  readonly voltage?: number;
  readonly current?: number;
  readonly powerFactor?: number;
}

export interface SSHTransport {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  getIsConnected(): boolean;
  readFile(path: string): Promise<string>;
  exec(command: string): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number | null }>;
}

type RelayListener = (state: boolean) => void;
type MeasurementListener = (measurements: ElectricalMeasurements) => void;
type AvailabilityListener = (available: boolean) => void;
export type ControlSource = 'HAP' | 'Matter' | 'plugin';

export class MPowerDevice {
  private readonly client: SSHTransport;
  private readonly listeners = new Map<number, Set<RelayListener>>();
  private readonly measurementListeners = new Map<number, Set<MeasurementListener>>();
  private readonly availabilityListeners = new Set<AvailabilityListener>();
  private readonly states = new Map<number, boolean>();
  private operation = Promise.resolve();
  private pollTimer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private consecutiveConnectionFailures = 0;
  private nextConnectionAttemptAt = 0;
  private available?: boolean;

  constructor(
    readonly name: string,
    readonly host: string,
    private readonly relays: readonly number[],
    private readonly pollIntervalSeconds: number,
    private readonly logger: Logger,
    connection: SSHConnectionConfig,
    client?: SSHTransport,
  ) {
    this.client = client ?? new SSHClient(connection, logger, name);
  }

  start(): void {
    this.stopped = false;
    this.schedulePoll();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    await this.operation;
    await this.client.disconnect();
  }

  onRelayState(relay: number, listener: RelayListener): () => void {
    const listeners = this.listeners.get(relay) ?? new Set<RelayListener>();
    listeners.add(listener);
    this.listeners.set(relay, listeners);
    return () => listeners.delete(listener);
  }

  getCachedRelayState(relay: number): boolean | undefined {
    return this.states.get(relay);
  }

  onMeasurements(relay: number, listener: MeasurementListener): () => void {
    const listeners = this.measurementListeners.get(relay) ?? new Set<MeasurementListener>();
    listeners.add(listener);
    this.measurementListeners.set(relay, listeners);
    return () => listeners.delete(listener);
  }

  onAvailability(listener: AvailabilityListener): () => void {
    this.availabilityListeners.add(listener);
    if (this.available !== undefined) listener(this.available);
    return () => this.availabilityListeners.delete(listener);
  }

  readRelay(relay: number): Promise<boolean> {
    return this.enqueue(async () => {
      await this.ensureConnected();
      const state = parseRelayState(await this.client.readFile(`/proc/power/relay${relay}`));
      this.publish(relay, state);
      return state;
    });
  }

  setRelay(relay: number, state: boolean, source: ControlSource = 'plugin'): Promise<void> {
    const target = state ? 'ON' : 'OFF';
    this.logger.info(`Control request via ${source} for ${this.name} relay ${relay}: ${target}`);
    return this.enqueue(async () => {
      try {
        await this.ensureConnected();
        const result = await this.client.exec(`echo ${state ? '1' : '0'} > /proc/power/relay${relay}`);
        if (result.exitCode !== 0) throw new Error(result.stderr || `exit code ${result.exitCode}`);
        this.publish(relay, state);
        this.logger.info(`Control applied via ${source} for ${this.name} relay ${relay}: ${target}`);
      } catch (error) {
        this.logger.warn(
          `Control failed via ${source} for ${this.name} relay ${relay}: ${target}; ${(error as Error).message}`,
        );
        throw new Error(`Failed to set relay ${relay} on ${this.name}: ${(error as Error).message}`);
      }
    });
  }

  logControlDenied(relay: number, state: boolean, source: ControlSource): void {
    this.logger.warn(
      `Control denied via ${source} for ${this.name} relay ${relay}: ${state ? 'ON' : 'OFF'} (allowControl is false)`,
    );
  }

  async poll(): Promise<void> {
    if (Date.now() < this.nextConnectionAttemptAt) return;
    try {
      await this.enqueue(() => this.ensureConnected());
      this.consecutiveConnectionFailures = 0;
      this.nextConnectionAttemptAt = 0;
    } catch (error) {
      this.consecutiveConnectionFailures += 1;
      const retrySeconds = Math.min(300, this.pollIntervalSeconds * (2 ** (this.consecutiveConnectionFailures - 1)));
      this.nextConnectionAttemptAt = Date.now() + retrySeconds * 1000;
      this.publishAvailability(false);
      this.logger.warn(
        `Unable to connect to ${this.name} (${this.host}): ${(error as Error).message}; retrying in ${retrySeconds}s`,
      );
      return;
    }
    if (this.stopped || this.relays.length === 0) return;
    try {
      await this.pollRelays();
    } catch (error) {
      this.logger.warn(`Unable to poll ${this.name}: ${(error as Error).message}`);
      if (!this.client.getIsConnected()) this.publishAvailability(false);
    }
  }

  private pollRelays(): Promise<void> {
    return this.enqueue(async () => {
      await this.ensureConnected();
      const base = '/proc/power';
      const command = this.relays.flatMap(relay => [
        `printf '\n__relay_${relay}__\n'`,
        `printf 'relay='; cat ${base}/relay${relay}`,
        `printf '\npower='; cat ${base}/active_pwr${relay}`,
        `printf '\nvoltage='; cat ${base}/v_rms${relay}`,
        `printf '\ncurrent='; cat ${base}/i_rms${relay}`,
        `printf '\npf='; cat ${base}/pf${relay}`,
      ]).join('; ');
      const output = (await this.client.exec(command)).stdout;
      const sections = output.split(/(?:^|\r?\n)__relay_(\d+)__\r?\n/);
      const byRelay = new Map<number, string>();
      for (let i = 1; i + 1 < sections.length; i += 2) byRelay.set(Number(sections[i]), sections[i + 1]);
      for (const relay of this.relays) {
        const parsed = parseMultiFieldOutput(byRelay.get(relay) ?? '');
        if (parsed.relay === undefined) {
          this.logger.warn(`Unable to poll relay ${relay} on ${this.name}: no relay state returned`);
          continue;
        }
        this.publish(relay, parsed.relay);
        const measurements: ElectricalMeasurements = {
          activePower: parsed.activePower,
          voltage: parsed.voltage,
          current: parsed.current,
          powerFactor: parsed.powerFactor,
        };
        for (const listener of this.measurementListeners.get(relay) ?? []) listener(measurements);
      }
    });
  }

  private schedulePoll(): void {
    if (this.stopped) return;
    this.pollTimer = setTimeout(() => void this.poll().finally(() => this.schedulePoll()), this.pollIntervalSeconds * 1000);
    this.pollTimer.unref();
  }

  private async ensureConnected(): Promise<void> {
    try {
      if (!this.client.getIsConnected()) await this.client.connect();
      this.publishAvailability(true);
    } catch (error) {
      this.publishAvailability(false);
      throw error;
    }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operation.then(operation, operation);
    this.operation = result.then(() => undefined, () => undefined);
    return result;
  }

  private publish(relay: number, state: boolean): void {
    this.states.set(relay, state);
    for (const listener of this.listeners.get(relay) ?? []) listener(state);
  }

  private publishAvailability(available: boolean): void {
    if (this.available === available) return;
    this.available = available;
    for (const listener of this.availabilityListeners) listener(available);
  }
}
