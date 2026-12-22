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
