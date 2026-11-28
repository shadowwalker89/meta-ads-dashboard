import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import {
  createBrowserControlRuntime,
  createBrowserControlStack,
  startBrowserControlLifecycle,
  waitForShutdownSignal,
  type ShutdownSignalSource,
} from "../src/browser-control-process.js";

/**
 * Process-shell tests for the Browser Control process.
 *
 * Only the signal wiring and the composition of the stack are under test.
 * Nothing here starts Chromium, Xvfb, x11vnc or websockify, opens a port, or
 * sends a real signal: the signal source is a hand-written fake, exactly like
 * the session-host fake in the runtime tests. A real BrowserSessionManager is
 * never asked to launch anything, which is what lets this run on a machine
 * with no X server.
 *
 * The idle keep-alive these tests used to cover is deliberately GONE. It
 * existed only because there was no listener; now that a real socket holds the
 * event loop open, a timer would be actively harmful — it would keep a process
 * alive whose listener had failed to bind, hiding the failure from systemd.
 * There is therefore no test asserting a hold is taken, because there is no
 * hold to take.
 */

interface FakeSignalSource extends ShutdownSignalSource {
  emit(signal: NodeJS.Signals): void;
  listenerCount(): number;
}

function fakeSignalSource(): FakeSignalSource {
  const listeners = new Map<NodeJS.Signals, Set<() => void>>();
  return {
    once: (signal, listener) => {
      const existing = listeners.get(signal) ?? new Set();
      existing.add(listener);
      listeners.set(signal, existing);
    },
    removeListener: (signal, listener) => {
      listeners.get(signal)?.delete(listener);
    },
    emit: (signal) => {
      for (const listener of [...(listeners.get(signal) ?? [])]) listener();
    },
    listenerCount: () =>
      [...listeners.values()].reduce((total, set) => total + set.size, 0),
  };
}

function fakeRuntime() {
  const calls = { shutdown: 0 };
  return {
    calls,
    runtime: {
      shutdown: async () => {
        calls.shutdown += 1;
      },
    },
  };
}

/** Records whether the listener was closed, and in which order. */
function fakeListener(events: string[]) {
  return {
    listener: {
      close: async () => {
        events.push("listener.close");
      },
    },
  };
}

test("both SIGINT and SIGTERM are wired to the runtime shutdown", async () => {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    const source = fakeSignalSource();
    const { runtime, calls } = fakeRuntime();

    const waiting = waitForShutdownSignal({ runtime, source });
    source.emit(signal);
    await waiting;

    assert.equal(calls.shutdown, 1, `${signal} must shut the runtime down`);
  }
});

test("the process stays alive until a signal, then releases its listeners", async () => {
  const source = fakeSignalSource();
  const { runtime, calls } = fakeRuntime();

  const waiting = waitForShutdownSignal({ runtime, source });
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(calls.shutdown, 0, "no teardown without a signal");
  let settled = false;
  void waiting.then(() => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(settled, false, "the awaited promise must not resolve early");

  assert.equal(source.listenerCount(), 2, "one listener per default signal");
  source.emit("SIGTERM");
  await waiting;
  assert.equal(settled, true);
  assert.equal(source.listenerCount(), 0, "listeners are detached so the loop can drain");
});

test("a second signal cannot start a second teardown", async () => {
  const source = fakeSignalSource();
  const { runtime, calls } = fakeRuntime();

  const waiting = waitForShutdownSignal({ runtime, source });
  source.emit("SIGINT");
  source.emit("SIGTERM");
  source.emit("SIGINT");
  await waiting;

  assert.equal(calls.shutdown, 1, "only the first signal tears down");
});

test("a failing runtime shutdown rejects instead of reporting a clean stop", async () => {
  const source = fakeSignalSource();
  const waiting = waitForShutdownSignal({
    runtime: { shutdown: async () => { throw new Error("display cleanup was incomplete"); } },
    source,
  });

  source.emit("SIGTERM");

  await assert.rejects(waiting, /display cleanup was incomplete/);
  assert.equal(source.listenerCount(), 0, "listeners are released even when teardown fails");
});

test("signals can be narrowed, and unlisted signals are ignored", async () => {  const source = fakeSignalSource();
  const { runtime, calls } = fakeRuntime();

  const waiting = waitForShutdownSignal({ runtime, source, signals: ["SIGTERM"] });
  source.emit("SIGINT");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls.shutdown, 0, "SIGINT is not subscribed, so it is ignored here");
  assert.equal(source.listenerCount(), 1);

  source.emit("SIGTERM");
  await waiting;
  assert.equal(calls.shutdown, 1);
});

test("createBrowserControlRuntime() returns a stopped-before-start owner backed by a session host", async () => {
  const runtime = createBrowserControlRuntime();

  assert.equal(runtime.runtimeState, "created");
  // Nothing is launched by construction — the BrowserSessionManager is only
  // built on start(), and start() is what a real process entrypoint calls.
  await assert.rejects(runtime.prepare("connection-a"), /has not been started/);

  await runtime.start();
  assert.equal(runtime.runtimeState, "running");
  await runtime.shutdown();
  assert.equal(runtime.runtimeState, "stopped");
});

