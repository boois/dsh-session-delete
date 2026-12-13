/**
 * @boois/dsh-delete-sessions — 给 DeepSeek Harness 增加真正的「删除会话」。
 *
 * DSH 内建只有「归档」（archive）：它只把会话 id 加进 `archivedSessionIds`
 * 集合，磁盘上的会话日志（`~/.dsh/sessions/<project>/<id>/session.v4.jsonl.zstd`）
 * 与投影缓存（`~/.dsh/storages/session_projcache/sessions/<id>.json`）永远不删。
 *
 * 本插件在侧栏每个会话的「…」菜单里加一个「删除会话」项：浏览器先 `GET plan`
 * 读取影响面（是否活动、指向它的定时任务、子代理子会话），确认后 `POST delete`
 * 由宿主执行删除。相对上游 0.2.2 的关键差异见 `docs/AUDIT-0.2.2.md` 与 README：
 *
 *   1. 鉴权走宿主 `connection` 服务的 `admit()`，并要求 owner principal，与宿主
 *      保护自身破坏性路由的判据一致（`dsh-client-connection/lib/index.js:742-750`、
 *      `:830`）；上游自建的「回环 Origin 白名单 + 缺 Origin 放行」已删除。
 *   2. 活动会话先 `archiveSession` 落下唤醒闸门，再 `workspace/session-stop` →
 *      `sessions.flush` → 有界等待实例退出；仍在则 409，不删文件、不广播。
 *   3. 删除前扫描 schedule 任务（`target` / `involvedSessionIds` / `lastDelivery` /
 *      `pendingDelivery` / `deliveryHistory` / `session-schedule-<sha256(taskId)>`），
 *      有命中需显式确认，确认后暂停任务再删（修掉「定时任务把已删会话重建」）。
 *   4. 不再 `unarchiveSession`：文件将不存在，保持归档态让唤醒闸门继续关闭。
 *   5. 每一步的失败收集进 `failures[]`；只有删后 `stat()` 复核确认日志消失才广播
 *      `api-session/removed`，部分失败返回 500 并带明细。
 *   6. 删除目标优先 `stat().location.path`，只删该文件本身，目录空了再 `rmdir`；
 *      `locate()` 降级为可选加速，扫描回退失败不再静默 return。
 *   7. 递归删除子代理子会话（`subagent.listChildren` + 投影缓存里的 `parentSession`
 *      行并集）。
 *   8. spill 明文临时文件按 `session-<sha256(sessionId)[0:12]>` 规则在 `%TEMP%`
 *      的 `dsh-spill-*` 根内尽力清理（`dsh-spill-local/lib/index.js:69-71`）。
 *
 * 明确不覆盖的残留（隐私边界，README 有专节）：附件内容寻址对象
 * （`~/.dsh/attachments/v1`，宿主侧无 GC）、导出到磁盘的会话 HTML 副本、客户端
 * leveldb 痕迹、OTel 已外发日志、扇区级可恢复（`rm` 不是安全擦除）。
 *
 * @module @boois/dsh-delete-sessions
 */
