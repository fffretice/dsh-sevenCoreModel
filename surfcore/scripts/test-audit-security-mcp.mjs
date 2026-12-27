// Exercise MCP callbacks with a fake transport: no network, config or stdio server.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { test } from 'node:test';
import { z } from 'zod';
import { searchFailureStage } from '../src/web-search.js';
import { EMOTION_LABELS } from '../src/sticker-semantics.js';

function loadWebTools({ safeFetch, webSearch }) {
  const tools = new Map();
  const source = fs.readFileSync(new URL('../src/mcp-web-search-safe.js', import.meta.url), 'utf8')
    .replace(/^import .*;\r?\n/gm, '')
    .replace('await server.connect(new StdioServerTransport());', 'server.connect(new StdioServerTransport());');
  class McpServer {
    tool(name, description, schema, callback) { tools.set(name, { schema, callback }); }
    connect() {}
  }
  vm.runInNewContext(source, {
    safeFetch,
    webSearch,
    searchFailureStage,
    McpServer,
    StdioServerTransport: class {},
    z,
    URL,
    path,
    process,
  });
  return async (name, arguments_) => {
    const tool = tools.get(name);
    return tool.callback(z.object(tool.schema).parse(arguments_));
  };
}

test('MCP search sanitizes the query and delegates to the shared web-search module', async () => {
  const calls = [];
  const callTool = loadWebTools({
    safeFetch: async () => { assert.fail('web_search 不应绕开 webSearch() 直接抓 Bing'); },
    webSearch: async (query, options) => {
      calls.push({ query, options });
      return { query, provider: 'deepseek', results: [{ title: 'Fixture title', url: 'https://example.com/', snippet: 'Fixture summary' }] };
    }
  });
  const result = await callTool('web_search', { query: '  fixture [CQ:at,qq=1]\n phrase  ' });
  const parsed = JSON.parse(result.content[0].text);
  assert.equal(parsed.query, 'fixture phrase');
  assert.equal(parsed.provider, 'deepseek');
  assert.equal(parsed.results[0].title, 'Fixture title');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].query, 'fixture phrase', '查询词必须先清洗再交给搜索模块');
  assert.ok(calls[0].options?.root, '必须把项目根目录传给搜索模块（用于读 config.json）');
});

test('MCP fetch uses shared transport and exposes rejection as a tool error', async () => {
  const callTool = loadWebTools({
    safeFetch: async () => { throw new Error('fixture: internal redirect rejected'); },
    webSearch: async () => { throw new Error('fixture: internal redirect rejected'); },
  });
  for (const [name, args] of [['web_fetch', { url: 'http://example.com' }], ['web_search', { query: 'fixture' }], ['web_image_search', { query: 'fixture' }]]) {
    const result = await callTool(name, args);
    assert.equal(result.isError, true);
    if (name === 'web_fetch') assert.match(result.content[0].text, /internal redirect rejected/);
    else {
      assert.match(result.content[0].text, /搜索失败：本次未取得可用结果/);
      assert.doesNotMatch(result.content[0].text, /internal redirect rejected/);
    }
  }
});

test('empty searches are rejected without calling the transport', async () => {
  const callTool = loadWebTools({
    safeFetch: async () => { assert.fail('Unexpected transport call'); },
    webSearch: async () => { assert.fail('Unexpected search call'); },
  });
  const result = await callTool('web_search', { query: '[CQ:at,qq=1]\n ' });
  assert.equal(result.isError, true);
});

/**
 * 用假 transport 加载 mcp-snowluma-safe.js，拿到它的工具回调。
 * 只需要把 fetch（桥接 API / OneBot HTTP）、http（长轮询）、McpServer、zod、两个本地纯模块塞进上下文。
 */
