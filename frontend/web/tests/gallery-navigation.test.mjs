import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../gallery.js", import.meta.url), "utf8");
function functionBlock(start, end) {
  const begin = source.indexOf(start);
  const finish = source.indexOf(end, begin);
  assert.ok(begin >= 0 && finish > begin, `function boundaries: ${start}`);
  return source.slice(begin, finish);
}

const viewerCode = functionBlock("  function showViewer() {", "  function setChrome(visible) {");
const preloadCode = functionBlock("  function prefetchNeighbors() {", "  const sourceLabel =");
const loadCode = functionBlock("  async function load(reset = true) {", "  function open(index) {");

function mockElement(name, changes) {
  const attributes = new Map();
  const classes = new Set();
  return {
    name, hidden: false, textContent: "", complete: false, naturalWidth: 0,
    classList: {
      add(c) {classes.add(c);}, remove(c) {classes.delete(c);},
      contains(c) {return classes.has(c);},
      toggle(c, enabled) {
        const result = enabled === undefined ? !classes.has(c) : Boolean(enabled);
        if (result) classes.add(c); else classes.delete(c);
        return result;
      },
    },
    setAttribute(k, v) {attributes.set(k, String(v));},
    getAttribute(k) {return attributes.get(k) ?? null;},
    removeAttribute(k) {attributes.delete(k);},
    set src(v) {changes.push([name, "src", v]); attributes.set("src", v);},
    get src() {return attributes.get("src") ?? "";},
  };
}

function harness() {
  const changes = [], nodes = new Map();
  const el = id => {
    if (!nodes.has(id)) nodes.set(id, mockElement(id, changes));
    return nodes.get(id);
  };
  const ctx = {
    $g: el, api: "v1/mikuchin/gallery", items: [], total: 0, lightbox: 0,
    zoom: 1, revealed: false, visibleNsfw: false, variant: "upscaled",
    positionFavorite(){}, category:"all", tags:[], pendingReset:false, renderTags(){},
    expectedFullSrc: "", upscaleJobs: new Map(), loading: false,
    masked(item) {return Boolean(item.nsfw && !ctx.visibleNsfw);},
    fullSrc(item, variant) {
      return `v1/images/files/${variant === "original" && item.variants?.original ? item.variants.original : item.id}.png`;
    },
    resetZoom() {changes.push(["zoom", "reset"]);},
    translate(x) {return x;}, dateLabel() {return "today";}, sourceLabel(x) {return x;},
    clampPan() {}, applyZoom() {}, prefetchNeighbors() {changes.push(["prefetch"]);},
    checkUpscaleJobs() {},
    load() {changes.push(["request-next-page"]);return new Promise(() => {});},
    changes, nodes,
  };
  ctx.secure = {
    path(img) {return img.authPath || "";},
    load(img,url) {
      changes.push([img.name,"auth-fetch",url]);
      img.authPath=url;
      img.src="blob:private-"+url;
      return Promise.resolve(true);
    },
    release(img) {img.authPath="";img.removeAttribute("src");},
  };
  vm.createContext(ctx);
  vm.runInContext(viewerCode, ctx, {filename:"gallery.js viewer"});
  return ctx;
}

test("swiping past the loaded page paints target immediately, without awaiting fetch", () => {
  const ctx = harness();
  ctx.items = [{id:"a"},{id:"b"}];
  ctx.total = 4;
  ctx.lightbox = 1;
  ctx.shift(1);
  assert.equal(ctx.lightbox, 2);
  assert.equal(ctx.$g("gallery-position").textContent, "3 / 4");
  assert.equal(ctx.$g("gallery-image-loading").hidden, false);
  assert.equal(ctx.$g("gallery-image-loading").textContent, "正在获取下一张…");
  assert.deepEqual(ctx.changes.slice(-1), [["request-next-page"]]);
  ctx.loading = true;
  ctx.shift(1);
  assert.equal(ctx.lightbox, 3, "another swipe also remains responsive during loading");
  ctx.shift(-1);
  ctx.shift(-1);
  assert.equal(ctx.lightbox, 1, "swiping backwards works before the fetch finishes");
  assert.equal(ctx.secure.path(ctx.$g("gallery-full")), "v1/images/files/b.png");
  assert.ok(ctx.$g("gallery-full").src.startsWith("blob:"));
});