test("teardown closes the listener before the runtime, so no new browser is admitted", async () => {
  const source = fakeSignalSource();
  const events: string[] = [];
  const { runtime, calls } = fakeRuntime();
  const { listener } = fakeListener(events);
  runtime.shutdown = async () => {
    calls.shutdown += 1;
    events.push("runtime.shutdown");
  };

  const waiting = waitForShutdownSignal({ runtime, listener, source });
  source.emit("SIGTERM");
  await waiting;

  assert.deepEqual(events, ["listener.close", "runtime.shutdown"]);
});

test("a failing runtime shutdown still releases the listener and the port", async () => {
  const source = fakeSignalSource();
  const events: string[] = [];
  const { listener } = fakeListener(events);
  const waiting = waitForShutdownSignal({
    runtime: { shutdown: async () => { throw new Error("display cleanup was incomplete"); } },
    listener,
    source,
  });

  source.emit("SIGTERM");

  await assert.rejects(waiting, /display cleanup was incomplete/);
  assert.deepEqual(events, ["listener.close"], "the listener is released even when teardown fails");
  assert.equal(source.listenerCount(), 0, "listeners are released even when teardown fails");
});

test("createBrowserControlStack() shares one display manager between the runtime and the credential seam", async () => {
  const stack = createBrowserControlStack();
  try {
    assert.equal(stack.runtime.runtimeState, "created");

    // The single point of this wiring: the credential seam must read the SAME
    // display manager the runtime starts displays through. Two instances would
    // leave the seam with an empty map and an "display is not active" error at
    // the exact moment the Dashboard asks for the password.
    assert.equal(
      (stack.credentials as unknown as { displays: unknown }).displays,
      stack.displays
    );

    // With no display running the seam must refuse — and the message proves it
    // queried a live manager rather than a disconnected copy.
    assert.throws(
      () => stack.credentials.viewCredential("profile-alpha"),
      /Remote browser display is not active/
    );
  } finally {
    await stack.runtime.shutdown();
  }
});

test("onShutdown runs once, after listener.close and before runtime.shutdown", async () => {
  const source = fakeSignalSource();
  const events: string[] = [];
  const { runtime } = fakeRuntime();
  runtime.shutdown = async () => {
    events.push("runtime.shutdown");
  };
  const { listener } = fakeListener(events);

  const waiting = waitForShutdownSignal({
    runtime,
    listener,
    source,
    onShutdown: () => {
      events.push("onShutdown");
    },
  });

  source.emit("SIGINT");
  source.emit("SIGTERM");
  source.emit("SIGINT");
  await waiting;

  assert.deepEqual(events, ["listener.close", "onShutdown", "runtime.shutdown"]);
});

test("onShutdown still runs when listener.close throws", async () => {
  const source = fakeSignalSource();
  const events: string[] = [];
  const { runtime } = fakeRuntime();

  const waiting = waitForShutdownSignal({
    runtime,
    listener: {
      close: async () => {
        events.push("listener.close");
        throw new Error("port release failed");
      },
    },
    source,
    onShutdown: () => {
      events.push("onShutdown");
    },
  });

  source.emit("SIGTERM");
  await assert.rejects(waiting, /port release failed/);
  assert.deepEqual(events, ["listener.close", "onShutdown"]);
});

test("the lifecycle keeps the reaper running until shutdown, then tears down in order", async () => {
  const source = fakeSignalSource();
  const events: string[] = [];
  const log: string[] = [];

  // waitForShutdownSignal attaches its listeners only after startup is complete,
  // so the first `once` is a reliable "fully started" marker. Without it the
  // assertion below would race the async start/listen steps.
  let markStarted: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const lifecycleSource: ShutdownSignalSource = {
    once: (signal, listener) => {
      markStarted();
      source.once(signal, listener);
    },
    removeListener: (signal, listener) => source.removeListener(signal, listener),
  };

  const waiting = startBrowserControlLifecycle({
    runtime: {
      start: async () => {
        events.push("runtime.start");
      },
      shutdown: async () => {
        events.push("runtime.shutdown");
      },
    },
    listener: {
      listen: async (): Promise<AddressInfo> => {
        events.push("listener.listen");
        return { address: "127.0.0.1", family: "IPv4", port: 7443 };
      },
      close: async () => {
        events.push("listener.close");
      },
    },
    reaper: {
      start: () => {
        events.push("reaper.start");
      },
      stop: () => {
        events.push("reaper.stop");
      },
    },
    handoffs: {
      clear: () => {
        events.push("handoffs.clear");
      },
    },
    viewer: {
      close: () => {
        events.push("viewer.close");
      },
    },
    log: (line) => log.push(line),
    source: lifecycleSource,
  });

  await started;
  // Before a signal the reaper must still be alive. An eager stop() at startup
  // (the bug this test guards) would already appear here.
  assert.deepEqual(events, ["runtime.start", "listener.listen", "reaper.start"]);

  source.emit("SIGTERM");
  await waiting;

  assert.deepEqual(events, [
    "runtime.start",
    "listener.listen",
    "reaper.start",
    "listener.close",
    "reaper.stop",
    "runtime.shutdown",
    "handoffs.clear",
    "viewer.close",
  ]);
  assert.equal(log.length, 2);
  assert.match(log[0], /^\[BrowserControl\] listening on 127\.0\.0\.1:7443/);
  assert.equal(log[1], "[BrowserControl] stopped");
});
