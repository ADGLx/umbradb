/**
 * The channels a host program gives UmbraDB in place of a socket, one per connection of the module API's
 * subscription protocol: a `MessagePort`, a TEE's own transport (`src/runner/api-session.ts`, **Over a channel**).
 *
 * **The host's obligations.** A channel delivers whole messages in order, without loss or duplication, until it ends;
 * messages sent before UmbraDB registers its listener are kept by the carrier for it (UmbraDB registers in the same
 * turn it is given the channel); a carrier without {@link ApiChannel.bufferedAmount} bounds its own queue.
 */

/** One channel of the module API (see the module comment). */
export interface ApiChannel {
  /** Sends one message, in order, with no loss and no duplication until the channel ends. */
  send(message: string): void;
  /** Registers a listener for each message the peer sends; returns its disposer. */
  onMessage(listener: (message: string) => void): () => void;
  /** Registers a listener for the carrier's end; returns its disposer. */
  onClose(listener: () => void): () => void;
  /** Ends the channel gracefully. */
  close(): void;
  /** Ends the channel at once; `close()` when the carrier has no forced end. */
  terminate?(): void;
  /** The bytes queued and not yet delivered, when the carrier knows them. */
  bufferedAmount?(): number;
}

/**
 * A `MessagePort` as {@link messagePortChannel} uses it: a browser's, or a Node.js `worker_threads` one.
 */
export interface MessagePortLike {
  postMessage(message: string): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(type: "close", listener: () => void): void;
  removeEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  removeEventListener(type: "close", listener: () => void): void;
  /** Starts the delivery of its messages (a browser port's listeners need it; a Node.js port starts by itself). */
  start?(): void;
  close(): void;
}

/**
 * A channel over `port` (see the module comment): `send` posts the text, `onMessage` hears each message's data, and
 * `onClose` its `close` event, which a Node.js port fires on both ends and a browser's may never. The port's queue
 * keeps what arrives before the listener: the port starts once a message listener is registered. It has no
 * `bufferedAmount`: a port tells none. An event whose data cannot be read (a getter or a proxy's trap that throws) is
 * a message that is no text, never an exception thrown into the port's dispatch.
 */
export function messagePortChannel(port: MessagePortLike): ApiChannel {
  return Object.freeze({
    send(message: string) {
      port.postMessage(message);
    },
    onMessage(listener: (message: string) => void) {
      const heard = (event: { readonly data: unknown }): void => {
        let data: unknown;
        try {
          data = event.data;
        } catch {
          data = undefined;
        }
        listener(data as string);
      };
      port.addEventListener("message", heard);
      port.start?.();
      return () => port.removeEventListener("message", heard);
    },
    onClose(listener: () => void) {
      const heard = (): void => listener();
      port.addEventListener("close", heard);
      return () => port.removeEventListener("close", heard);
    },
    close() {
      port.close();
    },
  });
}

/**
 * Whether `text` is more than `limit` bytes in UTF-8, counted without encoding it: a UTF-16 code unit is 1 to 3 bytes,
 * a surrogate pair 4, a lone surrogate 3 (its replacement character).
 */
export function exceedsUtf8(text: string, limit: number): boolean {
  if (text.length > limit) return true;
  if (text.length * 3 <= limit) return false;
  let bytes = 0;
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else bytes += 3;
    } else bytes += 3;
    if (bytes > limit) return true;
  }
  return false;
}