import { createHash } from 'node:crypto';
import { rm, readdir, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/** Cordis 插件名（须与包名一致，装载器按此认领模块）。 */
export const name = '@boois/dsh-delete-sessions';

/**
 * 本插件需要的宿主服务。`storageDomain` 进声明是为了保证激活顺序：投影缓存与
 * schedule 域必须在删除流程可读写时已挂载，HMR 重载后也会自动重连。
 * webServer / connection / subagent 走可选注入，headless profile 仍可加载。
 *
 * 0.3.6 起额外注入 `connection`：宿主 0.3.0-rc.1 的 `connection.admit()` 内部委托
 * 新服务 `connection.authentication`（`dsh-client-connection/lib/index.js:422`），
 * 该属性只有在插件的 inject 声明里才可见（Cordis `inject()` 会建立子 fiber，
 * `@deepseek-ai/cordis/lib/index.js:1872-1878`）。不声明就抛
 * `cannot get property "connection.authentication" without inject`。
 */
export const inject = ['sessionPersistence', 'workspaceRegistry', 'sessions', 'storageDomain'];

/** 同源只读预检路由（scoped 包名跨两段路径，宿主装载链已支持）。 */
export const PLAN_PATH = '/plugins/@boois/dsh-delete-sessions/plan';

/** 同源删除路由。 */
export const DELETE_PATH = '/plugins/@boois/dsh-delete-sessions/delete';

/**
 * 最近一次 `apply()` 收到的插件 ctx（0.3.1 起）。
 *
 * 为什么需要它：宿主 `webServer.register()` 返回 disposer，而 disposer 只有在插件
 * 把它交回 `ctx.effect` 时才生效。0.2.2 与 0.3.0 都只注册、不交回，于是插件卸载或
 * 进程内重载之后，旧 fiber 已经 disposed、旧路由却仍留在宿主路由表里继续派发；请求
 * 打进旧闭包时，Cordis 的属性代理会抛
 * `cannot get required service "<service>" in inactive context`
 * （`<core>@deepseek-ai/cordis/lib/index.js:1271`），用户看到的就是「未完成：…」。
 * 路由处理器因此改为**调用时**读这个变量：重载后自动换用最新 ctx。
 */
let currentCtx;

/** 连 `currentCtx` 都不可用时的用户话术（别把 Cordis 内部报错摆到界面上）。 */
const STALE_CTX_MESSAGE = '插件正在重载，删除端点暂不可用。请刷新页面后重试；若仍失败，重启一次应用即可。';

const INACTIVE_RE = /inactive context/;

const errorText = (error) => (error instanceof Error ? error.message : String(error));

/**
 * 取本次请求该用的 ctx：失活的入参（旧一代 fiber）一律换成最近一次 apply 的 ctx。
 * 没有 `fiber` 的假 ctx（自检用）原样返回。
 */
function resolveCtx(ctx) {
  const fiber = ctx?.fiber;
  if (fiber === undefined || fiber.runtime) return ctx;
  return currentCtx;
}

/**
 * 「未注入属性」错误的识别：Cordis 属性代理在 resolve 不到服务时抛
 * `cannot get property "<x>" without inject`（`@deepseek-ai/cordis/lib/index.js:1114`）。
 * 宿主升到 0.3.0-rc.1 后 `connection.admit()` 内部委托新服务
 * `connection.authentication`（`dsh-client-connection/lib/index.js:378,422`），
 * 0.3.5 及更早没把它列进 inject，admit 一执行就抛这条，确认框显示
 * 「未完成：cannot get property "connection.authentication" without inject」。
 */
const WITHOUT_INJECT_RE = /without inject/;

/** 把可翻译的错误翻成可操作的话；其余原样返回。 */
function friendlyError(error) {
  const text = errorText(error);
  if (INACTIVE_RE.test(text)) return STALE_CTX_MESSAGE;
  if (WITHOUT_INJECT_RE.test(text)) return `${text}（插件与宿主版本不匹配，重启应用后重试；仍失败则升级插件）`;
  return text;
}

/** 停止活动后等待「没有在跑的工作」的上限与步长（取代上游固定 500ms 睡眠）。 */
const SETTLE_DEADLINE_MS = 8000;
const SETTLE_STEP_MS = 250;

/** 删除文件时，遇到 Windows EBUSY/EPERM/EACCES 的重试次数与间隔。 */
const RM_RETRY = 6;
const RM_RETRY_GAP_MS = 150;

/** 投影缓存删除的重试次数与间隔（派生数据，失败只记 warnings）。 */
const CACHE_RETRY = 3;
const CACHE_RETRY_GAP_MS = 100;

/** 最大请求体（只承载 sessionId 与两个确认标志）。 */
const MAX_BODY_BYTES = 16 * 1024;

/** 递归删除子会话的深度上限（防自引用环）。 */
const MAX_CHILD_DEPTH = 8;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 权威鉴权：交给宿主 `connection` 服务。`admit()` 已包含 Host/Origin 围栏
 * （`isTrusted`）与浏览器 cookie / API token 校验，返回 `{ peer }` 或
 * `{ rejection: 403 | 401 }`。破坏性操作额外要求 owner principal，与宿主
 * 自己保护 fetch 路由的判据一致（`dsh-client-connection/lib/index.js:830`）。
 *
 * 追加一道同源自检：`origin` 存在时必须与请求 `host` 精确同源（端口参与比较），
 * 这样即使宿主 `trustedHosts` 配置放宽，删除也只接受本站页面发起的请求。
 * 同一页面的 GET 不带 `origin`，此时以 `admit()` 的结论为准。
 *
 * @param ctx - 插件上下文。
 * @param req - 请求。
 * @returns `{ ok: true }` 或 `{ ok: false, status, error }`。
 */
function authorize(ctx, req) {
  const connection = ctx.get('connection');
  if (typeof connection?.admit !== 'function') {
    return { ok: false, status: 503, error: 'connection service unavailable; refusing destructive delete' };
  }
  const admission = connection.admit(req);
  if (admission === undefined || typeof admission !== 'object') {
    return { ok: false, status: 401, error: 'unauthenticated' };
  }
  if ('rejection' in admission) {
    const status = Number(admission.rejection) || 401;
    return { ok: false, status, error: status === 403 ? 'origin not trusted' : 'unauthenticated' };
  }
  if (admission.peer?.principal?.kind !== 'owner') {
    return { ok: false, status: 403, error: 'only the owner peer may delete a session' };
  }
  const origin = req.headers?.origin;
  if (typeof origin === 'string' && origin !== '') {
    let originHost;
    try {
      originHost = new URL(origin).host;
    } catch {
      return { ok: false, status: 403, error: 'origin not trusted' };
    }
    const requestHost = String(req.headers?.host ?? '').toLowerCase();
    if (originHost.toLowerCase() !== requestHost) {
      return { ok: false, status: 403, error: 'origin is not the same authority as the request host' };
    }
  }
  return { ok: true };
}

/** 读取一个小 JSON 请求体。 */
async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error('request body too large');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** 应答 JSON。 */
function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

/** 是否有文件系统占用类错误（Windows 删除被占用的文件时会报告）。 */
function isBusyError(error) {
  const code = error && error.code;
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || code === 'ENOTEMPTY';
}

/** 带重试删除单个目标；`recursive` 关闭，只删明确指向的那一个。 */
async function rmWithRetry(target, attempts = RM_RETRY) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await rm(target, { force: false });
      return;
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      if (!isBusyError(error)) throw error;
      lastError = error;
      await sleep(RM_RETRY_GAP_MS);
    }
  }
  throw lastError;
}

/** 带退避执行一个异步操作（用于投影缓存删除）。 */
async function retry(fn, attempts, gapMs) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      await sleep(gapMs);
    }
  }
  throw lastError;
}

/** 打开一个已挂载的存储域（不 open，避免与属主插件争抢生命周期）。 */
function openedDomain(ctx, name) {
  const domain = ctx.get('storageDomain');
  if (typeof domain?.get !== 'function') return undefined;
  try {
    return domain.get(name);
  } catch {
    return undefined;
  }
}

/** 安全读取一个域的表句柄。 */
function openedTable(ctx, domainName, tableName) {
  const domain = openedDomain(ctx, domainName);
  if (typeof domain?.table !== 'function') return undefined;
  try {
    const table = domain.table(tableName);
    return typeof table?.entries === 'function' ? table : undefined;
  } catch {
    return undefined;
  }
}

