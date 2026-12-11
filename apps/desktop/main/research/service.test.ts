import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { StudyKind } from "../../../../packages/neoread-core/src/research-daily";
import { generateStudyNote } from "./generate";
import { mathSections } from "./editorial/editor.mjs";
import { paperSections } from "./editorial/paper-standard.mjs";
import { ResearchService } from "./service";

const explanation = "先定义观测、特征和参数，再根据原文说明适用条件。展开中间步骤，最后代入数值复核。";
const stepBody = [1, 2, 3].map(i => `### Step ${i} · 代入\n令 $x=${i}$，由线性关系计算并回代校验。`).join("\n\n");
const source = (kind: StudyKind) => kind === "classic" ? "https://openaccess.thecvf.com/papers/example.pdf" : "https://example.edu/math";
function draft(kind: StudyKind) {
  const sections = (kind === "math" ? mathSections : paperSections).map(title => [title, explanation.repeat(9)]);
  const headings = (names: string[]) => names.map(name => `### ${name}\n${explanation.repeat(3)}`).join("\n\n");
  if (kind === "classic") {
    sections[1][1] = ["任务目标", "现有方法的问题与原因分析", "本文的对应解决思路"].map(name => `**${name}**：${explanation}`).join("\n\n");
    sections[2][1] = headings(["全景", "机制甲", "机制乙", "复现"]);
    sections[3][1] = stepBody;
    sections[6][1] = headings(["机制追问", "跨任务迁移", "复现与工程"]);
    sections[7][1] = headings(["贡献", "适用与边界", "速读指路"]);
  } else for (const i of [4, 5]) sections[i][1] = stepBody;
  return { url: source(kind), title: kind === "math" ? "矩阵入门" : "相机模型经典笔记", en: `Example ${kind}`, summary: explanation, source: "原文", published: "已读原文", authors: "Lin Li", tags: ["几何"], sections, diagram: { kind: "custom_svg", svg:'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 680 260"><path d="M20 100L80 40" stroke="#2563EB"/></svg>', caption: "偏差的平方。" } };
}
const read: typeof fetch = async (target, init) => {
  if (String(target) === source("classic")) return new Response("%PDF-1.5 sample");
  expect(String(target)).toMatch(/^https:\/\/api\.keenable\.ai\//);
  const { query, urls } = JSON.parse(String(init?.body));
  if (query) return Response.json({ results: [{ url: source(query.includes("university lecture") ? "math" : "classic") }] });
  return Response.json({ results: (urls as string[]).map(url => ({ url, content: explanation.repeat(20) })) });
};

it.each([
  ["explicitly blank", null, true],
  ["omitted", undefined, true],
  ["legacy flow", {kind:"flow",caption:"步骤",steps:["输入","输出"]}, false],
  ["archived curve", {kind:"curve",label:"误差",caption:"平方",points:[[0,0],[1,1],[2,4]]}, false],
  ["unknown kind", {kind:"photo"}, false],
  ["invalid non-null plot", {kind:"curve",points:[]}, false],
])("distinguishes %s from a malformed generated math diagram", async (_, diagram, ok) => {
  const job = generateStudyNote({kind:"math",date:"2026-12-10",recent:[],signal:new AbortController().signal,request:read,update:()=>{},write:async()=>JSON.stringify({...draft("math"),diagram})});
  if (ok) expect((await job).note.diagram).toBeUndefined();
  else await expect(job).rejects.toThrow("diagram");
});

it("waits until 08:00 tomorrow, then publishes each kind independently and sends only the chosen note in Q&A", async () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-09T03:00:00Z"));
  const written: StudyKind[] = [];
  const day = "2026-12-10";
  const service = new ResearchService(":memory:", () => {}, read, async (route, init) => {
    if (route === "/api/documents") {
      expect((init.body as FormData).get("folder")).toBe("经典论文");
      return Response.json({ id: "a".repeat(32), library: "papers", folders: ["已有分类"] });
    }
    if (init.method === "PATCH") {
      expect(JSON.parse(String(init.body))).toEqual({ expectedFolders: ["已有分类"], folders: ["已有分类", "经典论文"] });
      return Response.json({});
    }
    if (route.endsWith("/blocks")) return Response.json([{ label: "text", page: 1, text: "文库解析到的方法描述" }]);
    const { agent, prompt } = JSON.parse(String(init.body));
    expect(agent).toBe(route.endsWith("/research-answer") || prompt.includes("kind=math") ? "api" : "claude");
    if (route.endsWith("/research-answer")) {
      expect(prompt).toContain("矩阵入门");
      expect(prompt).not.toContain("相机模型经典笔记");
      expect(prompt).toContain("为什么可以回代？");
      return Response.json({ text: "因为代回的是同一个等式。" });
    }
    const kind = prompt.includes("kind=math") ? "math" : "classic";
    if (kind === "classic") expect(prompt).toContain("文库解析到的方法描述");
    expect(prompt).toContain(kind === "math" ? "按观测几何推导" : "具备机器学习与计算机视觉基础");
    written.push(kind);
    return Response.json({ text: JSON.stringify(draft(kind)) });
  });
  try {
    service.savePrompt("math", "按观测几何推导");
    service.saveSchedule({ enabled: true, time: "08:00", agent: "", agents: { math: "api", classic: "claude" }, startDate: day });
    expect(service.overview().nextRun).toBe(`${day}T00:00:00.000Z`);
    await vi.advanceTimersByTimeAsync(21 * 60 * 60_000 - 1);
    expect(written).toEqual([]);
    await vi.advanceTimersByTimeAsync(10);
    expect(service.overview().lastRuns).toMatchObject({ math: { date: day, state: "complete" }, classic: { date: day, state: "complete" } });
    expect(written).toEqual(["math", "classic"]);
    const math = service.overview().entries.math[0];
    expect(service.note("math", math)?.sections[4][1]).toBe(stepBody);
    expect(service.note("classic", math)).toBeNull();
    expect(service.note("classic", service.overview().entries.classic[0])?.documentId).toBe("a".repeat(32));
    expect(() => service.generate("math")).toThrow("今天已生成");
    await expect(service.ask({ requestId: randomUUID(), kind: "math", entry: math, agent: "api", messages: [{ role: "user", text: "为什么可以回代？" }] })).resolves.toContain("同一个等式");
  } finally { service.stop(); vi.useRealTimers(); }
});