test("viewer displays the requested thumbnail before initiating full-image load", () => {
  const ctx = harness();
  ctx.items = [{id:"a"},{id:"b",nsfw:true}];
  ctx.total = 2;
  ctx.lightbox = 1;
  ctx.showViewer();
  const preview = ctx.$g("gallery-preview");
  const full = ctx.$g("gallery-full");
  assert.equal(preview.hidden, false);
  assert.equal(ctx.secure.path(preview), "v1/mikuchin/gallery/thumb/b");
  assert.equal(ctx.secure.path(full), "v1/images/files/b.png");
  assert.ok(full.src.startsWith("blob:"));
  assert.equal(ctx.$g("gallery-image-loading").hidden, false);
  assert.equal(ctx.$g("gallery-viewer-spoiler").hidden, false);
  assert.equal(preview.classList.contains("gallery-blurred"), true, "NSFW preview stays blurred");
  const thumbnailAssigned = ctx.changes.findIndex(x => x[0] === "gallery-preview" && x[1] === "auth-fetch");
  const fullAssigned = ctx.changes.findIndex(x => x[0] === "gallery-full" && x[1] === "auth-fetch");
  assert.ok(thumbnailAssigned >= 0 && fullAssigned > thumbnailAssigned);
  full.complete = true;
  full.naturalWidth = 1024;
  ctx.finishFullImage();
  assert.equal(preview.hidden, true);
  assert.equal(ctx.$g("gallery-image-loading").hidden, true);
  assert.equal(full.classList.contains("gallery-full-loading"), false);
  assert.deepEqual(ctx.changes.slice(-1), [["prefetch"]]);
});

test("preload keeps only the previous and next full images", () => {
  const events = [], tasks = [];
  const ctx = {
    lightbox: 1, items: [{id:"a"},{id:"b"},{id:"c"},{id:"d"}],
    total: 4, loading: false, preloadTimer:null,
    neighborPreloads: new Map(),
    fullSrc(item) {return `/files/${item.id}.png`;},
    secure: {prefetch(url) {events.push(url);return Promise.resolve();}},
    setTimeout(callback) {tasks.push(callback);return tasks.length;},
    clearTimeout() {}, load() {throw Error("unwanted page load");},
  };
  vm.createContext(ctx);
  vm.runInContext(preloadCode, ctx);
  ctx.prefetchNeighbors();
  tasks.shift()();
  assert.deepEqual(events, ["/files/a.png","/files/c.png"]);
  assert.equal(ctx.neighborPreloads.size, 2);
  ctx.lightbox = 2;
  ctx.prefetchNeighbors();
  tasks.shift()();
  assert.deepEqual([...ctx.neighborPreloads.keys()], ["/files/b.png","/files/d.png"]);
  assert.equal(ctx.neighborPreloads.size, 2);
});

test("a fetched metadata page fills the pending slot without rebuilding gallery grid", async () => {
  const ctx = harness();
  const painted = [];
  let resolveFetch;
  ctx.items = [{id:"a"},{id:"b"}];
  ctx.total = 4;
  ctx.lightbox = 2;
  ctx.fetchVersion = 0;ctx.listRequest=null;ctx.AbortController=AbortController;ctx.clearTimeout=()=>{};
  ctx.selected = new Set();
  ctx.limit = 60;
  ctx.api = "v1/mikuchin/gallery";
  ctx.URLSearchParams = URLSearchParams;
  ctx.headers = () => ({});
  ctx.toast = () => assert.fail("unexpected failure");
  ctx.render = () => painted.push("grid rebuilt");
  ctx.fetch = () => new Promise(resolve => {resolveFetch = resolve;});
  ctx.$g("gallery-source").value = "all";
  ctx.$g("gallery-order").value = "newest";
  const originalShowViewer = ctx.showViewer;
  ctx.showViewer = () => {
    painted.push("pending slot filled");
    originalShowViewer();
  };
  ctx.setTimeout = (_fn,ms) => {assert.equal(ms,15000);return 1;};
  vm.runInContext(loadCode, ctx, {filename:"gallery.js load"});
  const task = ctx.load(false);
  assert.equal(ctx.lightbox, 2, "target position exists before response");
  assert.equal(ctx.loading, true);
  resolveFetch({ok:true,json:async () => ({total:4,items:[{id:"c"},{id:"d"}]})});
  await task;
  assert.equal(ctx.loading, false);
  assert.equal(ctx.items[2].id, "c");
  assert.deepEqual(painted, ["pending slot filled"]);
  assert.equal(ctx.secure.path(ctx.$g("gallery-full")), "v1/images/files/c.png");
});

