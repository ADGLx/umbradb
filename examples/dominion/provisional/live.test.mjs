import { openingRoute } from "./opening.ts";
import { expect, test } from "vitest";
import { defineArea } from "umbradb";
import { previewHooks as hooks, previewRoute } from "./live.ts";

test("only a live world transaction above the reader floor gives a reversible hint", async () => {
  const p = {};
  const bytes = n => Buffer.alloc(32, n);
  const hex = b => "0x" + b.toString("hex");
  const bases = hex(bytes(4));
  const id = Buffer.alloc(33, 5);
  const tx = { kind:"regular", hash:bytes(2), identifiers:[id], outcome:"success",
    segments:[{calls:[{address:bytes(4)}]}] };
  const b = {height:6n, hash:bytes(6), parentHash:bytes(5), settings:{bases},
    items:new Map([["block-parsed",{transactions:[tx]}]])};
  const route = previewRoute(defineArea({name:"dominion", description:"test"}), p, bases);
  const get = async (after=5n,height=5n) =>
    (await route.handle({identifier:hex(id),after},{height})).hint;
  await hooks["on-parse"](p,b);
  expect(await get()).toBeNull();
  await hooks["on-best-block"](p,b);
  await hooks["on-parse"](p,b);
  expect(await get()).toMatchObject({provisional:true,height:6n,transactionHash:hex(tx.hash)});
  expect(await get(6n)).toBeNull();
  expect(await get(5n,6n)).toBeNull();
  await hooks["on-rollback"](p,[b]);
  expect(await get()).toBeNull();
  await hooks["on-best-block"](p,b);
  await hooks["on-parse"](p,{...b,settings:{bases:hex(bytes(3))}});
  expect(await get()).toBeNull();
});

test("receipt lookup is pinned, reused and discarded on rollback during RPC", async () => {
  const address = "0x" + "11".repeat(32), receipt = "0x" + "22".repeat(32);
  const b = { key:"0x" + "33".repeat(32), height:12, expires:performance.now()+30000 };
  const blocks = [b];
  let calls = 0;
  const route = openingRoute(defineArea({name:"dominion",description:"test"}), address, () => blocks,
    async key => {
      calls++;
      expect(key).toBe(b.key);
      return kind => ({
        receipt:{binding:address}, account:{home:"3",revision:"3",opened:"1",payout:address},
        deposit:{commander:address,asset:"1",amount:"1"},
      })[kind];
    });
  const get = (height=11n) => route.handle({receipt},{height});
  expect((await get()).hint).toMatchObject({blockHash:b.key,deposit:{asset:"1",amount:"1"}});
  expect((await get(12n)).hint).toBeNull();
  const pending = get();
  blocks.pop();
  expect((await pending).hint).toBeNull();
  expect(calls).toBe(1);
});