function loadSnowlumaTools(fetchImpl, fixtureConfig = null, httpImpl = null, overrides = {}) {
  const tools = new Map();
  // vm 里没有 ESM 的 import.meta，把模块顶部的 __dirname 推导整段替换成固定值。
  const source = fs.readFileSync(new URL('../src/mcp-snowluma-safe.js', import.meta.url), 'utf8')
    .replace(/^import .*;\r?\n/gm, '')
    .replace("const __dirname = path.dirname(fileURLToPath(import.meta.url));", "const __dirname = '/fixture/src';")
    .replace('await server.connect(new StdioServerTransport());', 'server.connect(new StdioServerTransport());');
  class McpServer {
    constructor() { this.tool = (name, description, schema, callback) => tools.set(name, { schema, callback }); }
    connect() {}
  }
  const fixtureFs = fixtureConfig === null ? fs : {
    ...fs,
    readFileSync(file, ...args) {
      if (path.basename(String(file)) === 'config.json' && String(file).includes('fixture')) {
        return JSON.stringify(fixtureConfig);
      }
      return fs.readFileSync(file, ...args);
    },
  };
  vm.runInNewContext(source, {
    McpServer,
    StdioServerTransport: class {},
    z,
    URL,
    URLSearchParams,
    fetch: fetchImpl,
    AbortSignal,
    http: httpImpl ?? { request: () => { throw new Error('test did not inject http'); } },
    process,
    setTimeout: overrides.setTimeout ?? setTimeout,
    clearTimeout: overrides.clearTimeout ?? clearTimeout,
    console,
    Buffer,
    path,
    fs: fixtureFs,
    SENSITIVE_RE: { test: () => false },
    serializeModelData: (value) => JSON.stringify(value),
    // mcp-snowluma-safe.js 的表情工具用 z.enum(EMOTION_LABELS) 做中文枚举；
    // 这个 vm 会把 import 行整段删掉，所以枚举要显式塞进上下文（与 SENSITIVE_RE 同一套路）。
    EMOTION_LABELS,
  });
  return async (name, arguments_ = {}) => {
    const tool = tools.get(name);
    assert.ok(tool, `tool ${name} should be registered`);
    return tool.callback(z.object(tool.schema).parse(arguments_));
  };
}

// 回归（issue #24）：`qq_wait_for_messages` 以前走全局 fetch（undici 自带 300s headersTimeout），
// 而沉睡前观察的预算就是 300s —— 第 301 秒必然 `fetch failed`，桥接侧却还在跑满预算占着
// activeWaits，AI 只能重试烧 token。现在必须走 node:http 长轮询（没有默认响应超时）。
test('qq_wait_for_messages uses the node:http long-poll channel, not fetch', async () => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  let requested = null;
  const fakeHttp = {
    request(options, callback) {
      requested = options;
      const req = new EventEmitter();
      req.destroy = () => {};
      req.end = (body) => {
        requested.body = body;
        queueMicrotask(() => {
          const res = new PassThrough();
          res.statusCode = 200;
          res.complete = false;
          callback(res);
          res.end(JSON.stringify({ ok: true, newMessages: [], readThroughSeq: 7 }));
        });
      };
      return req;
    }
  };
  const callTool = loadSnowlumaTools(
    async () => { assert.fail('wait 不得再走 fetch（会被 undici 的 300s headersTimeout 掐断）'); },
    null,
    fakeHttp
  );
  const result = await callTool('qq_wait_for_messages', { key: 'group:1', token: 'fixture-token', timeoutMs: 300000, quietMs: 10000 });
  assert.notEqual(result.isError, true, result.content?.[0]?.text);
  assert.ok(requested, '必须真的发起 http.request');
  assert.equal(requested.path, '/api/socialV2/wait');
  assert.equal(requested.method, 'POST');
  assert.equal(requested.hostname, '127.0.0.1');
  assert.ok(Number(requested.port) > 0, '必须打到控制台端口');
  assert.match(String(requested.body), /"timeoutMs":300000/);
  assert.equal(JSON.parse(result.content[0].text).readThroughSeq, 7, '长轮询响应必须原样返回给模型');
});

