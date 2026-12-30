// The v9 node store exposes a Zswap key but no loadZswapState equivalent.
// Until it does, join only the exact same finalized action from GraphQL.
const hex = value => {
  if (!/^0x(?:[a-f0-9]{2})+$/.test(value)) throw Error("Missing or malformed construction bytes");
  return value;
};

export function joinConstruction(local, action) {
  const source = action?.transaction?.block;
  if (!source || "0x" + source.hash !== local.state.hash || String(source.height) !== local.state.height ||
      BigInt(local.state.height) > BigInt(local.block.height) || local.block.protocolVersion !== local.state.protocolVersion)
    throw Error("Contract action and construction anchor disagree");
  return Object.freeze({
    blockHash: local.block.hash, height: local.block.height, protocolVersion: local.block.protocolVersion,
    state: hex(local.state.bytes), parameters: hex(local.parameters), zswap: hex("0x" + action.zswapState),
  });
}

export function constructionReader(api, graphql) {
  let recent;
  return async (address, height, signal = AbortSignal.timeout(10000)) => {
    if (!/^0x[0-9a-f]{64}$/.test(address) || !/^\d+$/.test(String(height))) throw Error("Expected address and finalized height");
    const response = await fetch(api + "/contracts/state?" + new URLSearchParams({ address, height, format: "json" }), { signal });
    if (!response.ok) throw Error("Contract state unavailable");
    const local = await response.json();
    if (local.block.height !== String(height)) throw Error("Unexpected construction height");
    const key = address + ":" + local.state.hash;
    if (recent?.key === key) return joinConstruction(local, recent.action);
    // Older Zswap material may be pruned. Refuse a newer action instead of mixing heights.
    const query = 'query($address: HexEncoded!) { contractAction(address:$address) { zswapState transaction { block { height hash } } } }';
    const remote = await fetch(graphql, { method: "POST", signal, headers: {"content-type":"application/json"},
      body:JSON.stringify({query, variables:{address:address.slice(2)}}) });
    if (!remote.ok) throw Error("Zswap unavailable");
    const { data, errors } = await remote.json();
    if (errors) throw Error("Zswap query failed");
    const action = data?.contractAction;
    const result = joinConstruction(local, action);
    recent = { key, action };
    return result;
  };
}
