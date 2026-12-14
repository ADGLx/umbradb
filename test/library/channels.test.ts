import { MessageChannel } from "node:worker_threads";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { exceedsUtf8, type MessagePortLike, messagePortChannel } from "../../src/library/channels.js";
import { until } from "./channel-fixtures.js";

/**
 * The module API's channel carrier, unit by unit `[CI]`:
 * - `messagePortChannel` over a real `worker_threads` `MessageChannel`: text both ways, a message kept until the
 *   listener registers, the peer's close heard, the listeners disposed; over a host's port-like object, an event whose
 *   data cannot be read is a message that is no text, nothing thrown into the port's dispatch;
 * - the UTF-8 count of a message, against Node.js's own (`Buffer.byteLength`).
 */

describe("messagePortChannel over a worker_threads MessageChannel", () => {
  it("carries text both ways, keeps a message sent before the listener, hears the peer's close, disposes its listeners", async () => {
    const { port1, port2 } = new MessageChannel();
    const a = messagePortChannel(port1);
    const b = messagePortChannel(port2);
    a.send("before any listener");
    const heard: string[] = [];
    const stop = b.onMessage((message) => heard.push(message));
    await until(() => heard.length === 1, "the kept message");
    b.send("back");
    const back: string[] = [];
    a.onMessage((message) => back.push(message));
    await until(() => back.length === 1, "the answer");
    expect(heard).toEqual(["before any listener"]);
    expect(back).toEqual(["back"]);
    // A disposed listener hears nothing more; one registered after it hears what follows. (A Node.js port holds its
    // close event back while a message waits with no listener, so the second listener also lets the close through.)
    stop();
    const later: string[] = [];
    b.onMessage((message) => later.push(message));
    a.send("after the disposer");
    await until(() => later.length === 1, "the later listener's message");
    expect(heard).toEqual(["before any listener"]);
    expect(later).toEqual(["after the disposer"]);
    let closed = 0;
    b.onClose(() => {
      closed += 1;
    });
    a.close();
    await until(() => closed === 1, "the peer's close");
  });

  it("is an ApiChannel without bufferedAmount or terminate (a port tells neither)", () => {
    const { port1, port2 } = new MessageChannel();
    const channel = messagePortChannel(port1);
    expect(channel.bufferedAmount).toBeUndefined();
    expect(channel.terminate).toBeUndefined();
    port1.close();
    port2.close();
  });
});

describe("messagePortChannel over a host's port-like object", () => {
  /** A port-like object of a host's own: it dispatches each event it is given to its message listeners. */
  function hostPort() {
    const listeners = new Set<(event: { readonly data: unknown }) => void>();
    const port: MessagePortLike = {
      postMessage: () => undefined,
      addEventListener: (type: "message" | "close", listener: never) => {
        if (type === "message") listeners.add(listener);
      },
      removeEventListener: (type: "message" | "close", listener: never) => {
        if (type === "message") listeners.delete(listener);
      },
      close: () => undefined,
    };
    const dispatch = (event: { readonly data: unknown }): void => {
      for (const listener of [...listeners]) listener(event);
    };
    return { port, dispatch, listeners };
  }

  it("a message whose data cannot be read is no text: nothing is thrown into the port's dispatch, the next message is read", () => {
    const { port, dispatch, listeners } = hostPort();
    const heard: unknown[] = [];
    messagePortChannel(port).onMessage((message) => heard.push(message));
    expect(listeners.size).toBe(1);
    const unreadable = Object.defineProperty({}, "data", {
      get() {
        throw new Error("host event data getter");
      },
    }) as { readonly data: unknown };
    expect(() => dispatch(unreadable)).not.toThrow();
    expect(() => dispatch(new Proxy({ data: "x" }, { get: () => { throw new Error("host get trap"); } }))).not.toThrow();
    dispatch({ data: "next" });
    expect(heard).toEqual([undefined, undefined, "next"]);
  });
});

describe("a message's size in UTF-8 bytes", () => {
  it("agrees with Buffer.byteLength at and around every limit (fast-check, seed 6006, 300 runs)", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary", maxLength: 40 }), fc.integer({ min: 0, max: 200 }), (text, limit) => {
        expect(exceedsUtf8(text, limit)).toBe(Buffer.byteLength(text, "utf8") > limit);
      }),
      { seed: 6006, numRuns: 300 },
    );
  });

  it("counts each kind of code unit: 1, 2, 3 bytes, a surrogate pair 4, a lone surrogate 3", () => {
    expect(exceedsUtf8("a", 0)).toBe(true);
    expect(exceedsUtf8("é", 1)).toBe(true);
    expect(exceedsUtf8("é", 2)).toBe(false);
    expect(exceedsUtf8("€", 2)).toBe(true);
    expect(exceedsUtf8("€", 3)).toBe(false);
    expect(exceedsUtf8("😀", 3)).toBe(true);
    expect(exceedsUtf8("😀", 4)).toBe(false);
    expect(exceedsUtf8("\ud800", 2)).toBe(true);
    expect(exceedsUtf8("\ud800", 3)).toBe(false);
    expect(exceedsUtf8("\ud800x", 4)).toBe(false);
  });
});
