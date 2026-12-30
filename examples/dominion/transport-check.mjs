// Use the same REST listener and subscription protocol as the world operator.
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { MOD_CONFIRMATIONS } from "umbradb";
import { ApiRoutes, ModuleApi } from "../../dist/runner/module-api.js";
import { listenModuleApi } from "../../dist/runner/api-socket.js";
import { TopicBus } from "../../dist/runner/topic-bus.js";
import { MOD_DOMINION } from "./mod-dominion.ts";

test("a preview expires at finality and both subscriptions carry the committed block", {timeout:10000}, async t => {
  const address = Buffer.alloc(32, 4), identifier = Buffer.alloc(33, 5);
  const hex = bytes => "0x" + bytes.toString("hex");
  const settings = {bases:hex(address)};
  const p = {revisions:[{settings}]};
  const routes = new ApiRoutes();
  const registration = routes.open(MOD_DOMINION.id);
  const hooks = MOD_DOMINION.points;
  await hooks["on-start-api"](p, registration.registry);
  registration.close();
  routes.check();
  const modules = [MOD_DOMINION, MOD_CONFIRMATIONS];
  const topics = new TopicBus(modules, 0n);
  const db = {read: body => body({height:0n,query:async () => [{hash:Buffer.alloc(32)}]})};
  const api = new ModuleApi(routes, {db, timeoutMs:1000, topics, onError:console.error});
  const listener = await listenModuleApi(api, "127.0.0.1:0");
  const origin = "127.0.0.1:" + listener.port;
  const socket = new WebSocket("ws://" + origin);
  t.after(async () => {
    socket.close();
    await listener.close();
  });
  await once(socket, "open");
  const next = async () => JSON.parse((await once(socket, "message"))[0].data);
  const subscribed = next();
  socket.send(JSON.stringify({type:"subscribe",topics:{
    "dominion.world":{}, "chain.confirmations":{identifier:[hex(identifier)]},
  }}));
  assert.equal((await subscribed).type, "subscribed");
  const tx = {kind:"regular",index:0,hash:Buffer.alloc(32, 2),identifiers:[identifier],
    outcome:"success",segments:[{calls:[{address}]}]};
  const block = {height:1n, hash:Buffer.alloc(32, 1), parentHash:Buffer.alloc(32), settings,
    items:new Map([["block-parsed",{transactions:[tx]}],["contract-states",[{address,stateKey:tx.hash}]]])};
  const preview = async () => {
    const response = await fetch("http://" + origin + "/dominion/preview?after=0&identifier=" + hex(identifier));
    assert.equal(response.status,200);
    return (await response.json()).hint;
  };
  await hooks["on-best-block"](p,block);
  await hooks["on-parse"](p,block);
  assert.equal((await preview()).transactionHash,hex(tx.hash));
  await hooks["on-finalized"](p,block);
  assert.equal(await preview(),null);
  const frame = next();
  for (const mod of modules) {
    await topics.collect(mod,1n,sink => mod.points["on-db-write"](p,block,{},sink),() => {});
  }
  topics.committed(block);
  const {height,messages} = await frame;
  assert.equal(height,"1");
  const values = Object.fromEntries(messages.map(m => [m.topic,m.value]));
  assert.equal(values["dominion.world"].address,settings.bases);
  assert.equal(values["chain.confirmations"].identifier,hex(identifier));
});
