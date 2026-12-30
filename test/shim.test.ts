import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { IDBFactory } from "fake-indexeddb";
import type { PortLike } from "../src/features/translation/background.ts";
import { idbBackend, installChromeShim, memoryBackend } from "../src/app/shim.ts";

/*
 * chrome.* 垫片。这里不碰 IndexedDB（Node 里没有），用内存后端验证接线：
 * 消息到不到后台、port 两头通不通、storage.onChanged 响不响、flush 等不等。
 */

type Chrome = ReturnType<typeof makeChrome>;
function makeChrome(over: Partial<Parameters<typeof installChromeShim>[0]> = {}) {
  const seen: unknown[] = [];
  const ports: PortLike[] = [];
  const nav: string[] = [];
  const shim = installChromeShim({
    storage: memoryBackend(),
    handle: async (msg, sender) => {
      seen.push(msg);
      if ((msg as { type: string }).type === "boom") throw new Error("坏了");
      return { ok: true, tab: sender.tab?.id };
    },
    connect: (_name, port) => void ports.push(port),
    version: "9.9.9",
    navigate: (url) => void nav.push(url),
    ...over,
  });
  const c = (globalThis as { chrome: typeof chrome }).chrome;
  return { c, shim, seen, ports, nav };
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

test("sendMessage 直接送到后台，带着一个 tab id", async () => {
  const { c, seen } = makeChrome();
  const res = await c.runtime.sendMessage({ type: "settings:get" });
  assert.deepEqual(res, { ok: true, tab: 1 });
  assert.deepEqual(seen, [{ type: "settings:get" }]);
});

test("后台抛错时折成 { ok: false }，和 service worker 的行为一致", async () => {
  const { c } = makeChrome();
  const res = (await c.runtime.sendMessage({ type: "boom" })) as { ok: boolean; error: string };
  assert.equal(res.ok, false);
  assert.match(res.error, /坏了/);
});

test("storage.local 读写与 onChanged", async () => {
  const { c } = makeChrome();
  const changes: unknown[] = [];
  c.storage.onChanged.addListener((ch, area) => void changes.push([area, Object.keys(ch)]));
  await c.storage.local.set({ settings: { a: 1 } });
  const got = await c.storage.local.get("settings");
  assert.deepEqual(got, { settings: { a: 1 } });
  // 深拷贝：改读出来的对象不会污染存储
  (got["settings"] as { a: number }).a = 2;
  assert.deepEqual(await c.storage.local.get("settings"), { settings: { a: 1 } });
  await c.storage.local.remove("settings");
  assert.deepEqual(await c.storage.local.get(null), {});
  assert.deepEqual(changes, [
    ["local", ["settings"]],
    ["local", ["settings"]],
  ]);
});

test("storage.session 与 local 是两套", async () => {
  const { c } = makeChrome();
  await c.storage.session.set({ open: 1 });
  assert.deepEqual(await c.storage.local.get("open"), {});
  assert.deepEqual(await c.storage.session.get("open"), { open: 1 });
});

test("connect：客户端发 start，服务端收到；服务端推 partial/done，客户端收到", async () => {
  const { c, ports } = makeChrome();
  const port = c.runtime.connect({ name: "translate" });
  assert.equal(ports.length, 1);
  const server = ports[0]!;
  const gotAtServer: unknown[] = [];
  const gotAtClient: unknown[] = [];
  server.onMessage.addListener((m) => void gotAtServer.push(m));
  port.onMessage.addListener((m) => void gotAtClient.push(m));

  port.postMessage({ type: "start" });
  await tick();
  assert.deepEqual(gotAtServer, [{ type: "start" }]);

  server.postMessage({ type: "partial", partial: { translation: "x" } } as never);
  server.postMessage({ type: "done", res: { ok: false, error: "e", needsConfig: false } });
  await tick();
  assert.equal(gotAtClient.length, 2);
});

test("一头断开，另一头的 onDisconnect 触发，自己那头不触发", async () => {
  const { c, ports } = makeChrome();
  const port = c.runtime.connect({ name: "translate" });
  const server = ports[0]!;
  let clientSaw = 0;
  let serverSaw = 0;
  port.onDisconnect.addListener(() => void clientSaw++);
  server.onDisconnect.addListener(() => void serverSaw++);

  server.disconnect();
  await tick();
  assert.equal(clientSaw, 1);
  assert.equal(serverSaw, 0);
  assert.throws(() => port.postMessage({ type: "start" }), /disconnected/);
  // 再断一次没有反应
  port.disconnect();
  await tick();
  assert.equal(clientSaw, 1);
  assert.equal(serverSaw, 0);
});

test("getURL 把扩展的 dashboard.html 指到 App 的首页；getManifest 给版本号", () => {
  const { c } = makeChrome();
  assert.match(c.runtime.getURL("dashboard.html"), /\/index\.html$/);
  assert.match(c.runtime.getURL("fonts/"), /\/fonts\/$/);
  assert.equal(c.runtime.getManifest().version, "9.9.9");
});

test("tabs.create 与 openOptionsPage 都是换页", async () => {
  const { c, nav } = makeChrome();
  await c.tabs.create({ url: "index.html#review" });
  await c.runtime.openOptionsPage();
  assert.deepEqual(nav, ["index.html#review", "options.html"]);
});

test("flush 等在途的写入落盘", async () => {
  let release: () => void = () => undefined;
  const slow = memoryBackend();
  const realSet = slow.set.bind(slow);
  slow.set = async (items) => {
    await new Promise<void>((r) => (release = r));
    await realSet(items);
  };
  const { c, shim } = makeChrome({ storage: slow });
  const write = c.storage.local.set({ k: 1 });
  let flushed = false;
  const flushing = shim.flush().then(() => (flushed = true));
  await tick();
  assert.equal(flushed, false, "写入还没落盘，flush 不该完成");
  release();
  await write;
  await flushing;
  assert.equal(flushed, true);
  assert.deepEqual(await slow.get("k"), { k: 1 });
});

test("sendMessage 引发的写入也算在途，flush 等它", async () => {
  const backend = memoryBackend();
  const { c, shim } = makeChrome({
    storage: backend,
    handle: async () => {
      await new Promise((r) => setTimeout(r, 5));
      await backend.set({ written: true });
      return { ok: true };
    },
  });
  void c.runtime.sendMessage({ type: "session:end" });
  await shim.flush();
  assert.deepEqual(await backend.get("written"), { written: true });
});

async function withFakeIndexedDb(
  fn: (name: string, factory: IDBFactory, connections: IDBDatabase[]) => Promise<void>,
): Promise<void> {
  const prev = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  const factory = new IDBFactory();
  const connections: IDBDatabase[] = [];
  const rawOpen = factory.open.bind(factory);
  factory.open = (...args: Parameters<IDBFactory["open"]>) => {
    const req = rawOpen(...args);
    req.addEventListener("success", () => {
      connections.push(req.result);
    });
    return req;
  };
  Object.defineProperty(globalThis, "indexedDB", { value: factory, writable: true, configurable: true });
  const name = `lectern-shim-test-${randomUUID()}`;
  try {
    await fn(name, factory, connections);
  } finally {
    for (const db of connections) {
      try {
        db.close();
      } catch {
        /* 已关闭 */
      }
    }
    if (prev) Object.defineProperty(globalThis, "indexedDB", prev);
    else delete (globalThis as { indexedDB?: IDBFactory }).indexedDB;
  }
}

test("idbBackend 基本读写、批量查询与空操作短路", async () => {
  await withFakeIndexedDb(async (name, _factory, connections) => {
    const store = idbBackend(name);
    assert.deepEqual(await store.get([]), {});
    await store.set({});
    await store.remove([]);
    assert.equal(connections.length, 0, "空参数不触发无意义的磁盘事务");

    await store.set({ a: 1, b: { nested: "ok" }, c: true });
    assert.equal(connections.length, 1);
    assert.deepEqual(await store.get("a"), { a: 1 });
    assert.deepEqual(await store.get(["b", "missing"]), { b: { nested: "ok" } });
    assert.deepEqual(await store.get(null), { a: 1, b: { nested: "ok" }, c: true });

    await store.remove(["a", "c"]);
    assert.deepEqual(await store.get(null), { b: { nested: "ok" } });
  });
});

test("idbBackend 首次打开失败（异步 onerror 或同步抛错）会清掉缓存，后续读写可自愈", async () => {
  await withFakeIndexedDb(async (name, factory) => {
    const realOpen = factory.open.bind(factory);
    let phase: "sync-throw" | "async-error" | "ok" = "sync-throw";
    factory.open = (...args: Parameters<IDBFactory["open"]>) => {
      if (phase === "sync-throw") throw new Error("IDB temporarily disabled");
      if (phase === "async-error") {
        const fakeReq = {
          error: new DOMException("Disk busy", "UnknownError"),
          onsuccess: null as ((ev: Event) => unknown) | null,
          onerror: null as ((ev: Event) => unknown) | null,
          onupgradeneeded: null as ((ev: IDBVersionChangeEvent) => unknown) | null,
        };
        queueMicrotask(() => fakeReq.onerror?.(new Event("error")));
        return fakeReq as unknown as IDBOpenDBRequest;
      }
      return realOpen(...args);
    };

    const store = idbBackend(name);
    await assert.rejects(store.get("k"), /IDB temporarily disabled/);

    phase = "async-error";
    await assert.rejects(store.set({ k: "v" }), /Disk busy/);

    phase = "ok";
    await store.set({ k: "recovered" });
    assert.deepEqual(await store.get("k"), { k: "recovered" });
  });
});

test("idbBackend 在连接被系统回收（onclose）或升级删除（onversionchange）后自动重连", async () => {
  await withFakeIndexedDb(async (name, factory, connections) => {
    const store = idbBackend(name);
    await store.set({ progress: 42 });
    assert.equal(connections.length, 1);

    // 单独验证 onclose 本身清掉 opening（不调 first.close()，确保不靠 InvalidStateError 兜底重连）
    const first = connections[0]!;
    first.onclose?.(new Event("close"));
    assert.deepEqual(await store.get("progress"), { progress: 42 });
    assert.equal(connections.length, 2, "仅凭 onclose 就必须清掉缓存的 opening Promise 并重新打开连接");
    first.close();

    // 模拟 deleteDatabase 触发 onversionchange：旧连接主动 close，不阻塞删除，随后仍可重新建库写入
    await new Promise<void>((resolve, reject) => {
      const del = factory.deleteDatabase(name);
      del.onsuccess = () => resolve();
      del.onerror = () => reject(del.error);
      del.onblocked = () => reject(new Error("onversionchange 未及时关闭连接，导致 deleteDatabase 被阻塞"));
    });

    await store.set({ fresh: "after-versionchange" });
    assert.deepEqual(await store.get(null), { fresh: "after-versionchange" });
    assert.equal(connections.length, 3);
  });
});

test("idbBackend 在 onclose 尚未到达但 transaction 已抛 InvalidStateError 时自动重开并重试一次", async () => {
  await withFakeIndexedDb(async (name, _factory, connections) => {
    const store = idbBackend(name);
    await store.set({ saved: "before-silent-close" });
    assert.equal(connections.length, 1);

    // fake-indexeddb 的 db.close() 不会触发 db.onclose，正好复现 WebView 连接静默失效、transaction 抛 InvalidStateError 的竞态
    connections[0]!.close();

    assert.deepEqual(await store.get("saved"), { saved: "before-silent-close" });
    assert.equal(connections.length, 2, "捕获 InvalidStateError 后应自动重开一次并完成读取");

    await store.set({ saved: "updated-after-retry" });
    assert.deepEqual(await store.get("saved"), { saved: "updated-after-retry" });
  });
});

test("idbBackend 对持续的 InvalidStateError 只重试一次，对 DataCloneError 正常中止并保持后续可用", async () => {
  await withFakeIndexedDb(async (name, factory) => {
    const store = idbBackend(name);
    await store.set({ ok: 1 });
    await assert.rejects(
      store.set({ bad: () => undefined }),
      (err: unknown) => err instanceof Error && err.name === "DataCloneError",
    );
    assert.deepEqual(await store.get("ok"), { ok: 1 });

    // 若重开后 transaction 仍然抛 InvalidStateError，只重试一次即拒绝，绝不死循环
    let opens = 0;
    factory.open = () => {
      opens++;
      const fakeDb = {
        onclose: null,
        onversionchange: null,
        close() {},
        transaction() {
          throw new DOMException("Connection is closing", "InvalidStateError");
        },
      };
      const req = {
        result: fakeDb,
        onsuccess: null as ((ev: Event) => unknown) | null,
        onerror: null as ((ev: Event) => unknown) | null,
        onupgradeneeded: null as ((ev: IDBVersionChangeEvent) => unknown) | null,
      };
      queueMicrotask(() => req.onsuccess?.(new Event("success")));
      return req as unknown as IDBOpenDBRequest;
    };

    const broken = idbBackend(`${name}-broken`);
    await assert.rejects(broken.get("ok"), (err: unknown) => (err as { name?: string })?.name === "InvalidStateError");
    assert.equal(opens, 2, "首次打开 + InvalidStateError 重试一次 = 共 2 次打开");
  });
});

test("只读查询（articles:list、review:stats、ui:track 等）不阻塞 flush，用户进首页无需等读取完成即可换页操作", async () => {
  let releaseRead: () => void = () => undefined;
  let releaseWrite: () => void = () => undefined;
  const backend = memoryBackend();
  const { c, shim } = makeChrome({
    storage: backend,
    handle: async (msg) => {
      const type = (msg as { type: string }).type;
      if (type === "articles:list" || type === "review:stats" || type === "ui:track") {
        await new Promise<void>((r) => (releaseRead = r));
        return { articles: [] };
      }
      if (type === "session:end") {
        await new Promise<void>((r) => (releaseWrite = r));
        await backend.set({ saved: true });
        return { ok: true };
      }
      return { ok: true };
    },
  });

  const pendingRead = c.runtime.sendMessage({ type: "articles:list" });
  let flushedDuringRead = false;
  await shim.flush().then(() => { flushedDuringRead = true; });
  assert.equal(flushedDuringRead, true, "慢速只读查询在途时 flush 立刻放行，不阻塞导航");
  releaseRead();
  await pendingRead;

  const pendingWrite = c.runtime.sendMessage({ type: "session:end" });
  let flushedDuringWrite = false;
  const waitWrite = shim.flush().then(() => { flushedDuringWrite = true; });
  await tick();
  assert.equal(flushedDuringWrite, false, "真实写入消息（session:end）仍由 flush 严格等待落盘");
  releaseWrite();
  await pendingWrite;
  await waitWrite;
  assert.equal(flushedDuringWrite, true);
  assert.deepEqual(await backend.get("saved"), { saved: true });
});