test("deleting current artwork keeps viewer on next, then falls back to previous at end", async()=>{
  const ctx=harness();
  ctx.items=[{id:"a"},{id:"b"},{id:"c"}];ctx.total=3;ctx.lightbox=1;
  ctx.selected=new Set();ctx.neighborPreloads=new Map();ctx.confirm=()=>true;
  ctx.toast=()=>{};ctx.secure.forget=url=>ctx.changes.push(["forget",url]);ctx.render=()=>assert.fail("must not rebuild grid behind open viewer");
  ctx.neighborPreloads.set("v1/images/files/c.png",true);
  ctx.request=async({ids})=>({deleted:ids,deleted_groups:1,failed:[]});
  ctx.close=()=>{ctx.lightbox=-1;};
  ctx.load=async()=>assert.fail("should not reload gallery");
  vm.runInContext(functionBlock("  async function deleteImages(ids) {",'  $g("gallery-select-mode").addEventListener'),ctx);
  await ctx.deleteImages(["b"]);
  assert.equal(ctx.lightbox,1);assert.equal(ctx.items[1].id,"c");assert.equal(ctx.total,2);
  assert.equal(ctx.neighborPreloads.has("v1/images/files/c.png"),true);
  assert.deepEqual(ctx.changes.filter(x=>x[0]==="forget"),[["forget","v1/images/files/b.png"],["forget","v1/mikuchin/gallery/thumb/b"]]);
  await ctx.deleteImages(["c"]);
  assert.equal(ctx.lightbox,0);assert.equal(ctx.items[0].id,"a");
  await ctx.deleteImages(["a"]);
  assert.equal(ctx.lightbox,-1);assert.equal(ctx.total,0);
});
test("new tag from open tagging dialog is checked without clearing existing checks",async()=>{
  const nodes=new Map();
  const get=id=>{if(!nodes.has(id))nodes.set(id,{value:"",hidden:false,children:[],append(...x){this.children.push(...x)}});return nodes.get(id)};
  get("gallery-tag-create-name").value="new";
  get("gallery-tag-dialog").open=true;
  get("gallery-tag-options").children=[{checked:true,value:"old"}];
  const ctx={$g:get,tags:[{id:"new",name:"new"}],make:()=>({append(...x){this.children=x}}),toast:()=>assert.fail("unexpected error"),mutateTag:async()=>({tag_id:"new"})};
  vm.createContext(ctx);
  vm.runInContext(functionBlock("  async function createDialogTag() {","  let generationJob=null"),ctx);
  await ctx.createDialogTag();
  assert.equal(get("gallery-tag-options").children[0].checked,true);
  const label=get("gallery-tag-options").children[1];
  assert.equal(label.children[0].checked,true);
  assert.equal(label.children[0].value,"new");
  assert.equal(get("gallery-tag-create-row").hidden,true);
});

test("page numbering matches compact first, middle and last page layouts",()=>{
  const ctx={};vm.createContext(ctx);
  vm.runInContext(functionBlock("  function pageNumbers(","  function renderPages("),ctx);
  assert.deepEqual(Array.from(ctx.pageNumbers(1,13)),[1,2,3,"…",13]);
  assert.deepEqual(Array.from(ctx.pageNumbers(5,13)),[1,"…",4,5,6,7,"…",13]);
  assert.deepEqual(Array.from(ctx.pageNumbers(13,13)),[1,"…",11,12,13]);
});

test("page capacity is independent of category size and existing cards",()=>{
  const ctx={};vm.createContext(ctx);
  vm.runInContext(functionBlock("  function fitGalleryPage(","  function pageNumbers("),ctx);
  assert.equal(ctx.fitGalleryPage(1260,470,13,168,54),14);
  assert.equal(ctx.fitGalleryPage(1274,450,13,168,54),14);
  assert.equal(ctx.fitGalleryPage(1260,270,13,168,54),7);
  assert.equal(ctx.fitGalleryPage(330,500,9,125,51,2),4);
  assert.doesNotMatch(functionBlock("  function calculatePageSize(){","  function pageNumbers("),/gallery-card|grid.getBoundingClientRect|scrollTop/);
});
