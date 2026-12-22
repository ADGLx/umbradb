import { describe, expect, it } from "vitest";
import { preview, TTL } from "./preview.ts";

const key=n=>"0x"+n.toString(16).padStart(64,"0");
const id=key(5)+"aa";
const tx={hash:key(20),ids:[key(7)+"bb",id],world:true,outcome:"success"};
const best={kind:"best",height:2,hash:key(2),parent:key(1)};
const parsed={...best,kind:"parsed",tx:[tx]};
function watch() {
  const view=preview();
  const send=(event,t=0)=>view.receive(event,t);
  const hint=(t=1)=>view.display(id,1,t);
  send(best);
  send(parsed);
  return {view,send,hint};
}
describe("provisional display only",()=>{
  it("requires a watched ID after submission and a matching best header and world call",()=>{
    const v=preview();
    v.receive(parsed,0);
    expect(v.display(id,1,1)).toBeNull();
    v.receive(best,0);
    v.receive({...parsed,hash:key(6)},0);
    expect(v.display(id,1,1)).toBeNull();
    v.receive(parsed,1);
    expect(v.display(id,2,1)).toBeNull();
    expect(v.display(key(9)+"bb",1,1)).toBeNull();
    expect(v.display(id,1,1)).toEqual({label:"Seen in block · awaiting confirmation",provisional:true,
      blockHash:key(2),height:2,transactionHash:tx.hash,expires:TTL});
  });
  it.each([[{...tx,world:false}],[{...tx,outcome:"failure"}],[{...tx,outcome:"partial"}],
    [{...tx,ids:[]}],[tx,{...tx,hash:key(99)}]].map(rows=>({rows})))("rejects ineligible or ambiguous matches %#",({rows})=>{
    const v=preview();
    v.receive(best,0);
    v.receive({...parsed,tx:rows},0);
    expect(v.display(id,1,2)).toBeNull();
  });
  it("clears on rollback, ignores late results and allows a fresh replacement",()=>{
    const {send,hint}=watch();
    send({...best,kind:"drop"});
    send(parsed);
    expect(hint()).toBeNull();
    send({...best,hash:key(77)});
    send({...parsed,hash:key(77)});
    send({...best,kind:"drop"});
    expect(hint()?.blockHash).toBe(key(77));
  });
  it("invalidates descendants on a dropped parent",()=>{
    const v=preview();
    v.receive({...best,height:1,hash:key(1),parent:key(0)},0);
    v.receive(best,0);
    v.receive(parsed,0);
    expect(v.display(id,1,2)).toBeTruthy();
    v.receive({kind:"drop",height:1,hash:key(1)},3);
    expect(v.display(id,1,4)).toBeNull();
  });
  it.each([{...best,kind:"final"},{...best,kind:"commit"},{...best,kind:"final",hash:key(77)},
    {...best,height:4,hash:key(4),parent:key(3)},{kind:"reset"}])("clears on finality, replacement, gap or lost transport %#",event=>{
    const {send,hint}=watch();
    send(event);
    send(parsed);
    expect(hint()).toBeNull();
  });
  it("doesn't refresh on duplicate parse, stall or closed stream",()=>{
    const {send,hint,view}=watch();
    send(best,TTL-1);
    send(parsed,TTL-1);
    expect(hint(TTL)).toBeNull();
    view.close();
    send(best,TTL+1);
    send(parsed,TTL+1);
    expect(hint(TTL+2)).toBeNull();
  });
});

it("fails closed on a child contradicting the last finalized parent",()=>{
  const {send,hint}=watch();
  send({kind:"final",height:1,hash:key(1)});
  send({...best,hash:key(6),parent:key(7)});
  send({...parsed,hash:key(6)});
  expect(hint()).toBeNull();
});