// 回归（2026-12-14）：`qq_wait_for_messages` 的**客户端**长轮询预算必须覆盖桥接允许的最长等待。
// 桥接侧（bridge.js 的 wait 分支）在 messages 模式等到新消息后还会继续等静默窗口，循环上限是
//   timeoutMs + maxQuietMs(硬上限 120s) + 5000ms
// 旧公式只加 max(quietMs, 10000) + 20000：12-11 15:05 的 timeoutMs=120000 / quietMs=15000 等待
// 被客户端在 155s 提前掐断（线上记录 `等待失败：等待超时（155s）`），桥接其实可跑到 245s。
// 新公式 = timeoutMs + 125s + 20s，封顶 725s（DSH 对 mcp-snowluma 的 toolCallTimeoutMs）。
test('qq_wait_for_messages client budget covers bridge upper bound and caps at 725s', async () => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');

  /** 用假 timer + 假 http 跑一次 wait，返回客户端计时器预算和实际发给桥接的 body。 */
  async function waitBudget(args) {
    const delays = [];
    const bodies = [];
    const fakeHttp = {
      request(_options, callback) {
        const req = new EventEmitter();
        req.destroy = () => {};
        req.end = (body) => {
          bodies.push(String(body));
          queueMicrotask(() => {
            const res = new PassThrough();
            res.statusCode = 200;
            res.complete = false;
            callback(res);
            res.end(JSON.stringify({ ok: true, newMessages: [], readThroughSeq: 9 }));
          });
        };
        return req;
      }
    };
    const callTool = loadSnowlumaTools(
      async () => { assert.fail('wait 不得走 fetch'); },
      null,
      fakeHttp,
      {
        // 只记录预算，不真的排计时器；响应立即返回，Promise 正常 resolve。
        setTimeout: (_fn, ms) => { delays.push(ms); return { unref() {} }; },
        clearTimeout: () => {},
      }
    );
    const result = await callTool('qq_wait_for_messages', { key: 'group:1', token: 'fixture-token', ...args });
    assert.notEqual(result.isError, true, result.content?.[0]?.text);
    assert.equal(delays.length, 1, `长轮询应只设一个预算计时器（${JSON.stringify(delays)}）`);
    return { budget: delays[0], body: JSON.parse(bodies[0]) };
  }

  const cases = [
    // 线上被掐断的那组：旧公式给 155000，新公式必须给 120000+125000+20000 = 265000（> 桥接上限 245000）。
    [{ timeoutMs: 120000, quietMs: 15000 }, 265000],
    // 5 分钟沉睡前观察：桥接最长 300000+120000+5000=425000；新公式 445000。
    [{ timeoutMs: 300000, quietMs: 10000 }, 445000],
    // 模型请求上限 600s：桥接最长 725000；客户端封顶在 DSH 的 725s。
    [{ timeoutMs: 600000, quietMs: 10000 }, 725000],
    // 不传 timeoutMs：按默认 30000 算。
    [{}, 175000],
    // quietMs 不再参与客户端预算（桥接的 maxQuietMs 与它无关）。
    [{ timeoutMs: 120000, quietMs: 120000 }, 265000],
  ];
  for (const [args, expected] of cases) {
    const { budget, body } = await waitBudget(args);
    assert.equal(budget, expected, `args=${JSON.stringify(args)} 的客户端预算`);
    // 发给桥接的仍是模型请求的 timeoutMs（预算只用于客户端长轮询计时器）。
    if (args.timeoutMs !== undefined) assert.equal(body.timeoutMs, args.timeoutMs);
  }
  // 钉住推导：桥接 120s 等待的硬上限 245s < 客户端预算 265s；600s 上限时两边都落在 725s。
  assert.ok(265000 > 120000 + 120000 + 5000, '120s 等待的客户端预算必须覆盖桥接 245s 上限');
  assert.equal(725000, 600000 + 120000 + 5000, '600s 上限时与 DSH 725s 对齐');
});

// 回归：桥接个别分支会把 error 回成**对象**。直接 `new Error(obj)` 会变成
// "[object Object]"（r3 的已知未修项里就有一条线上记录：qq_wait_for_messages 报
// `error: "\"Error: [object Object]\""`）。必须序列化成可读文本。
test('object-shaped bridge errors are rendered readably, not as [object Object]', async () => {
  const callTool = loadSnowlumaTools(async () => Response.json(
    { ok: false, error: { code: 'send/rejected', message: '消息含敏感信息，已阻止发送' } },
    { status: 200 },
  ));
  const result = await callTool('qq_send_group_message', { groupId: '456', message: 'fixture' });
  assert.equal(result.isError, true);
  const text = String(result.content[0].text);
  assert.ok(!/\[object Object\]/.test(text), `错误文本不得是不可读的对象：${text}`);
  assert.match(text, /send\/rejected|阻止发送/, `应带出对象里的原因：${text}`);
});