/** schedule 任务没有落盘目标时的稳定会话 id（`dsh-schedule/lib/types/storage.js:49-51`）。 */
function defaultScheduleSessionId(taskId) {
  return `session-schedule-${createHash('sha256').update(String(taskId)).digest('hex')}`;
}

/**
 * 找出所有指向该会话的定时任务。命中任一即视为「删了也会被重建 / 记录会指向
 * 不存在的会话」：`target.sessionId`、`involvedSessionIds`、`lastDelivery`、
 * `pendingDelivery`、投递历史，以及 new_once 任务由任务 id 派生的稳定会话 id。
 *
 * @returns `[{ id, title, status, reason }]`；profile 未启用 schedule 时为空。
 */
export function tasksReferencing(ctx, sessionId) {
  const table = openedTable(ctx, 'schedule', 'tasks');
  if (table === undefined) return [];
  const found = [];
  try {
    for (const [key, task] of table.entries()) {
      if (task === undefined || task === null) continue;
      const taskId = task?.record?.id ?? key;
      const title = typeof task?.record?.title === 'string' ? task.record.title : String(taskId);
      const reasons = [];
      if (task?.target?.sessionId === sessionId) reasons.push('target');
      if (Array.isArray(task?.involvedSessionIds) && task.involvedSessionIds.includes(sessionId)) reasons.push('involved');
      if (task?.lastDelivery?.targetSessionId === sessionId) reasons.push('lastDelivery');
      if (task?.pendingDelivery?.targetSessionId === sessionId) reasons.push('pendingDelivery');
      if (Array.isArray(task?.deliveryHistory?.records) && task.deliveryHistory.records.some((r) => r?.targetSessionId === sessionId)) reasons.push('history');
      if (defaultScheduleSessionId(taskId) === sessionId) reasons.push('reserved');
      if (reasons.length === 0) continue;
      found.push({ id: String(taskId), title, status: task?.status ?? 'active', reasons });
    }
  } catch (error) {
    ctx.logger?.warn?.(`delete-sessions: 扫描定时任务失败：${String(error)}`);
  }
  return found;
}

/**
 * 暂停给定任务后再删会话。写回走运行时自己在用的同一条路径
 * （`tasks.put(id, scheduleTaskSchema.parse(task))`，`dsh-schedule/lib/index.js:2168`），
 * 运行时每轮 drive 从表里现读任务，因此暂停会生效。
 *
 * @returns `{ paused: string[], failures: string[] }`。
 */
