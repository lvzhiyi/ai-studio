import assert from "node:assert/strict";
import test from "node:test";
import {
  JOB_MODULE_OPTIONS,
  classifyJobModule,
  filterJobs,
  jobModuleLabel,
  mergeJobs,
} from "../src/job-filter.ts";

test("模块分类与中文名称覆盖全部 7 个模块", () => {
  const cases = [
    [{ kind: "explainer-synth", project: null }, "explainer", "口播工坊"],
    [{ kind: "tts", project: "explainer:local:550e8400-e29b-41d4-a716-446655440000:voice" }, "explainer", "口播工坊"],
    [{ kind: "vlog-opening", project: "agent-run-123.json" }, "vlog", "Vlog"],
    [{ kind: "vlog-shot", project: "agent-run-123.json" }, "vlog", "Vlog"],
    [{ kind: "vlog-export", project: "agent-run-123.json" }, "vlog", "Vlog"],
    [{ kind: "vlog-variant", project: "agent-run-123.json" }, "vlog", "Vlog"],
    [{ kind: "dance-frame", project: null }, "dance", "动作复刻"],
    [{ kind: "dance-motion", project: "dance:local:p1:motion:0" }, "dance", "动作复刻"],
    [{ kind: "custom", project: "dance:local:p1:compose" }, "dance", "动作复刻"],
    [{ kind: "custom", project: "dance-pool:local:batch1" }, "dance", "动作复刻"],
    [{ kind: "media-transcode", project: null }, "publish", "发布中心"],
    [{ kind: "export", project: "media:publish/pack1.mp4" }, "publish", "发布中心"],
    [{ kind: "character", project: "character:local:c1" }, "assets", "资产库"],
    [{ kind: "scene-image", project: "scene:local:s1" }, "assets", "资产库"],
    [{ kind: "voice-sample", project: "voice:local:v1" }, "assets", "资产库"],
    [{ kind: "voice-design", project: "voice:local:v2" }, "assets", "资产库"],
    [{ kind: "image", project: null }, "lab", "实验室"],
    [{ kind: "video", project: null }, "lab", "实验室"],
    [{ kind: "tts", project: null }, "lab", "实验室"],
    [{ kind: "qa-check", project: null }, "lab", "实验室"],
    [{ kind: "run", project: "demo.json" }, "drama", "短剧"],
    [{ kind: "i2v", project: "demo.json" }, "drama", "短剧"],
    [{ kind: "cast", project: "demo.json" }, "drama", "短剧"],
    [{ kind: "qa", project: "demo.json" }, "drama", "短剧"],
    [{ kind: "plan", project: "demo.json" }, "drama", "短剧"],
    [{ kind: "calibrate", project: null }, "drama", "短剧"],
  ];

  for (const [job, expectedModule, expectedLabel] of cases) {
    assert.equal(classifyJobModule(job), expectedModule);
    assert.equal(jobModuleLabel(job), expectedLabel);
  }

  assert.deepEqual(
    JOB_MODULE_OPTIONS.map((o) => [o.value, o.label]),
    [
      ["drama", "短剧"],
      ["vlog", "Vlog"],
      ["explainer", "口播工坊"],
      ["dance", "动作复刻"],
      ["publish", "发布中心"],
      ["assets", "资产库"],
      ["lab", "实验室"],
    ],
  );
});

const sampleJobs = [
  { id: "1", kind: "run", project: "rain.json", status: "running", title: "雨夜追凶 · 全流程", command: "studio run storyboards/rain.json" },
  { id: "2", kind: "i2v", project: "rain.json", status: "queued", title: "雨夜追凶 · 图生视频", command: "studio run storyboards/rain.json --only i2v" },
  { id: "3", kind: "vlog-export", project: "agent-run-1.json", status: "succeeded", title: "猫猫Vlog · 合成成片", command: "studio run agent-run-1.json --vlog-export" },
  { id: "4", kind: "explainer-avatar", project: "explainer:local:id-1:avatar", status: "failed", title: "AI口播 · 数字分身", command: "studio explainer avatar id-1" },
  { id: "5", kind: "dance-motion", project: "dance:local:d1:motion:0", status: "cancelled", title: "街舞复刻 · 动作生成", command: "studio dance motion d1" },
  { id: "6", kind: "media-transcode", project: "media:out/v.mp4", status: "succeeded", title: "B站横版转码", command: "studio media transcode" },
  { id: "7", kind: "character", project: "character:local:hero", status: "succeeded", title: "主角定妆照", command: "studio character hero" },
  { id: "8", kind: "qa-check", project: null, status: "failed", title: "实验室人脸质检", command: "studio qa-check test.png" },
];

