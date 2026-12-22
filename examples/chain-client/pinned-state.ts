// Read one immutable node snapshot. Never retry against the moving tip.
export function pinnedState(node: string, address: string, hash: string): Promise<Uint8Array> {
  if (!/^0x[0-9a-f]{64}$/.test(address) || !/^0x[0-9a-f]{64}$/.test(hash))
    throw Error("Expected address and block hash");
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(node);
    const timer = setTimeout(fail, 3500);
    function close() {
      clearTimeout(timer);
      socket.close();
    }
    function fail() {
      reject(Error("Pinned contract state unavailable"));
      close();
    }
    socket.onerror = fail;
    socket.onclose = () => {
      clearTimeout(timer);
      reject(Error("RPC closed"));
    };
    socket.onopen = () => socket.send(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "midnight_contractState", params: [address.slice(2), hash],
    }));
    socket.onmessage = event => {
      try {
        const {id, result} = JSON.parse(String(event.data));
        if (id !== 1 || typeof result !== "string" || result.length > 8_000_000 ||
            result.length % 2 || !/^[0-9a-f]+$/.test(result)) return fail();
        resolve(Buffer.from(result, "hex"));
        close();
      } catch { fail(); }
    };
  });
}