export async function pauseTasks(ctx, tasks) {
  const table = openedTable(ctx, 'schedule', 'tasks');
  const paused = [];
  const failures = [];
  if (table === undefined) {
    return { paused, failures: tasks.map((task) => `${task.id}: schedule 域不可写`) };
  }
  for (const task of tasks) {
    if (task.status !== 'active') {
      paused.push(task.id);
      continue;
    }
    try {
      const current = typeof table.get === 'function' ? await table.get(task.id) : undefined;
      if (current === undefined) {
        failures.push(`${task.id}: 任务记录不可读`);
        continue;
      }
      await table.put(task.id, { ...current, status: 'paused' });
      paused.push(task.id);
    } catch (error) {
      failures.push(`${task.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (paused.length > 0) {
    try {
      ctx.emit('schedule/changed');
    } catch {
      /* 通知失败不影响暂停结果 */
    }
  }
  return { paused, failures };
}

/**
 * 枚举子代理子会话，三条路并用；返回 id 列表与「哪条路没走通」的说明。
 *
 * 1. **官方目录**：`subagent.listChildren` 读父会话日志的 `subagentCatalog` 投影
 *    （`dsh-subagent/lib/index.js:2353-2371`）。父日志一删就永久失效，所以只在
 *    删除流程的最开头可靠。
 * 2. **投影缓存父链**：缓存行的 `header.parentSession` / `parentSession`。注意实测
 *    （2026-11-13）子会话的缓存行**只存 projections 行**（turnBoundary、title、
 *    subagent…），**没有** parentSession 字段 —— 这条只是历史兼容，不能当兜底。
 * 3. **持久化头部扫描**（0.3.4 新增的真正兜底）：`sessionPersistence.list()` 的每个
 *    快照都带 `header`，而父子关系是**durable** 地写在子会话日志第一行 header 里的
 *    （`parentSession` + `origin:"subagent"` + `delegationDepth`）。宿主自己列子会话
 *    用的就是这条（`dsh-session-persistence-jsonl:2736`）。
 *
 * 路径 1 失败时**不再静默**：把失败与「兜底是否奏效」写进 notes，由调用方放进
 * warnings —— 用户能看到影响面到底算全了没有。
 *
 * @returns `{ children: string[], notes: string[] }`。
 */
export async function childrenOfDetailed(ctx, sessionId) {
  const ids = new Set();
  const notes = [];
  let catalogOk = false;
  let catalogError;

  const subagent = ctx.get('subagent');
  if (typeof subagent?.listChildren === 'function') {
    try {
      const listed = await subagent.listChildren(sessionId);
      const entries = Array.isArray(listed) ? listed : listed?.entries ?? [];
      for (const entry of entries) {
        const id = typeof entry === 'string' ? entry : entry?.id ?? entry?.childId;
        if (typeof id === 'string' && id !== '' && id !== sessionId) ids.add(id);
      }
      catalogOk = true;
    } catch (error) {
      catalogError = error;
      ctx.logger?.debug?.(`delete-sessions: listChildren(${sessionId}) 不可用：${String(error)}`);
    }
  } else {
    catalogError = new Error('subagent 服务不可用');
  }

  const cache = openedTable(ctx, 'session_projcache', 'sessions');
  if (cache !== undefined) {
    try {
      for (const [key, record] of cache.entries()) {
        const parent = record?.header?.parentSession ?? record?.parentSession;
        if (parent === sessionId && key !== sessionId) ids.add(key);
      }
    } catch (error) {
      ctx.logger?.debug?.(`delete-sessions: 投影缓存父链扫描失败：${String(error)}`);
    }
  }

  // 兜底：直接扫持久化头部。父子关系只在这里是 durable 的。
  let scanned = false;
  let scanError;
  if (typeof ctx.sessionPersistence?.list === 'function') {
    try {
      const snapshots = await ctx.sessionPersistence.list();
      for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
        const header = snapshot?.header;
        if (header === undefined || header === null) continue;
        if (header.parentSession === sessionId && header.id !== sessionId) ids.add(header.id);
      }
      scanned = true;
    } catch (error) {
      scanError = error;
      ctx.logger?.debug?.(`delete-sessions: 持久化头部扫描失败：${String(error)}`);
    }
  } else {
    scanError = new Error('sessionPersistence.list 不可用');
  }

  if (!catalogOk) {
    notes.push(
      scanned
        ? `子会话目录投影不可用（${catalogError instanceof Error ? catalogError.message : String(catalogError)}）；已按会话头部 parentSession 兜底枚举`
        : `无法可靠枚举子会话：目录投影与持久化头部扫描都失败了，可能有子会话残留`,
    );
  } else if (ids.size === 0 && !scanned) {
    notes.push('子会话目录投影为空，且无法用持久化头部复核（可能漏掉历史子会话）');
  }
  if (scanError !== undefined && catalogOk) {
    ctx.logger?.debug?.(`delete-sessions: 兜底扫描不可用，仅信任目录投影：${String(scanError)}`);
  }

  return { children: [...ids], notes };
}

/**
 * 枚举子代理子会话（只要 id 列表）。
 *
 * @returns 去重后的子会话 id 列表。
 */
export async function childrenOf(ctx, sessionId) {
  return (await childrenOfDetailed(ctx, sessionId)).children;
}

/**
 * 删后复核：用持久化头部再扫一遍，确认没有漏掉的子会话残留。
 *
 * @returns 仍指向该父会话的子会话 id 列表；无法复核时返回 `undefined`。
 */
export async function leftoverChildren(ctx, sessionId) {
  if (typeof ctx.sessionPersistence?.list !== 'function') return undefined;
  try {
    const snapshots = await ctx.sessionPersistence.list();
    const left = [];
    for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
      const header = snapshot?.header;
      if (header?.parentSession === sessionId && header.id !== sessionId) left.push(header.id);
    }
    return left;
  } catch (error) {
    ctx.logger?.debug?.(`delete-sessions: 删后子会话复核失败：${String(error)}`);
    return undefined;
  }
}

/** spill 会话目录名（`session-<sha256(sessionId)[0:12]>`）。 */
function spillSessionDirName(sessionId) {
  return `session-${createHash('sha256').update(sessionId).digest('hex').slice(0, 12)}`;
}

/**
 * 尽力清理 spill 明文临时文件：spill 根是每进程随机的 `%TEMP%\dsh-spill-*`，
 * 因此扫描所有 `dsh-spill-*` 根，命中同名会话目录才删（不递归进无关目录）。
 *
 * @returns `{ removed: string[], note?: string }`。
 */
export async function cleanSpill(sessionId) {
  const targetName = spillSessionDirName(sessionId);
  const removed = [];
  let roots;
  try {
    roots = await readdir(tmpdir(), { withFileTypes: true });
  } catch (error) {
    return { removed, note: `无法枚举临时目录：${String(error)}` };
  }
  let note;
  for (const entry of roots) {
    if (!entry.isDirectory() || !entry.name.startsWith('dsh-spill-')) continue;
    const candidate = join(tmpdir(), entry.name, targetName);
    // 先探测存在性：`rm(force: true)` 对不存在的路径不报错，不能拿它当「删到了」。
    let exists = false;
    try {
      await readdir(candidate);
      exists = true;
    } catch (error) {
      if (error?.code !== 'ENOENT') note = `spill 根 ${entry.name} 探测失败：${String(error)}`;
    }
    if (!exists) continue;
    try {
      await rm(candidate, { recursive: true, force: true });
      removed.push(candidate);
    } catch (error) {
      note = `spill 目录 ${join(entry.name, targetName)} 清理失败：${String(error)}`;
    }
  }
  return note === undefined ? { removed } : { removed, note };
}

/** 会话是否真实存在（live 或持久化均可）。 */
async function sessionExists(ctx, sessionId) {
  if (ctx.sessions.get(sessionId) !== undefined) return true;
  try {
    return (await ctx.sessionPersistence.stat(sessionId)) !== undefined;
  } catch {
    return false;
  }
}

/** 读取会话元数据：live header 优先，其次持久化 stat（含 `location`）。 */
async function readMeta(ctx, sessionId) {
  const live = ctx.sessions.get(sessionId);
  if (live !== undefined) return { meta: live.header, stat: undefined, live };
  let stat;
  try {
    stat = await ctx.sessionPersistence.stat(sessionId);
  } catch {
    stat = undefined;
  }
  return { meta: stat?.header, stat, live: undefined };
}

/**
 * 解析日志文件路径：优先持久化 `location.path`（稳定字段，核心布局演进时最可靠），
 * 其次 `locate(meta)`（可选加速），最后扫描 `~/.dsh/sessions` 找同名目录。
 *
 * @returns `{ file, dir, note }`；无法定位时 `file` 为 undefined 且 `note` 说明原因。
 */
async function resolveLogPath(ctx, sessionId, meta, stat) {
  const locatedField = stat?.location?.path;
  if (typeof locatedField === 'string' && locatedField !== '') {
    return { file: locatedField, dir: dirname(locatedField) };
  }
  if (typeof ctx.sessionPersistence.locate === 'function') {
    try {
      const located = ctx.sessionPersistence.locate(meta);
      if (typeof located?.path === 'string' && located.path !== '') {
        return { file: located.path, dir: dirname(located.path) };
      }
    } catch (error) {
      ctx.logger?.debug?.(`delete-sessions: locate(${sessionId}) 失败，转扫描回退：${String(error)}`);
    }
  }
  let home;
  try {
    const { resolveDshHome } = await import('@deepseek-ai/dsh-home-paths');
    home = resolveDshHome();
  } catch (error) {
    return { note: `无法定位 DSH home（缺 @deepseek-ai/dsh-home-paths 解析）：${String(error)}` };
  }
  const sessionsRoot = join(home, 'sessions');
  let projects;
  try {
    projects = await readdir(sessionsRoot, { withFileTypes: true });
  } catch (error) {
    return { note: `无法枚举 ${sessionsRoot}：${String(error)}` };
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const dir = join(sessionsRoot, project.name);
    let children;
    try {
      children = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const child of children) {
      if (!child.isDirectory() || child.name !== sessionId) continue;
      const sessionDir = join(dir, child.name);
      let names;
      try {
        names = await readdir(sessionDir);
      } catch {
        names = [];
      }
      const file = names.includes('session.v4.jsonl.zstd') ? join(sessionDir, 'session.v4.jsonl.zstd') : undefined;
      return { file, dir: sessionDir };
    }
  }
  return { note: `在 ${sessionsRoot} 下未找到会话目录` };
}

/**
 * 删除一个会话的日志文件与（变空后的）目录，并复核日志确实消失。
 *
 * 只删解析出来的那一个文件；随后 `rmdir` 只在目录已空时成功，绝不递归删兄弟会话。
 *
 * @returns `{ ok, removed[], failures[] }`。
 */
async function removeSessionLog(ctx, sessionId, meta, stat) {
  const failures = [];
  const removed = [];
  const resolved = await resolveLogPath(ctx, sessionId, meta, stat);
  if (resolved.note !== undefined) failures.push(resolved.note);
  if (resolved.file !== undefined) {
    try {
      await rmWithRetry(resolved.file);
      removed.push(resolved.file);
    } catch (error) {
      failures.push(`日志文件删除失败：${error instanceof Error ? error.message : String(error)}`);
    }
    if (resolved.dir !== undefined) {
      try {
        await rmdir(resolved.dir);
        removed.push(resolved.dir);
      } catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'ENOTEMPTY') {
          failures.push(`会话目录清理失败（可能仍被占用）：${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  }
  let after;
  try {
    after = await ctx.sessionPersistence.stat(sessionId);
  } catch {
    after = undefined;
  }
  if (after !== undefined) failures.push('删后复核：会话日志仍存在');
  return { ok: after === undefined && failures.length === 0, removed, failures };
}

/** 删除投影缓存行（派生数据；失败只记 warnings，不阻断）。 */
async function removeProjectionCache(ctx, sessionId) {
  const table = openedTable(ctx, 'session_projcache', 'sessions');
  if (table === undefined) return { skipped: true };
  if (typeof table.delete !== 'function') return { skipped: true };
  try {
    await retry(() => table.delete(sessionId), CACHE_RETRY, CACHE_RETRY_GAP_MS);
    return { ok: true };
  } catch (error) {
    return { failure: `投影缓存删除失败（下次冷读会重建）：${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * 问宿主「这个会话现在还有没有在跑的工作」，返回活动条目数组；宿主没有这条
 * waterfall 时返回 `undefined`（退化到旧判据）。
 *
 * 为什么需要它：0.3.1 之前用「`sessions.get(id)` 是否已经 undefined」当判据，
 * 但宿主的 `workspace/session-stop` **只取消正在跑的 turn**（`dsh-agent/lib/index.js:36-39`
 * 里就是 `agent.cancel({kind:'user'})`），并不会把会话从 store 里踢出去；
 * 只要某个标签页还开着这个会话，实例就一直驻留内存。于是「会话刚建完就删」
 * 这类最常见的场景会被永远判成「仍在运行」。真正的判据应该是**没有在跑的工作**。
 */
async function activityOf(ctx, sessionId) {
  if (typeof ctx.waterfall !== 'function') return undefined;
  try {
    const list = await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]));
    return Array.isArray(list) ? list : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 让会话进入可删状态：归档（落下唤醒闸门，阻止 create-on-demand 重建）→ flush →
 * 有界等待「没有在跑的工作」。
 *
 * `archiveSession(sessionId, { stopActivity: true })` 一次做完「先持久化归档、
 * 再请求停止」（`dsh-workspace/lib/index.js:526-541`）：归档先落盘，所以停止过程
 * 诱发的任何唤醒都已经被闸门挡住。
 *
 * @returns `{ settled: boolean, archived: boolean, loaded: boolean }`。
 */
async function quiesce(ctx, sessionId) {
  let archived = false;
  if (typeof ctx.workspaceRegistry.archiveSession === 'function') {
    try {
      await ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true });
      archived = true;
    } catch (error) {
      ctx.logger?.warn?.(`delete-sessions: archiveSession(${sessionId}) 失败（唤醒闸门未落下）：${String(error)}`);
    }
  }
  if (!archived) {
    // 归档失败时退化为直接发停止请求：至少别让正在跑的 turn 继续写。
    try {
      await ctx.parallel('workspace/session-stop', { sessionId });
    } catch (error) {
      ctx.logger?.warn?.(`delete-sessions: session-stop(${sessionId}) 失败：${String(error)}`);
    }
  }
  const live = ctx.sessions.get(sessionId);
  if (live !== undefined && typeof ctx.sessions.flush === 'function') {
    try {
      await ctx.sessions.flush(live);
    } catch (error) {
      ctx.logger?.warn?.(`delete-sessions: flush(${sessionId}) 失败：${String(error)}`);
    }
  }
  const deadline = Date.now() + SETTLE_DEADLINE_MS;
  for (;;) {
    const activity = await activityOf(ctx, sessionId);
    const loaded = ctx.sessions.get(sessionId) !== undefined;
    const busy = activity === undefined
      ? loaded // 没有 activity waterfall：退化到「实例还在就算忙」
      : activity.length > 0;
    if (!busy) return { settled: true, archived, loaded };
    if (Date.now() >= deadline) return { settled: false, archived, loaded };
    await sleep(SETTLE_STEP_MS);
  }
}

/** 读归档集合；宿主没暴露时返回 `undefined`（无法判断「是不是我们归档的」）。 */
function archivedNow(ctx, sessionId) {
  try {
    const ids = ctx.workspaceRegistry?.archivedSessionIds;
    return Array.isArray(ids) ? ids.includes(sessionId) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 回滚「为了删除而做的那次归档」。
 *
 * 只有在**删除最终没发生**时才调用：一次失败的删除不该把会话从列表里藏起来。
 * 只回滚「本来没归档、这次归档了」的情况（`priorArchived === false`）；用户自己
 * 归档过的会话保持归档（宿主文档：unarchive 不改记账槽位，会话回到原位）。
 *
 * @returns 是否真的取消了归档。
 */
async function rollbackArchive(ctx, sessionId, priorArchived, archivedByUs) {
  if (!archivedByUs || priorArchived !== false) return false;
  const registry = ctx.workspaceRegistry;
  if (typeof registry?.unarchiveSession !== 'function') return false;
  try {
    await registry.unarchiveSession(sessionId);
    return true;
  } catch (error) {
    ctx.logger?.warn?.(`delete-sessions: unarchiveSession(${sessionId}) 回滚失败（会话仍处于隐藏状态）：${String(error)}`);
    return false;
  }
}

/**
 * 会话的完整删除清理。返回 `{ ok, deleted, children, tasksPaused, failures, warnings }`。
 *
 * 顺序经过刻意设计：先让会话进入可删状态（归档闸门 → 停止 → flush → 等退出），
 * 再关闭会把它重建的入口（定时任务），再摘除记账（置顶/工作区），最后才删数据
 * （日志文件 → 目录 → 投影缓存 → spill），删后 `stat()` 复核通过才广播移除。
 * 任何一步失败都进入 `failures`，绝不静默成功。
 *
 * @param ctx - 插件上下文。
 * @param sessionId - 目标会话 id。
 * @param options - `{ confirmTasks }`：显式确认可暂停指向该会话的定时任务。
 */
export async function deleteSession(ctx, sessionId, options = {}) {
  const failures = [];
  const warnings = [];
  const deleted = [];
  const childrenDeleted = [];

  // 0. 校验：id 必须真实存在（live 或持久化）。
  const { meta, stat, live } = await readMeta(ctx, sessionId);
  if (meta === undefined) return { ok: false, code: 'not-found', failures: ['session not found'] };

  // 1. 先枚举子代理子会话：`subagent.listChildren` 走 `sessionQuery.observeSession`
  //    读父会话的 subagentCatalog 投影，父会话日志一删就读不到了，因此必须抢在
  //    任何删除动作之前拿到清单。0.3.4 起再加一条持久化头部扫描兜底，并在投影
  //    不可用时把情况写进 warnings（不再静默漏子会话）。
  const childScan = await childrenOfDetailed(ctx, sessionId);
  const children = childScan.children;
  warnings.push(...childScan.notes);

  // 2. 让会话进入可删状态。这一步会把会话**归档**（列表里隐藏），所以任何在此
  //    之后放弃的路径都必须回滚归档 —— 否则用户看到「删除失败」却发现会话消失了。
  const priorArchived = archivedNow(ctx, sessionId);
  const needsQuiesce = live !== undefined || ctx.sessions.get(sessionId) !== undefined;
  let archivedByUs = false;
  let stillLoaded = false;
  if (needsQuiesce) {
    const quiesced = await quiesce(ctx, sessionId);
    archivedByUs = quiesced.archived;
    stillLoaded = quiesced.loaded;
    if (!quiesced.settled) {
      const restored = await rollbackArchive(ctx, sessionId, priorArchived, archivedByUs);
      return {
        ok: false,
        code: 'session-active',
        failures: [
          restored
            ? '会话仍在运行（有未结束的工作），本次未删除任何文件；归档已回滚，会话已恢复显示，稍后可重试'
            : '会话仍在运行（有未结束的工作），宿主未释放它；本次未删除任何文件，稍后重试',
        ],
      };
    }
  }

  // 3. 关闭重建入口：指向该会话的定时任务。未确认时拒绝，确认后暂停。
  const tasks = tasksReferencing(ctx, sessionId).filter((task) => task.status === 'active');
  if (tasks.length > 0 && options.confirmTasks !== true) {
    const restored = await rollbackArchive(ctx, sessionId, priorArchived, archivedByUs);
    return {
      ok: false,
      code: 'tasks-reference',
      tasks,
      failures: [
        restored
          ? '有定时任务指向该会话，需先确认暂停（本次未删除任何文件；归档已回滚，会话已恢复显示）'
          : '有定时任务指向该会话，需先确认暂停',
      ],
    };
  }
  const tasksPaused = [];
  if (tasks.length > 0) {
    const pause = await pauseTasks(ctx, tasks);
    tasksPaused.push(...pause.paused);
    failures.push(...pause.failures);
    if (pause.failures.length > 0) {
      const restored = await rollbackArchive(ctx, sessionId, priorArchived, archivedByUs);
      return {
        ok: false,
        code: 'tasks-reference',
        tasks,
        tasksPaused,
        failures: [
          ...failures,
          restored
            ? '定时任务未能全部暂停（本次未删除任何文件；归档已回滚，会话已恢复显示）'
            : '定时任务未能全部暂停（本次未删除任何文件）',
        ],
      };
    }
  }

  // 归档可能让实例停下，但实例本身可能仍驻留宿主内存（标签页还开着）。文件照删，
  // 删后还有 stat() 复核与 EBUSY 重试兜底；这里只把风险写进 warnings。
  if (stillLoaded) {
    warnings.push('会话实例仍驻留宿主内存（通常是还有标签页开着它）；磁盘数据已删除，若该实例再次写入可能重建目录，建议刷新页面');
  }

  // 4. 摘除记账：置顶（幂等；归档保持不动，让唤醒闸门继续关闭）。
  try {
    await ctx.workspaceRegistry.unpinSession(sessionId);
  } catch (error) {
    warnings.push(`unpinSession 失败：${error instanceof Error ? error.message : String(error)}`);
  }
  for (const workspace of ctx.workspaceRegistry.list()) {
    if (!workspace.sessionIds.includes(sessionId)) continue;
    try {
      await workspace.detachSession(sessionId);
    } catch (error) {
      failures.push(`工作区 ${workspace.id ?? '?'} detach 失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // 5. 删数据：日志文件 → 空目录 → 复核。
  const log = await removeSessionLog(ctx, sessionId, meta, stat);
  deleted.push(...log.removed);
  failures.push(...log.failures);

  // 6. 投影缓存（派生数据，失败只告警：下次冷读会重建）。
  const cache = await removeProjectionCache(ctx, sessionId);
  if (cache.failure !== undefined) warnings.push(cache.failure);

  // 7. spill 明文临时文件。
  const spill = await cleanSpill(sessionId);
  deleted.push(...spill.removed);
  if (spill.note !== undefined) warnings.push(spill.note);

  // 8. 子代理子会话：同一删除流程；深度上限防自引用环（子会话默认连带暂停其任务）。
  const depth = (options.depth ?? 1) + 1;
  if (children.length > 0 && depth > MAX_CHILD_DEPTH) {
    warnings.push(`子会话递归已达深度上限 ${MAX_CHILD_DEPTH}，剩余 ${children.length} 个需手动处理`);
  } else {
    for (const childId of children) {
      const child = await deleteSession(ctx, childId, { confirmTasks: true, depth });
      if (child.ok) {
        childrenDeleted.push(childId);
        deleted.push(...child.deleted);
        warnings.push(...child.warnings);
      } else {
        failures.push(`子会话 ${childId} 未删除（${child.code ?? 'unknown'}）：${(child.failures ?? []).join('; ')}`);
      }
    }
  }

  // 9. 删后复核子会话：用持久化的父子关系再扫一遍。宿主把 parentSession 写在
  //    子会话日志 header 里，所以只要还有残留就能被看见 —— 不靠「枚举时看全了没有」。
  const leftovers = await leftoverChildren(ctx, sessionId);
  if (leftovers !== undefined && leftovers.length > 0) {
    const remaining = leftovers.filter((id) => !childrenDeleted.includes(id));
    if (remaining.length > 0) {
      failures.push(
        `删后复核：仍有 ${remaining.length} 个子会话指向该会话（${remaining.join('、')}），需重试或手动处理`,
      );
    }
  }

  // 10. 只有日志确认消失才广播移除；否则宁可让 UI 保留该行。
  if (log.ok) ctx.emit('api-session/removed', sessionId);
  for (const childId of childrenDeleted) ctx.emit('api-session/removed', childId);

  const ok = log.ok && failures.length === 0;
  return { ok, code: ok ? undefined : 'partial', deleted, children: childrenDeleted, tasksPaused, failures, warnings };
}

/** 只读预检：确认框据此显示影响面，不做任何修改。 */
export async function planDelete(ctx, sessionId) {
  const { meta, live } = await readMeta(ctx, sessionId);
  if (meta === undefined) return { ok: false, code: 'not-found', exists: false };
  const tasks = tasksReferencing(ctx, sessionId);
  const childScan = await childrenOfDetailed(ctx, sessionId);
  const children = childScan.children;  // 0.3.4：枚举含持久化头部兜底，结果更接近真实
  // 0.3.3：`live` 只表示「实例驻留宿主内存」，`active` 才是「真的有工作在跑」。
  // 0.3.2 之前确认框把 live 渲染成「该会话正在运行」，用户在空闲会话上也看到
  // 这句，于是怀疑自己点错了。现在分开报：能不能删取决于 active，不是 live。
  const activity = await activityOf(ctx, sessionId);
  return {
    ok: true,
    exists: true,
    live: live !== undefined,
    active: activity === undefined ? (live !== undefined) : activity.length > 0,
    activity: Array.isArray(activity) ? activity.map((entry) => String(entry?.kind ?? 'unknown')) : undefined,
    archived: (() => {
      try {
        return Array.isArray(ctx.workspaceRegistry.archivedSessionIds)
          && ctx.workspaceRegistry.archivedSessionIds.includes(sessionId);
      } catch {
        return undefined;
      }
    })(),
    tasks,
    children,
    // 枚举是否打折（例如目录投影不可用）也要让用户在确认框里看到
    childrenNotes: childScan.notes,
    spillDir: spillSessionDirName(sessionId),
  };
}

/** 从请求中取出 sessionId（POST body 或 GET query）。 */
function sessionIdFromRequest(req, body) {
  if (typeof body?.sessionId === 'string') return body.sessionId.trim();
  const url = new URL(req.url ?? '', 'http://localhost');
  return (url.searchParams.get('sessionId') ?? '').trim();
}

/** 预检路由：GET + owner。 */
export async function handlePlanRequest(ctx, req, res) {
  ctx = resolveCtx(ctx);
  try {
    if (ctx === undefined) {
      sendJson(res, 503, { ok: false, error: STALE_CTX_MESSAGE });
      return;
    }
    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' });
      return;
    }
    const auth = authorize(ctx, req);
    if (!auth.ok) {
      sendJson(res, auth.status, { ok: false, error: auth.error });
      return;
    }
    const body = method === 'POST' ? await readJsonBody(req) : {};
    const sessionId = sessionIdFromRequest(req, body);
    if (sessionId === '') {
      sendJson(res, 400, { ok: false, error: 'sessionId required' });
      return;
    }
    const plan = await planDelete(ctx, sessionId);
    sendJson(res, plan.ok ? 200 : 404, plan);
  } catch (error) {
    sendJson(res, INACTIVE_RE.test(errorText(error)) ? 503 : 500, { ok: false, error: friendlyError(error) });
  }
}

/**
 * 删除路由处理器：owner 鉴权 + 同源自检，body 为 `{ sessionId, confirmTasks }`。
 */
export async function handleDeleteRequest(ctx, req, res) {
  ctx = resolveCtx(ctx);
  try {
    if (ctx === undefined) {
      sendJson(res, 503, { ok: false, error: STALE_CTX_MESSAGE });
      return;
    }
    if ((req.method ?? 'POST').toUpperCase() !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' });
      return;
    }
    const auth = authorize(ctx, req);
    if (!auth.ok) {
      sendJson(res, auth.status, { ok: false, error: auth.error });
      return;
    }
    const body = await readJsonBody(req);
    const sessionId = sessionIdFromRequest(req, body);
    if (sessionId === '') {
      sendJson(res, 400, { ok: false, error: 'sessionId required' });
      return;
    }
    if (!(await sessionExists(ctx, sessionId))) {
      sendJson(res, 404, { ok: false, error: 'session not found' });
      return;
    }
    const result = await deleteSession(ctx, sessionId, { confirmTasks: body?.confirmTasks === true });
    if (result.ok) {
      sendJson(res, 200, {
        ok: true,
        deleted: result.deleted,
        children: result.children,
        tasksPaused: result.tasksPaused,
        warnings: result.warnings,
      });
      return;
    }
    const status = result.code === 'not-found' ? 404 : result.code === 'session-active' || result.code === 'tasks-reference' ? 409 : 500;
    sendJson(res, status, {
      ok: false,
      code: result.code,
      error: result.failures.join('; '),
      failures: result.failures,
      warnings: result.warnings,
      tasks: result.tasks,
      tasksPaused: result.tasksPaused,
      deleted: result.deleted,
    });
  } catch (error) {
    sendJson(res, INACTIVE_RE.test(errorText(error)) ? 503 : 500, { ok: false, error: friendlyError(error) });
  }
}

/** Cordis 插件入口。 */
export function apply(ctx) {
  // 记下最新 ctx：旧一代遗留路由即便还在宿主路由表里，也会改用这个 ctx 继续服务。
  currentCtx = ctx;
  // webServer 为可选服务：headless profile 无路由，但插件本体仍加载。
  //
  // connection 与 webServer **同时**注入（0.3.6 起）：宿主 0.3.0-rc.1 的
  // `connection.admit()` 内部委托 `connection.authentication` 属性，该属性只有在
  // 本次注入的子 fiber 里声明过才可见（`dsh-client-connection/lib/index.js:422`；
  // Cordis `inject()` 建子 fiber，`@deepseek-ai/cordis/lib/index.js:1872-1878`）。
  // 只注入 webServer 的话，admit 一执行就抛
  // `cannot get property "connection.authentication" without inject`。
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['webServer', 'connection'], (fullCtx) => {
        fullCtx.effect(() => {
          const server = fullCtx.webServer;
          // connection 在本注入里已声明（0.3.6）：`admit()` 委托的
          // `connection.authentication` 只有声明过才可见，这里直接读属性。
          const connection = fullCtx.connection;
          if (typeof server?.register !== 'function') return;
          const disposers = [];
          const install = (path, handler) => {
            try {
              disposers.push(server.register({ kind: 'exact', path, handler }));
            } catch (error) {
              // 只会在「上一代插件遗留的旧路由仍占位」时发生（0.2.2/0.3.0 没交回
              // disposer）。不抛：旧路由会被 currentCtx 自愈，重启应用可彻底清理。
              ctx.logger?.warn?.(`delete-sessions: 路由 ${path} 注册失败（多为上一代旧路由仍占位，重启应用可清理）：${String(error)}`);
            }
          };
          install(DELETE_PATH, (req, res) => handleDeleteRequest(currentCtx, req, res));
          install(PLAN_PATH, (req, res) => handlePlanRequest(currentCtx, req, res));
          // 必须把 disposer 交回 effect：否则插件卸载后路由不下线，下一次 apply 撞
          // duplicate，且旧路由的 ctx 已失活 —— 就是用户看到的那句 inactive context。
          return () => {
            while (disposers.length > 0) {
              const dispose = disposers.pop();
              try {
                dispose?.();
              } catch (error) {
                ctx.logger?.warn?.(`delete-sessions: 注销路由失败：${String(error)}`);
              }
            }
          };
        }, '@boois/dsh-delete-sessions: routes');
      });
    }
  } catch (error) {
    ctx.logger?.warn?.(`delete-sessions: 无 webServer/connection，删除路由未注册：${String(error)}`);
  }
}
