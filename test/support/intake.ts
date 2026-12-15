// The intake in a test world: an Intake whose router, owner commands and approval desk do nothing unless the
// test replaces them (`unwiredHandlers`, logging nowhere), a fake chat whose events queue up for it, and the
// queue handed to it in order.
import { FakeAdapter, type FakeAdapterOptions } from "../../src/adapters/fake/index.ts";
import type { AdapterEvent } from "../../src/core/adapter/contract.ts";
import {
  Intake,
  type IntakeOptions,
  type IntakeOutcome,
  type OwnerCommands,
  type RoutedMessage,
  unwiredHandlers,
} from "../../src/core/adapter/intake.ts";
import { RegistryAdapterStore } from "../../src/core/adapter/store.ts";
import { AuditLog } from "../../src/core/audit/index.ts";
import type { Db } from "../../src/core/registry/index.ts";

/** Owner commands that do nothing, with any of them replaced. */
export function ownerCommands(o: Partial<OwnerCommands> = {}): OwnerCommands {
  return { ...unwiredHandlers(() => {}).commands, ...o };
}

/** What `testIntake` needs: the registry and the ACL; every other option has a default. */
export type TestIntakeOptions = Pick<IntakeOptions, "db" | "acl"> & Partial<IntakeOptions>;

/**
 * An Intake on `db`: no adapter, and a router, owner commands and approval desk that do nothing, unless given;
 * an audit log of its own on `db`, at `now` when given. Any option replaced.
 */
export function testIntake(o: TestIntakeOptions): Intake {
  return new Intake({
    ...unwiredHandlers(() => {}),
    adapter: () => undefined,
    ...o,
    audit: o.audit ?? new AuditLog(o.db, o.now ? { now: o.now } : {}),
  });
}

/** A fake adapter on `db`'s adapter store whose events queue up in `events`, for `drain`. */
export function queuedChat(
  db: Db,
  o: Omit<FakeAdapterOptions, "store" | "sink"> = {},
): { adapter: FakeAdapter; events: AdapterEvent[] } {
  const events: AdapterEvent[] = [];
  const adapter = new FakeAdapter({ store: new RegistryAdapterStore(db), sink: (e) => events.push(e), ...o });
  return { adapter, events };
}

/**
 * The queued events handed to `intake` one by one, in order, and taken off the queue: their outcomes. An
 * event queued while they are handled waits for the next call.
 */
export async function drain(
  events: AdapterEvent[],
  intake: Pick<Intake, "handle">,
): Promise<IntakeOutcome[]> {
  const out: IntakeOutcome[] = [];
  for (const e of events.splice(0)) out.push(await intake.handle(e));
  return out;
}

/**
 * `queuedChat` and `testIntake` together, on one clock (`now`): the intake reads that fake adapter, routes into
 * `routed`, and `run` drains the queue. Any intake option replaced.
 */
export function intakeWorld(o: TestIntakeOptions) {
  const { adapter, events } = queuedChat(o.db, o.now ? { now: o.now } : {});
  const routed: RoutedMessage[] = [];
  const audit = o.audit ?? new AuditLog(o.db, o.now ? { now: o.now } : {});
  const intake = testIntake({
    adapter: () => adapter,
    router: { route: (m) => routed.push(m) },
    ...o,
    audit,
  });
  return { db: o.db, adapter, events, routed, audit, intake, run: () => drain(events, intake) };
}
