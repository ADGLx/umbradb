import type { AlignedValue } from "../../vendor/ledger/v9/pkg/midnight_ledger_wasm_v9_fs.js";

export function mapKey(site: boolean, id: string): AlignedValue {
  const length = site ? 2 : 32;
  const bytes = Buffer.alloc(length);
  if (site) {
    if (!/^(0|[1-9]\d{0,4})$/.test(id) || Number(id) > 65535) throw Error("Invalid site");
    bytes.writeUInt16LE(Number(id));
  } else {
    if (!/^0x[0-9a-f]{64}$/.test(id)) throw Error("Invalid identifier");
    bytes.set(Buffer.from(id.slice(2), "hex"));
  }
  let end = length;
  while (end && !bytes[end - 1]) end--;
  return { value: [new Uint8Array(bytes.subarray(0, end))], alignment: [{ tag: "atom", value: { tag: "bytes", length } }] };
}
