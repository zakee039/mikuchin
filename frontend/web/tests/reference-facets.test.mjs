import assert from "node:assert/strict";
import {test} from "node:test";
import {readFileSync} from "node:fs";
const js=readFileSync(new URL("../reference-library.js",import.meta.url),"utf8");
const css=readFileSync(new URL("../app.css",import.meta.url),"utf8");
test("four-column shared facets, costume tag cloud and no-subclass states",()=>{
  assert.match(js,/data-facet="category".*data-facet="first".*data-facet="second".*type="search"/);
  assert.match(css,/\.reference-search\{display:grid;grid-template-columns:repeat\(4,minmax\(0,1fr\)\)/);
  assert.match(js,/key==="second"&&kind==="costume"/);
  assert.match(js,/reference-tag-selected/);
  assert.match(js,/reference-tag-remove/);
  assert.match(js,/disabled\?none\(\)/);
});
test("all selected tags and optional independent filters are sent to backend",()=>{
  assert.match(js,/category:filters.category,first:filters.first,second:filters.second/);
  assert.match(js,/for\(const tag of filters.tags\)params.append\("tag",tag\)/);
  assert.match(js,/if\(selected.has\(value\)\)selected.delete\(value\);else selected.add\(value\)/);
  assert.match(js,/selection.toggle\(\[...selected.values\(\)\],item/);
  assert.match(js,/ticket!==revision\|\|!dialog.open/);
});
