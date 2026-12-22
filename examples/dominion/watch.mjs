// Follow one public transaction on the full profile, including during replay.
import { waitForConfirmation } from "../chain-client/confirmation.mjs";

const api = "http://127.0.0.1:18682";
const address = "0x"+process.env.BASES;
if (!/^0x[0-9a-f]{64}$/.test(address)) throw Error("Expected BASES");
const signal = AbortSignal.timeout(1200000);
const query = "query($address: HexEncoded!) {contractAction(address:$address){transaction{hash block{height hash} ... on RegularTransaction{identifiers}}}}";
const response = await fetch("http://127.0.0.1:8790/api/v4/graphql",{
  method:"POST",headers:{"content-type":"application/json"},signal:AbortSignal.timeout(10000),
  body:JSON.stringify({query,variables:{address:address.slice(2)}}),
});
const tx = (await response.json()).data.contractAction.transaction;
const height = BigInt(tx.block.height);
const socket = new WebSocket("ws://127.0.0.1:18682");
const world = new Promise((resolve,reject)=>{
  socket.onopen = ()=>socket.send(JSON.stringify({type:"subscribe",topics:["dominion.world"]}));
  socket.onmessage = ({data})=>{
    try {
      const frame=JSON.parse(data);
      if (frame.type==="error") throw Error("World subscription refused");
      if (frame.type==="subscribed") {
        console.log("Subscribed at",frame.height,"looking for",String(height));
        if (BigInt(frame.height)>=height) resolve("already committed");
        return;
      }
      if (frame.type!=="height" || BigInt(frame.height)<height) return;
      if (frame.hash!=="0x"+tx.block.hash || !frame.messages.some(m=>m.topic==="dominion.world" && m.value.address===address))
        throw Error("No matching world update");
      resolve("world event matched");
    } catch (error) { reject(error); }
  };
  socket.onclose=socket.onerror=()=>reject(Error("World subscription disconnected"));
  signal.addEventListener("abort",()=>reject(signal.reason),{once:true});
});
try {
  const [status,result] = await Promise.all([world,waitForConfirmation(api,"0x"+tx.identifiers[0],height-1n,signal)]);
  if (!result.accepted || result.tx.hash!=="0x"+tx.hash) throw Error("Unexpected transaction outcome");
  console.log(status,"and transaction confirmed at",result.tx.height);
} finally { socket.close(); }