it.each(["math", "classic"] as const)("rewrites only the selected archived %s with the saved prompt; failure and cancellation preserve it", async kind => {
  let completed = Promise.withResolvers<void>();
  let mode: "first" | "rewrite" | "fail" | "cancel" = "first";
  let imports = 0, searches = 0;
  const service: ResearchService = new ResearchService(":memory:", () => {
    const run = service?.overview().lastRuns[kind];
    if (run && run.state !== "running") completed.resolve();
  }, async (url, init) => {
    if (String(url).includes("/search/")) searches++;
    return read(url, init);
  }, async (route, init) => {
    if (route === "/api/documents") { imports++; return Response.json({ id: "a".repeat(32), library: "papers", folders: ["经典论文"] }); }
    if (route.endsWith("/blocks")) return Response.json([{label:"text",page:1,text:"已入库的原文"}]);
    const { prompt } = JSON.parse(String(init.body));
    if (mode === "cancel") service.cancel(kind);
    if (mode === "fail") return Response.json({text:"not JSON"});
    const result = draft(kind);
    if (mode !== "first") {
      expect(prompt).toContain("我的新提示词");
      expect(prompt).toContain(result.title);
      if (kind === "math") result.sections.splice(1, 2);
      result.title = "按新的视角讲解";
    }
    return Response.json({text: JSON.stringify(result)});
  });
  try {
    service.saveSchedule({enabled:false,time:"08:00",agent:"api"});
    service.generate(kind); await completed.promise;
    const [entry] = service.overview().entries[kind];
    const initialSearches = searches;
    const initialImports = imports;
    expect(() => service.generate(kind, {...entry, date:"2020-01-01"})).toThrow("找不到");
    service.savePrompt(kind, "我的新提示词");
    for (mode of ["rewrite", "fail", "cancel"] as const) {
      completed = Promise.withResolvers<void>();
      service.generate(kind, entry); await completed.promise;
      expect(service.overview().lastRuns[kind]?.state).toBe({rewrite:"complete",fail:"failed",cancel:"cancelled"}[mode]);
      expect(service.note(kind, entry)).toMatchObject({id:entry.id,title:"按新的视角讲解"});
      expect(service.overview().entries[kind]).toHaveLength(1);
      expect(searches).toBe(initialSearches); expect(imports).toBe(initialImports);
    }
  } finally { service.stop(); }
});

it("can publish just one kind manually; cancellation and invalid evidence cannot publish a note", async () => {
  const done = Promise.withResolvers<void>();
  let service: ResearchService;
  service = new ResearchService(":memory:", () => { if (service?.overview().lastRuns.math?.state === "cancelled") done.resolve(); }, read, async (_route, init) => new Promise<Response>((_, reject) => {
    init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    queueMicrotask(() => service.cancel("math"));
  }));
  try {
    service.saveSchedule({ enabled: false, time: "08:00", agent: "api" });
    service.generate("math");
    await done.promise;
    expect(service.overview().entries).toEqual({ math: [], classic: [] });
    expect(service.overview().lastRuns.classic).toBeUndefined();
  } finally { service.stop(); }
});

