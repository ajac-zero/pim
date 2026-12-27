import { Socket } from "node:net";
import { afterAll, expect, vi } from "vitest";

/**
 * Runs around every test file, so that nothing a test started is still at work
 * when its environment is torn down. Work that outlives its file logs into a
 * worker that is closing, which fails the whole run now and then
 * (`EnvironmentTeardownError: Closing rpc while "onUserConsoleLog" was pending`).
 */

/** The real connections the file opened. A test stubs what it fetches, so there are none. */
const dialled: string[] = [];
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (this: Socket, ...args: unknown[]) {
  // Node's http passes its own already-normalized `[options, callback]`.
  const [first] = args;
  const to = (Array.isArray(first) ? first[0] : first) as {
    port?: number | string;
    path?: string | null;
    pathname?: string;
  };
  dialled.push(
    `${expect.getState().currentTestName}: port ${to?.port} ${to?.pathname ?? to?.path ?? ""}`,
  );
  return connect.apply(this, args as Parameters<typeof connect>);
} as typeof connect;

afterAll(async () => {
  // A lazy component's import, started by a render the test didn't wait for.
  await vi.dynamicImportSettled();
  Socket.prototype.connect = connect;
  expect(dialled.splice(0), "tests must stub what they fetch").toEqual([]);
});