test("状态筛选覆盖 active、succeeded、failed、cancelled 与空值", () => {
  assert.equal(filterJobs(sampleJobs, {}).length, sampleJobs.length);
  assert.deepEqual(filterJobs(sampleJobs, { status: "active" }).map((j) => j.id), ["1", "2"]);
  assert.deepEqual(filterJobs(sampleJobs, { status: "succeeded" }).map((j) => j.id), ["3", "6", "7"]);
  assert.deepEqual(filterJobs(sampleJobs, { status: "failed" }).map((j) => j.id), ["4", "8"]);
  assert.deepEqual(filterJobs(sampleJobs, { status: "cancelled" }).map((j) => j.id), ["5"]);
});

test("模块筛选与关键词筛选支持空白裁剪与大小写不敏感匹配", () => {
  assert.deepEqual(filterJobs(sampleJobs, { module: "drama" }).map((j) => j.id), ["1", "2"]);
  assert.deepEqual(filterJobs(sampleJobs, { module: "vlog" }).map((j) => j.id), ["3"]);
  assert.deepEqual(filterJobs(sampleJobs, { module: "explainer" }).map((j) => j.id), ["4"]);
  assert.deepEqual(filterJobs(sampleJobs, { module: "dance" }).map((j) => j.id), ["5"]);
  assert.deepEqual(filterJobs(sampleJobs, { module: "publish" }).map((j) => j.id), ["6"]);
  assert.deepEqual(filterJobs(sampleJobs, { module: "assets" }).map((j) => j.id), ["7"]);
  assert.deepEqual(filterJobs(sampleJobs, { module: "lab" }).map((j) => j.id), ["8"]);

  assert.deepEqual(filterJobs(sampleJobs, { query: "   " }).map((j) => j.id), sampleJobs.map((j) => j.id));
  assert.deepEqual(filterJobs(sampleJobs, { query: "  --ONLY I2V  " }).map((j) => j.id), ["2"]);
  assert.deepEqual(filterJobs(sampleJobs, { query: "b站横版" }).map((j) => j.id), ["6"]);
  assert.deepEqual(filterJobs(sampleJobs, { query: "RAIN.JSON" }).map((j) => j.id), ["1", "2"]);
});

test("组合筛选同时约束状态、模块与关键词", () => {
  assert.deepEqual(
    filterJobs(sampleJobs, { status: "active", module: "drama", query: "图生视频" }).map((j) => j.id),
    ["2"],
  );
  assert.deepEqual(
    filterJobs(sampleJobs, { status: "succeeded", module: "drama", query: "雨夜" }).map((j) => j.id),
    [],
  );
});

test("mergeJobs 合并实时任务更新并保留完整历史顺序", () => {
  const history = [
    { id: "j3", status: "running", title: "old-3" },
    { id: "j2", status: "succeeded", title: "old-2" },
    { id: "j1", status: "succeeded", title: "old-1" },
  ];
  const live = [
    { id: "j4", status: "queued", title: "new-4" },
    { id: "j3", status: "succeeded", title: "updated-3" },
  ];
  assert.deepEqual(mergeJobs(history, live), [
    { id: "j4", status: "queued", title: "new-4" },
    { id: "j3", status: "succeeded", title: "updated-3" },
    { id: "j2", status: "succeeded", title: "old-2" },
    { id: "j1", status: "succeeded", title: "old-1" },
  ]);
  assert.deepEqual(mergeJobs([], live), live);
  assert.deepEqual(mergeJobs(history, []), history);
});
