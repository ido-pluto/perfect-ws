# PerfectWS

<div align="center">

[![Build](https://github.com/ido-pluto/perfect-ws/actions/workflows/build.yml/badge.svg)](https://github.com/ido-pluto/perfect-ws/actions/workflows/build.yml)
[![Coverage](https://ido-pluto.github.io/perfect-ws/badge.svg)](https://ido-pluto.github.io/perfect-ws/)
[![License](https://badgen.net/badge/color/MIT/green?label=license)](https://www.npmjs.com/package/perfect-ws)
[![Types](https://badgen.net/badge/color/TypeScript/blue?label=types)](https://www.npmjs.com/package/perfect-ws)
[![npm downloads](https://img.shields.io/npm/dt/perfect-ws.svg)](https://www.npmjs.com/package/perfect-ws)
[![Version](https://badgen.net/npm/v/perfect-ws)](https://www.npmjs.com/package/perfect-ws)

</div>

> Express.js like for RPC WebSockets

Includes password authentication, automatic reconnection, request timeouts, and streaming responses.

## Install

The Node side requires Node.js 22 or newer. Browser clients use the browser entry in modern browsers with native WebSocket support.

```bash
npm install perfect-ws
```

## Quick start

Create a server and register the methods clients may call:

```typescript
// server.ts
import { ServerHost } from 'perfect-ws';

const debugging = process.env.NODE_ENV !== 'production';

const host = new ServerHost({
  port: 8080,
  password: 'shared-secret',
  debugging,
});

host.router.on('greet', ({ name }: { name: string }) => {
  return { message: `Hello, ${name}!` };
});

host.start();
```

Connect a client and call the method:

```typescript
// client.ts
import { RemoteClient } from 'perfect-ws';

const debugging = process.env.NODE_ENV !== 'production';

const remote = new RemoteClient({
  url: 'ws://localhost:8080',
  password: 'shared-secret',
  debugging,
});

remote.start();

const result = await remote.router.request('greet', { name: 'Ada' });
console.log(result.message); // Hello, Ada!
```

#### Debugging without false reconnects

`debugging: true` prevents false connection loss during breakpoints. It also logs the handshake and RPC flow, including request IDs, route names, and errors.


## Browser client

A browser can be the client as well. See [Browser clients](docs/browser.md) for details.

```typescript
// browser.ts
import { RemoteClient } from 'perfect-ws/browser';
```

### Reverse connection
You can also use the `client` as the *host* and the `server` as the *client*. See [Authentication](docs/authentication.md) for details.

```typescript
// nodejs service
import { ClientHost } from 'perfect-ws';

const clientHost = new ClientHost({
  port: 8080,
  password: 'secret',
});

clientHost.start();

const helloName = await clientHost.router.request('hello', { name: 'Ada' });
console.log(helloName); // Hello, Ada!
```

```typescript

// browser client
import { RemoteServer } from 'perfect-ws/browser';

const remoteServer = new RemoteServer();
remoteServer.router.on('hello', (data) => 'Hello, ' + data.name);

const unregisterConnection = await remoteServer.attachClient('wss://example.com/', 'secret');

setTimeout(() => {
  unregisterConnection();
}, 60_000);
```

### Request timeouts

A request times out after 15 minutes without a response or progress event (`requestIdleTimeout`). Every progress event restarts that clock, so a long job that keeps reporting progress is not cut off. There is no limit on the total time by default (`requestTimeout` is `Infinity`). Set either limit for one request with `idleTimeout` and `timeout`, or use `0` or `Infinity` to turn one off:

```typescript
const result = await remote.router.request('report.create', input, {
  timeout: 30 * 60_000, // 30 minutes in total
  idleTimeout: 60_000, // or 1 minute without progress
});

await remote.router.request('worker.watch', null, { 
  timeout: Infinity
  callback: (update, error, done) => {
    if (!error && !done) console.log(`Progress: ${update.progress}%`);
  }
});
```

### Async work and errors

Handlers may be asynchronous. Use `reject` when the caller should receive an error with an application-specific code:

```typescript
// server
host.router.on('user.get', async ({ id }, { reject }) => {
  const user = await database.users.find(id);

  if (!user) {
    reject('User not found', 'userNotFound');
    return;
  }

  return user;
});
```

```typescript
// client
import { PerfectWSError } from 'perfect-ws';

try {
  const user = await remote.router.request('user.get', { id: '42' });
} catch (error) {
  if (error instanceof PerfectWSError && error.code === 'userNotFound') {
    console.log('That user does not exist.');
  }
}
```

### Progress updates

Send non-final updates with `send(data, false)`, then return the final result normally:

```typescript
// server
host.router.on('report.create', async (_data, { send }) => {
  await send({ progress: 25 }, false);
  await createReport();
  await send({ progress: 100 }, false);
  return { url: '/reports/latest.pdf' };
});
```

```typescript
// client
const report = await remote.router.request('report.create', null, {
  callback: (update, error, done) => {
    if (!error && !done) console.log(`${update.progress}%`);
  },
});

console.log(report.url);
```

## PerfectWSAdvanced
An advance serialization protocol for more RPC features:
- Callbacks,
- Map, Set, URL, Binary data, errors, and native types,
- Symbols
- AbortSignal
- Circular objects
- Getters and setters


#### Passing or returning a function

With `PerfectWSAdvanced` selected on both peers, functions are serialized as RPC callbacks:

```typescript
// server
host.router.on('job.run', async ({ onProgress }) => {
  await onProgress(50);
  await finishJob();
  await onProgress(100);
  return { done: true };
});
```

```typescript
// client
await remote.router.request('job.run', {
  onProgress: (percent: number) => console.log(`${percent}%`),
});
```

A handler may return a function in the same way:

```typescript
host.router.on('formatter', () => (name: string) => `Hello, ${name}!`);

const format = await remote.router.request('formatter');
console.log(await format('Ada')); // Hello, Ada!
```

PerfectWS keeps the callback usable while your code can still reach it and releases both sides after it is garbage-collected.

See [Common use cases](docs/common-use-cases.md) for cancellation, binary data, middleware, and route groups.

### Routing and middleware

For route groups, `use()` adds middleware and `mount()` attaches a child router:

```typescript
import { PerfectWS } from 'perfect-ws';

const accounts = PerfectWS.Router();
accounts.use(async (data,{ ws }) => {
  if (!ws.user) throw new Error('Not authenticated');
});

accounts.on('/get', data => data.user);


host.router.mount('/accounts', accounts);
```

## Live remote objects with PureRPC

Use `PureRPC` when an object should remain on its owner but the peer needs to read its current properties or call its methods. Enable `fullTrustedRPC` on both sides, and only use it between peers you trust.

```typescript
// server
import { PerfectWSAdvanced, PureRPC, ServerHost } from 'perfect-ws';

class Counter {
  count = 0;
  increment() { return ++this.count; }
}

const globalCounter = new Counter();

const host = new ServerHost({
  port: 8080,
  password: 'shared-secret',
  perfectWSConstructor: PerfectWSAdvanced,
  fullTrustedRPC: true,
});

host.router.on('counter', () => new PureRPC(globalCounter));
host.start();
```

```typescript
// client
import { PerfectWSAdvanced, RemoteClient } from 'perfect-ws';

const remote = new RemoteClient({
  url: 'ws://localhost:8080',
  password: 'shared-secret',
  perfectWSConstructor: PerfectWSAdvanced,
  fullTrustedRPC: true,
});

remote.start();

const counter: any = await remote.router.request('counter');

console.log(await counter.count);       // 0
console.log(await counter.increment()); // 1

counter.count = 10;
console.log(await counter.count);       // 10
```

Automatically releases both sides after garbage collection (survives a normal reconnect).

Use a `using` declaration when you want deterministic cleanup at the end of a scope:

```typescript
{
  using counter: any = await remote.router.request('counter');
  console.log(await counter.increment());
} // released here
```

A property read such as `await remote.items` returns a value snapshot. To mutate an owner-side `Map` or `Set`, invoke its method through the handle:

for example `await remote.items.add(value)`. See the [PureRPC guide](docs/pure-rpc.md) for the trust model, container behavior, and lifetime details.

## Where to go next

- [Common use cases](docs/common-use-cases.md) - short recipes for everyday tasks
- [Authentication](docs/authentication.md) - credentials, rate limiting, reconnect options, and reverse connections
- [Browser clients](docs/browser.md) - connect a native browser WebSocket to a Node server
- [Middleware and routing](docs/middleware-and-routing.md) - validation, shared middleware, and route groups
- [Reconnection and streaming](docs/reconnection-and-streaming.md) - continuity during connection loss
- [Serialization and transforms](docs/serialization-and-transforms.md) - callbacks, binary data, native types, and custom classes
- [PureRPC](docs/pure-rpc.md) - live remote objects and automatic cleanup
- [Production and resilience](docs/production-resilience.md) - timeouts, limits, pings, and ACK tuning
- [API reference](docs/api-reference.md) - core types, signatures, and configuration

## Upgrading to v3

Messages are now MessagePack instead of BSON, so the v2 and v3 wire protocols are incompatible: upgrade both sides of a connection together. Several limits changed as well:

- `maxMessageSize` is 30MB for every router and applies in both directions. Before login it is 64KB.
- `PerfectWS` sends binary data as `Uint8Array`, a `Map` as an object, a `Set` as an array, and `-0` as `0`. [`PerfectWSAdvanced`](docs/serialization-and-transforms.md) keeps `Map`, `Set`, `Error` and `RegExp` as they are.
- A `ClientHost` serves one server at a time and rejects a server with another id until the first leaves. Set [`maxServers`](docs/authentication.md#clienthost-with-multiple-servers) to serve several.
- `requestTimeout` (total time) now defaults to `Infinity`, and the new `requestIdleTimeout` (default 15 minutes) limits the time without progress. Long jobs that report progress no longer need `timeout: Infinity`.
- Optional [compression](docs/serialization-and-transforms.md#compression) is available through `config.compressionThreshold`.

## Upgrading to v2

The familiar client, server, router, and request pattern remains, while v2 expands the public types and RPC APIs. The v1 and v2 wire protocols are incompatible, so upgrade both sides of a connection together.

Child routers are also a breaking API change: create them without a prefix,
use `use()` only for middleware, and attach them with
`parent.mount(prefix, child)`.