// 回归：桥接用 200 + {ok:false} 表达业务失败（例如发送被安全审计拦截）。
// agentApi 若不检查 body.ok，就会把「被拦截」当成「发送成功」报给模型 ——
// 模型据此认为消息已发出，既不再重试也不告诉用户，是典型的静默错误。
test('a bridge 200 with ok:false is reported to the model as a failure', async () => {
  const callTool = loadSnowlumaTools(async () => Response.json(
    { ok: false, error: '消息含敏感信息，已阻止发送' },
    { status: 200 },
  ));
  const result = await callTool('qq_send_group_message', { groupId: '456', message: 'fixture' });
  assert.equal(result.isError, true, 'ok:false 必须作为工具错误返回');
  assert.match(result.content[0].text, /阻止发送/);
});

// 回归：旧只读工具没有会话令牌，只能用在封闭 agent（管理员私聊）里。
// 桥接的 /api/status 对「带 agent 令牌」的调用返回最小对象（不含 mode 字段），
// 于是「看到 reserved2 才拒绝」的黑名单写法会判定为假 ⇒ 在二代仿真模式下放行，
// 把白名单群名、群成员名单注入模型上下文。
test('legacy read tools fail closed unless the bridge reports closed-agent', async () => {
  for (const status of [
    { mode: 'reserved2' }, { mode: 'chat' }, { mode: 'reserved' },
    {},                       // 无 mode 字段（桥接对 agent 流量返回的最小状态）
  ]) {
    const callTool = loadSnowlumaTools(async () => Response.json(status));
    const result = await callTool('qq_list_groups', {});
    assert.equal(result.isError, true, `mode=${status.mode ?? '(缺失)'} 时旧只读工具必须拒绝`);
  }
  // 只有确认是 closed-agent 才放行
  const callTool = loadSnowlumaTools(async (url) => {
    if (String(url).includes('/api/status')) return Response.json({ mode: 'closed-agent' });
    return Response.json({ status: 'ok', retcode: 0, data: [{ group_id: 456, group_name: 'fixture' }] });
  });
  const result = await callTool('qq_list_groups', {});
  assert.notEqual(result.isError, true, 'closed-agent 下应放行');
});

test('denied legacy group reads never reveal the group allowlist', async () => {
  const fixtureConfig = { allow: { groups: ['111111', '222222'] } };
  for (const mode of ['reserved2', 'closed-agent']) {
    const calls = [];
    const callTool = loadSnowlumaTools(async (url) => {
      calls.push(String(url));
      if (String(url).includes('/api/status')) return Response.json({ mode });
      assert.fail('denied group read must not call OneBot');
    }, fixtureConfig);
    for (const name of ['qq_get_group_members', 'qq_get_group_history']) {
      const result = await callTool(name, { groupId: '999999' });
      assert.equal(result.isError, true, `${name} in ${mode} must fail`);
      assert.doesNotMatch(result.content[0].text, /111111|222222/);
    }
    assert.equal(calls.length, 2, 'only the two authorization checks should reach the bridge');
  }
});

// ── 2026-12-15（task-17）：MCP 工具响应 10MiB 上限的图片预算 ─────────────────
// DSH 的 MCP tool result 有 10MiB 硬上限；图片 base64 是原始 ×4/3。
// 5×1.6MiB 原图（原 8MiB）若全塞进 content 会变成 ~10.67MiB base64，顶爆响应。
// 桥接侧已经按「原图合计 ≤6.5MiB / base64 合计 ≤9MiB」裁剪；MCP 这里再兜一层，
// 即使旧桥接/直连 API 返回 5 张超预算图，也只保留能放进预算的图，其余转 text 说明。
const ENVELOPE_MAX_BASE64 = 9 * 1024 * 1024;
const raw1_6 = Math.floor(1.6 * 1024 * 1024);
const b64_1_6 = Buffer.alloc(raw1_6, 0x41).toString('base64');
const b64_7 = Buffer.alloc(7 * 1024 * 1024, 0x42).toString('base64');
const fiveImages = Array.from({ length: 5 }, (_, i) => ({
  index: i + 1, kind: 'image', mimeType: 'image/png', data: b64_1_6, text: '',
}));
const totalImageBase64 = (content) => (content || [])
  .filter((c) => c?.type === 'image' && typeof c.data === 'string')
  .reduce((n, c) => n + c.data.length, 0);

