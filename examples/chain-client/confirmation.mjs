// Subscribe before reading so a block committed during setup cannot be missed.
// Call again with the same pre-submit height after disconnect; never resubmit.
export function waitForConfirmation(api, identifier, after, signal = AbortSignal.timeout(80000)) {
  if (!/^0x(?:[0-9a-f]{2})+$/.test(identifier) || !/^\d+$/.test(String(after))) throw Error("Invalid confirmation key");
  signal.throwIfAborted();
  const socket = new WebSocket(api.replace(/^http/, "ws"));
  return new Promise((resolve,reject) => {
    let active = true, reading = false, pending = false;
    function finish(error, result) {
      if (!active) return;
      active = false;
      signal.removeEventListener("abort", abort);
      socket.close();
      if (error) reject(error);
      else resolve(result);
    }
    const abort = () => finish(signal.reason);
    async function check() {
      if (reading) { pending = true; return; }
      reading = true;
      try {
        do {
          pending = false;
          const res = await fetch(api+"/chain/transaction?identifier="+identifier, {signal});
          if (!res.ok) throw Error("Transaction lookup failed: "+res.status);
          const { transactions } = await res.json();
          const tx = transactions.find(row => BigInt(row.height)>BigInt(after) && row.identifiers?.includes(identifier));
          if (!tx) continue;
          if (tx.outcome === "success" && !Array.isArray(tx.segments)) throw Error("Segment results unavailable");
          finish(null, { tx, accepted: tx.outcome === "success" && tx.segments.every(s=>s.success===true) });
        } while (active && pending);
      } catch (error) { finish(error); }
      finally { reading = false; }
    }
    signal.addEventListener("abort",abort,{once:true});
    socket.onopen = () => socket.send(JSON.stringify({type:"subscribe",topics:{"chain.confirmations":{identifier:[identifier]}}}));
    socket.onmessage = ({data}) => {
      try {
        const frame = JSON.parse(data);
        if (frame.type==="error") throw Error("Confirmation subscription refused");
        if (frame.type==="subscribed" || frame.messages?.some(m=>m.value.identifier===identifier)) void check();
      } catch (error) { finish(error); }
    };
    socket.onclose = socket.onerror = () => finish(Error("Confirmation stream disconnected"));
  });
}