it.skipIf(process.platform === "win32")("persists independent ACP study and chat models and dispatches the selected chat effort after restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "neoread-study-profiles-"));
  const path = join(directory, "omp"), database = join(directory, "prefs.sqlite");
  await writeFile(path, `#!/usr/bin/env node
let model='a', thought='low';
const options = () => [
  {id:'model', category:'model', type:'select',currentValue:model, options:['a','b'].map(value=>({value,name:value}))},
  {id:'effort',category:'thought_level',type:'select',currentValue:thought,options:['low','high','max'].map(value=>({value,name:value}))},
];
require('node:readline').createInterface({input:process.stdin}).on('line', line=>{
  const {id,method,params}=JSON.parse(line);
  const send=result=>console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
  if(method==='initialize')send({protocolVersion:1});
  if(method==='session/new')send({sessionId:'test',configOptions:options()});
  if(method==='session/set_config_option'){if(params.configId==='model')model=params.value;else thought=params.value;send({configOptions:options()});}
  if(method==='session/prompt'){
    console.log(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:'test',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:model+':'+thought}}}}));
    send({stopReason:'end_turn'});
  }
});
`, { mode: 0o755 });
  let service = new ResearchService(database, () => {}, read);
  try {
    await service.selectAgent("omp", path);
    service.saveChatAgent("omp");
    await service.saveAgentOptions("omp", { model: "a", thought: "max" }, "math");
    await service.saveAgentOptions("omp", { model: "a", thought: "high" }, "classic");
    await service.saveAgentOptions("omp", { model: "b", thought: "low" }, "chat");
    service.setHiddenModel("omp", "a", true);
    service.stop();
    service = new ResearchService(database, () => {}, read);
    expect(service.overview().chatAgent).toBe("omp");
    expect(service.overview().profileConnections?.math?.omp?.configuration?.selection.thought).toBe("max");
    expect(service.overview().profileConnections?.classic?.omp?.configuration?.selection.thought).toBe("high");
    expect(service.hiddenModels()).toEqual({ omp: ["a"] });
    expect(service.setHiddenModel("omp", "a", false)).toEqual({ omp: [] });
    await expect(service.ask({ requestId: randomUUID(), kind: "classic", agent: "omp", messages: [{ role: "user", text: "Explain" }] })).resolves.toBe("b:low");
    service.saveChatAgent("");
    expect(service.overview().chatAgent).toBeUndefined();
    service.disconnectAgent("omp");
    service.stop();
    service = new ResearchService(database, () => {}, read);
    expect(service.overview().connections.omp.state).toBe("disconnected");
    await expect(service.ask({ requestId: randomUUID(), kind: "classic", agent: "omp", messages: [{ role: "user", text: "Explain" }] })).rejects.toThrow("重新连接");
    await expect(service.checkAgent("omp", false, "classic")).rejects.toThrow("重新连接");
    await service.checkAgent("omp");
    expect(service.overview().connections.omp.state).toBe("ready");
    await expect(service.ask({ requestId: randomUUID(), kind: "classic", agent: "omp", messages: [{ role: "user", text: "Explain" }] })).resolves.toBe("b:low");
  } finally { service.stop(); await rm(directory, { recursive: true, force: true }); }
});

it("keeps the imported paper when parsing fails and resumes that paper after restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "classic-retry-")), db = join(directory, "archive.sqlite");
  const id = "d".repeat(32);
  let ready = false, writes = 0, imports = 0;
  const backend = async (path: string) => {
    if (path === "/api/documents") { imports++; return Response.json({ id, library: "papers", folders: ["经典论文"] }); }
    if (path.endsWith("/blocks")) return Response.json(ready ? [{ label: "text", page: 2, text: "parsed text" }] : []);
    if (path.endsWith("/assistance")) return Response.json({ enabled: true, status: "failed", detail: "解析失败" });
    if (!path.endsWith("/research-write")) throw Error(path);
    writes++; return Response.json({ text: JSON.stringify(draft("classic")) });
  };
  let done = Promise.withResolvers<void>(), service: ResearchService;
  const changed = () => { if (["failed", "complete"].includes(service?.overview().lastRuns.classic?.state ?? "")) done.resolve(); };
  service = new ResearchService(db, changed, read, backend);
  try {
    service.saveSchedule({ enabled: false, time: "08:00", agent: "api" });
    service.generate("classic"); await done.promise;
    expect(service.overview().entries.classic).toEqual([]);
    expect(writes).toBe(0);
    service.stop(); ready = true; done = Promise.withResolvers<void>();
    service = new ResearchService(db, changed, async () => { throw Error("不得重新选题"); }, backend);
    service.generate("classic"); await done.promise;
    expect(service.note("classic", service.overview().entries.classic[0])?.documentId).toBe(id);
    expect([imports, writes]).toEqual([1, 1]);
  } finally { service.stop(); await rm(directory, { recursive: true, force: true }); }
});