test('MCP qq_get_message_images：5×1.6MiB 图片只保留预算内 4 张，其余给 text 省略说明', async () => {
  const callTool = loadSnowlumaTools(async (url) => {
    if (String(url).includes('/api/images/message')) return Response.json({ ok: true, images: fiveImages });
    assert.fail(`unexpected url ${url}`);
  });
  const result = await callTool('qq_get_message_images', { key: 'group:1', messageId: 'm1', token: 't' });
  assert.notEqual(result.isError, true, JSON.stringify(result).slice(0, 200));
  const images = result.content.filter((c) => c.type === 'image');
  assert.equal(images.length, 4, '5×1.6MiB 只能保留 4 张（原图合计 ≤6.5MiB / base64 ≤9MiB）');
  assert.ok(totalImageBase64(result.content) <= ENVELOPE_MAX_BASE64, 'base64 合计必须 ≤9MiB');
  const text = result.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  assert.match(text, /已省略/, '被省略的图片必须有 text 说明');
  assert.match(text, /预算|6\.5MiB|9MiB/, '说明里应点明大小预算');
});

test('MCP qq_get_forward_msg：5×1.6MiB 转发图只保留预算内 4 张 + text 说明', async () => {
  let mediaCalls = 0;
  const callTool = loadSnowlumaTools(async (url) => {
    if (String(url).includes('/api/socialV2/forward-message')) {
      return Response.json({
        ok: true,
        messages: [{ sender: '张三', text: '[图片]', media: fiveImages.map((x, i) => ({ url: `https://example.invalid/${i}.png` })) }],
      });
    }
    if (String(url).includes('/api/socialV2/forward-media')) {
      mediaCalls += 1;
      return Response.json({ ok: true, images: fiveImages });
    }
    assert.fail(`unexpected url ${url}`);
  });
  const result = await callTool('qq_get_forward_msg', { key: 'group:1', token: 't', id: 'fwd_1' });
  assert.notEqual(result.isError, true, JSON.stringify(result).slice(0, 200));
  assert.equal(mediaCalls, 1, '应批量取一次转发媒体');
  const images = result.content.filter((c) => c.type === 'image');
  assert.equal(images.length, 4, '转发图同样只保留预算内 4 张');
  assert.ok(totalImageBase64(result.content) <= ENVELOPE_MAX_BASE64, 'base64 合计必须 ≤9MiB');
  const text = result.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  assert.match(text, /已省略/, '第 5 张应有省略说明');
});

test('MCP qq_get_sticker_image / qq_get_self_image：单张 7MiB 图超 6.5MiB 上限 → 不返回图，给文字说明', async () => {
  const bigPayload = { image: { mimeType: 'image/png', data: b64_7 } };
  // 表情
  {
    const callTool = loadSnowlumaTools(async (url) => {
      if (String(url).includes('/api/socialV2/sticker-image')) return Response.json({ ok: true, sticker: { id: 's1' }, ...bigPayload });
      assert.fail(`unexpected url ${url}`);
    });
    const result = await callTool('qq_get_sticker_image', { key: 'group:1', token: 't', stickerId: 's1' });
    assert.notEqual(result.isError, true, '超限应走文字说明而不是报错');
    assert.equal(result.content.filter((c) => c.type === 'image').length, 0, '不得把 7MiB 图塞进响应');
    const text = result.content.map((c) => c.text).join('\n');
    assert.match(text, /超过工具返回大小预算|未返回图片/, '必须给文字说明');
    assert.match(text, /6\.5MiB|超过/, '说明里应点明单张上限');
  }
  // 头像
  {
    const callTool = loadSnowlumaTools(async (url) => {
      if (String(url).includes('/api/socialV2/self-image')) return Response.json({ ok: true, hint: '这是你现在的 QQ 头像', ...bigPayload });
      assert.fail(`unexpected url ${url}`);
    });
    const result = await callTool('qq_get_self_image', { key: 'group:1', token: 't' });
    assert.notEqual(result.isError, true, '超限应走文字说明而不是报错');
    assert.equal(result.content.filter((c) => c.type === 'image').length, 0, '不得把 7MiB 头像塞进响应');
    const text = result.content.map((c) => c.text).join('\n');
    assert.match(text, /超过工具返回大小预算|未返回图片/, '必须给文字说明');
  }
});
